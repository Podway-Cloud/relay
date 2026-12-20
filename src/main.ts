#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import {
  load,
  save,
  addLoginDomain,
  resetProfile,
  profileDir,
  pidFile,
  dashboardRuntimeFile,
  supervisorFile,
  exitNoteFile,
  serviceFile,
  serviceLogFile,
  isDomainBlocked,
  isPodPaused,
  revokeLoginDomain,
  RelayConfig,
} from "./config.js";
import { DISCLOSURE } from "./disclosure.js";
import { c, rows } from "./colors.js";
import { normalizeDomain } from "./domain.js";
import type { RelaySource } from "./audit.js";
import { stopPid } from "./stop.js";
import { acquireLock, supervise, EXIT, type SupervisorState } from "./supervisor.js";
import { detectKind, install, uninstall, readRecord, realHost, serviceActive, isNpxPath, KIND_LABEL, type Cmd } from "./service.js";
import { ago, renderStatus, statusData, WINDOWS, type StatusWindow } from "./status.js";
// Only `start` (the daemon) and `dashboard` need the transport, browser and dashboard modules.
// They load lazily so `relay stop` / `relay status` stay quick on a slow NAS CPU (a DS118 runs the
// boot task's `relay stop` before every start).

/**
 * `relay` — one command starts a background relay; login/dashboard/stop modify it
 * through disk state (config, audit log, pidfile). No per-request approval: once
 * running, the pod fetches the public web freely; the owner watches via the dashboard.
 */
process.stdout.on("error", (e: NodeJS.ErrnoException) => { if (e.code === "EPIPE") process.exit(0); });
const log = (s = ""): void => { try { process.stdout.write(s + "\n"); } catch { /* EPIPE */ } };
const die = (s: string, code = 1): never => { process.stderr.write(`relay: ${s}\n`); process.exit(code); };
const arg = (a: string[], f: string) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };

function isRunning(): number | null {
  try {
    const pid = Number(readFileSync(pidFile(), "utf8").trim());
    process.kill(pid, 0); // throws if not alive
    return pid;
  } catch {
    return null;
  }
}

interface DashboardRuntimeRecord { pid: number; url: string; startedAt: string }

function dashboardUrl(): string | null {
  try {
    const record = JSON.parse(readFileSync(dashboardRuntimeFile(), "utf8")) as DashboardRuntimeRecord;
    process.kill(record.pid, 0);
    const url = new URL(record.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !/^\/[a-f0-9]{64}$/.test(url.pathname)) return null;
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function openBrowser(url: string): void {
  const opener = process.platform === "darwin"
    ? { command: "open", args: [url] }
    : process.platform === "win32"
      ? { command: "cmd", args: ["/c", "start", "", url] }
      : { command: "xdg-open", args: [url] };
  const child = spawn(opener.command, opener.args, { stdio: "ignore", detached: true });
  child.on("error", () => log(`open this URL in a browser: ${url}`));
  child.unref();
}

async function waitForDashboardUrl(timeoutMs = 2000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = dashboardUrl();
    if (url) return url;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function cmdStart(a: string[]): Promise<void> {
  if (a.includes("__daemon")) return runDaemon(a);
  if (a.includes("__supervise")) return runSupervisor(a);
  const foreground = a.includes("--foreground");
  const running = isRunning();
  // Idempotent: cron runs `relay start` every 5 minutes. A foreground start (systemd/launchd) fails
  // instead, so the service manager retries until a manually started relay is gone.
  if (running) {
    if (foreground) die(`a relay is already running (pid ${running}); retrying until it stops.`);
    return log(c.dim(`relay already running (pid ${running}).`));
  }

  const cfg = load();
  // Unpaired under a service manager exits REPAIR: the unit's RestartPreventExitStatus stops systemd
  // retrying every 10 s forever after the gateway rejected the pairing (and the token was dropped).
  const unpaired = foreground ? EXIT.REPAIR : 1;
  const gateway = arg(a, "--gateway") ?? cfg.gatewayUrl ?? die("need --gateway wss://…", unpaired);
  // A code is only needed for FIRST pairing; a stored reconnect token lets a plain
  // `relay start` bring the relay back up (e.g. after a reboot) with no new code.
  const code = arg(a, "--code") ?? "";
  if (!code && !cfg.reconnectToken) die("need --code (from your pod dashboard) to pair the first time", unpaired);

  if (!cfg.consentedAt) {
    log(DISCLOSURE);
    if (!a.includes("--accept")) die("\nre-run with --accept to agree and start the relay.");
    cfg.consentedAt = new Date().toISOString();
  }
  cfg.gatewayUrl = gateway;
  // Opt-in keep-awake (persisted, so it survives `relay stop`/restart). `--no-keep-awake` turns it off.
  if (a.includes("--keep-awake")) cfg.keepAwake = true;
  else if (a.includes("--no-keep-awake")) cfg.keepAwake = false;
  save(cfg);
  try { unlinkSync(dashboardRuntimeFile()); } catch {}

  // Spawn the supervisor detached: one command, then it runs in the background and restarts the
  // daemon whenever it exits. The supervisor writes the pidfile itself (an exclusive lock), so two
  // racing `relay start`s cannot both run.
  mkdirSync(profileDir().replace(/\/profile$/, ""), { recursive: true });
  const self = fileURLToPath(import.meta.url);
  const daemonArgs = ["--gateway", gateway, "--code", code];
  if (cfg.keepAwake) daemonArgs.push("--keep-awake");
  for (const flag of ["--max-rss-mb", "--link-timeout-min"]) { const v = arg(a, flag); if (v) daemonArgs.push(flag, v); }
  // Under a service manager the supervisor runs right here, in the foreground, and the manager restarts it.
  if (foreground) return runSupervisor(daemonArgs);
  const child = spawn(process.execPath, [self, "start", "__supervise", ...daemonArgs], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + 10_000;
  while (isRunning() !== child.pid && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  if (isRunning() !== child.pid) die("the relay did not start (is another one starting? relay status).");
  const commandCenter = await waitForDashboardUrl();
  log("");
  log(`  ${c.green(c.bold("✓ relay running"))} ${c.dim(`(pid ${child.pid}, in the background)`)}`);
  log("");
  log(
    rows([
      ["relay dashboard", "see what it has fetched"],
      ["relay login <site>", "let a site be fetched as you"],
      ["relay stop", "stop it"],
    ]),
  );
  if (commandCenter) log(`\n  ${c.dim("command center")}  ${c.cyan(commandCenter)}`);
  log("");
}

/** The background parent: holds the pidfile lock and restarts the daemon (see supervisor.ts). */
async function runSupervisor(a: string[]): Promise<void> {
  if (!acquireLock(pidFile())) process.exit(1);
  const self = fileURLToPath(import.meta.url);
  const rest = a.filter((x) => x !== "__supervise");
  const sup = supervise({
    spawnDaemon: ({ restarts, lastExitReason }) => spawn(process.execPath, [self, "start", "__daemon", ...rest], {
      stdio: "ignore",
      env: { ...process.env, RELAY_RESTARTS: String(restarts), RELAY_LAST_EXIT: lastExitReason ?? "" },
    }),
    readExitNote: () => {
      try {
        const note = readFileSync(exitNoteFile(), "utf8").trim();
        unlinkSync(exitNoteFile());
        return note || undefined;
      } catch { return undefined; }
    },
    onState: (state) => { try { writeFileSync(supervisorFile(), JSON.stringify(state), { mode: 0o600 }); } catch { /* status is best-effort */ } },
  });
  process.on("SIGTERM", () => void sup.stop());
  process.on("SIGINT", () => void sup.stop());
  const final = await sup.done;
  try { unlinkSync(pidFile()); } catch {}
  try { unlinkSync(dashboardRuntimeFile()); } catch {}
  process.exit(final.state === "repair-needed" ? EXIT.REPAIR : 0);
}

async function runDaemon(a: string[]): Promise<void> {
  const [{ default: WebSocket }, { RelayClient }, { RelayTunnel, TUNNEL_BIN_CAP, decodeTunnelData }, { keepAwake }, { BrowserFetcher }, { RelayEventStore }, { serveDashboard }, { RelayRuntime }, { attachHeartbeat }] = await Promise.all([
    import("ws"), import("./relay-client.js"), import("./relay-tunnel.js"), import("./keep-awake.js"), import("./browser-fetcher.js"),
    import("./audit.js"), import("./dashboard.js"), import("./runtime.js"), import("./heartbeat.js"),
  ]);
  const { watchHealth, healthLimits, healthReport } = await import("./health.js");
  const startedAt = Date.now();
  const restarts = Number(process.env.RELAY_RESTARTS) || 0;
  const lastExitReason = process.env.RELAY_LAST_EXIT || null;
  const gateway = arg(a, "--gateway")!;
  const code = arg(a, "--code") ?? "";
  const cfgAtStart = load();
  const store = new RelayEventStore({ retentionDays: cfgAtStart.retentionDays ?? 30 }).init();
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const browser = new BrowserFetcher({
    profileDir: profileDir(),
    // Re-read config each fetch: `relay login` writes there and we pick it up live.
    isSessionDomain: (host) => load().loginDomains.some((d) => host === d || host.endsWith(`.${d}`)),
    version,
  });
  const runtime = new RelayRuntime({ version });
  // Opt-in: keep the Mac from idle-sleeping the relay (a 24/7 host). Released on stop AND — via
  // caffeinate's `-w <pid>` — automatically if we crash, so it never gets stuck holding the Mac awake.
  const releaseKeepAwake =
    a.includes("--keep-awake") || cfgAtStart.keepAwake ? keepAwake(log) : () => {};
  let stopping = false;
  let dashboardClose: (() => void) | undefined;
  // `code` tells the supervisor what to do next (supervisor.ts EXIT); `note` is the specific reason
  // it records for `relay status` and the health report.
  const stop = async (code: number = EXIT.STOPPED, note?: string) => {
    if (stopping) return;
    stopping = true;
    if (note) try { writeFileSync(exitNoteFile(), note, { mode: 0o600 }); } catch { /* reason is best-effort */ }
    // Never hang on the way out: whatever the cleanup does, the process is gone in 4 s.
    setTimeout(() => process.exit(code), 4000).unref();
    releaseKeepAwake();
    runtime.clearActive();
    dashboardClose?.();
    await Promise.race([browser.close().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
    // The pidfile belongs to the supervisor, which removes it when it stops.
    try { unlinkSync(dashboardRuntimeFile()); } catch {}
    process.exit(code);
  };
  // Crash: record a coarse reason (no message — it can hold a URL, and it is reported to the gateway).
  const crash = (e: unknown) => {
    try { writeFileSync(exitNoteFile(), `crashed (${e instanceof Error ? e.name : "error"})`, { mode: 0o600 }); } catch {}
    process.exit(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  watchHealth({
    linkUp: () => runtime.snapshot().gateway === "connected",
    limits: healthLimits(a),
    onUnhealthy: (code, reason) => void stop(code, reason),
  });
  const reportHealth = (send: (j: string) => void) =>
    send(JSON.stringify(healthReport({ version, startedAt, restarts, lastExitReason })));
  try {
    const dashboard = await serveDashboard(7373, {
      store,
      runtime,
      config: load,
      actions: {
        stop: () => { setTimeout(() => void stop(), 25); },
        revokeSession: async (domain) => {
          revokeLoginDomain(domain);
          await browser.revokeDomain(domain).catch(() => undefined);
        },
      },
    });
    dashboardClose = dashboard.close;
    mkdirSync(profileDir().replace(/\/profile$/, ""), { recursive: true, mode: 0o700 });
    writeFileSync(dashboardRuntimeFile(), JSON.stringify({ pid: process.pid, url: dashboard.url, startedAt: new Date().toISOString() }), { mode: 0o600 });
  } catch {
    // Oversight UI is best-effort: it must never prevent the relay transport starting.
  }
  let backoff = 1000;
  // Prefer a stored reconnect token (survives restarts/blips) over the one-time code,
  // which is spent the instant the first pairing succeeds.
  let token = load().reconnectToken;

  const denyFor = (source: RelaySource | undefined, host: string): string | undefined => {
    const cfg = load();
    if (source && "podId" in source && isPodPaused(cfg, source.podId)) return `pod ${source.podId} is paused by the relay owner`;
    if (isDomainBlocked(cfg, host)) return `${host} is blocked by the relay owner`;
    return undefined;
  };
  // Links to Podway's box edges for tunnel bytes (listed in relay-hello `edges`); see edge-links.ts.
  const { EdgeLinks } = await import("./edge-links.js");
  const edgeLinks = new EdgeLinks({
    connect: (url) => new WebSocket(url) as unknown as import("./edge-links.js").EdgeSocket,
    tunnel: (sink) => new RelayTunnel(sink, { audit: (event) => { store.append(event); }, runtime, deny: denyFor }),
    heartbeat: (ws) => attachHeartbeat(ws as unknown as Parameters<typeof attachHeartbeat>[0]),
  });
  const connect = () => {
    const base = gateway.replace(/\/$/, "");
    // A token reconnects; the code is only for the very first pairing.
    const auth = token ? `token=${encodeURIComponent(token)}` : `code=${encodeURIComponent(code)}`;
    const ws = new WebSocket(`${base}/relay?${auth}`);
    // Binary tunnel frames once THIS gateway said (relay-hello caps) it reads them; JSON before that
    // and against an older gateway.
    let gwBinary = false;
    const sink = {
      send: (j: string) => { try { ws.send(j); } catch { /* closing */ } },
      binary: () => gwBinary,
      sendBinary: (f: Buffer) => { try { ws.send(f, { binary: true }); } catch { /* closing */ } },
    };
    const deny = denyFor;
    const client = new RelayClient(sink, browser.fetch, { audit: (event) => store.append(event), runtime, deny });
    // The SAME relay also serves the egress tunnel: the pod's apps connect through here
    // and egress from this machine. One `relay start`, both consumers.
    const tunnel = new RelayTunnel(sink, {
      // Tunnel connections land in the SAME local audit as fetches, so `relay
      // dashboard` shows one history: host, whether it was allowed, and why not.
      audit: (event) => { store.append(event); },
      runtime,
      deny,
    });
    ws.on("open", () => {
      backoff = 1000;
      runtime.setGateway("connected");
      sink.send(JSON.stringify({ type: "relay-online", loginDomains: load().loginDomains, caps: [TUNNEL_BIN_CAP] }));
      // Health for the owner's and admin's dashboards: on connect, then every minute.
      reportHealth(sink.send);
      const healthTimer = setInterval(() => reportHealth(sink.send), 60_000);
      ws.on("close", () => clearInterval(healthTimer));
      // Detect a zombie link (slept laptop / network change): without this a half-open
      // socket never fires `close`, so the reconnect below never runs. The heartbeat
      // terminate()s a silent link → `close` fires → reconnect. ~15s worst-case detection
      // (10s ping + 5s pong). Self-clears on close.
      attachHeartbeat(ws);
    });
    ws.on("message", (d, isBinary) => {
      if (isBinary) {
        const f = decodeTunnelData(Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d as Buffer));
        if (f) tunnel.handleData(f.id, f.chunk);
        return;
      }
      const raw = String(d);
      // The gateway hands us a durable reconnect token at pairing — persist it so every
      // future reconnect uses it, not the now-spent code.
      try {
        const m = JSON.parse(raw) as { type?: string; token?: string; caps?: unknown; edges?: unknown };
        if (m.type === "relay-hello") gwBinary = Array.isArray(m.caps) && m.caps.includes(TUNNEL_BIN_CAP);
        if (m.type === "relay-hello" && typeof m.token === "string" && m.token && m.token !== token) {
          token = m.token;
          const cfg = load();
          cfg.reconnectToken = token;
          save(cfg);
        }
        if (m.type === "relay-hello" && token) {
          edgeLinks.set(Array.isArray(m.edges) ? m.edges.filter((u): u is string => typeof u === "string") : [], token);
        }
        // Tunnel frames are handled here, not by the fetch client.
        if (m.type?.startsWith("tunnel-")) {
          tunnel.handle(m as Parameters<typeof tunnel.handle>[0]);
          return;
        }
      } catch { /* not our frame */ }
      void client.onMessage(raw);
    });
    ws.on("error", () => {});
    ws.on("close", (c) => {
      // The link is gone — no stream can be served, so close them all rather than
      // leaving the pod's apps hanging.
      tunnel.closeAll();
      edgeLinks.closeAll();
      if (stopping) return;
      runtime.setGateway(c === 4401 ? "unavailable" : "reconnecting");
      // 4401 = the credential was rejected. If we were using a token that expired/was
      // revoked, fall back to the code ONCE (re-pair); if there is no code, or the code itself
      // is rejected, give up — retrying is pointless, and the supervisor must not restart us
      // either (EXIT.REPAIR). A rejected token is forgotten so a later start doesn't retry it.
      if (c === 4401) {
        if (token && code) { token = undefined; setTimeout(connect, 500); return; }
        if (token) { const cfg = load(); delete cfg.reconnectToken; save(cfg); }
        return void stop(EXIT.REPAIR, "pairing rejected — re-pair with a new code");
      }
      // Otherwise a blip or a slept laptop — reconnect with backoff so the relay
      // survives without the owner restarting it.
      setTimeout(connect, Math.min(backoff, 30_000));
      backoff *= 2;
    });
  };

  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  connect();
}

async function cmdLogin(a: string[]): Promise<void> {
  const domain = normalizeDomain(a[0] ?? die("usage: relay login <domain>"));
  const pw = (await import("playwright").catch(() =>
    die("Playwright missing — reinstall: npx @podway/relay@latest"),
  )) as typeof import("playwright");
  log(`opening a browser so you can sign in to ${domain}. This is the relay's OWN profile.`);
  const ctx = await pw.chromium.launchPersistentContext(profileDir(), { headless: false, channel: "chrome" });
  const first = await ctx.newPage();
  await first.goto(`https://${domain}`, { waitUntil: "domcontentloaded" }).catch(() => undefined);
  log("");
  log(`  ${c.bold("sign in")} ${c.dim("(2FA included), then close the browser —")} ${c.bold("or press Enter here")} ${c.dim("when done.")}`);
  log(`  ${c.dim("I'll save the session and quit the browser for you.")}`);

  // Wait until the owner is done. Belt-and-suspenders so it CANNOT hang (live-caught
  // 2026-08-03: closing tabs left Chrome alive with a lingering page, so pages()===0
  // never fired and the CLI hung). We resolve on ANY of: all pages closed, the browser
  // disconnecting, OR the owner pressing Enter — whichever comes first.
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(poll);
      process.stdin.off("data", onEnter);
      process.stdin.pause();
      resolve();
    };
    const closedNow = () => ctx.pages().length === 0;
    const check = () => setTimeout(() => closedNow() && finish(), 100);
    ctx.on("close", finish);
    ctx.on("page", (p) => p.on("close", check));
    for (const p of ctx.pages()) p.on("close", check);
    // Chrome fully quit / crashed — a hard "window is gone" signal the page events miss.
    (ctx as unknown as { browser?(): { on(e: string, f: () => void): void } | null }).browser?.()?.on?.("disconnected", finish);
    // Fallback poll — catches tab-close semantics the events miss, and a context that
    // has become unusable (throwing = gone).
    const poll = setInterval(() => {
      try { if (closedNow()) finish(); } catch { finish(); }
    }, 1000);
    // Manual escape hatch — the owner is never stuck if auto-detect misses their close.
    const onEnter = () => finish();
    process.stdin.resume();
    process.stdin.once("data", onEnter);
  });

  // Did a session actually land? Read cookies for the domain BEFORE closing, so "saved"
  // isn't a lie when the sign-in never completed (owner's doubt, 2026-08-03).
  let hasSession = false;
  try {
    const cookies = await ctx.cookies(`https://${domain}`).catch(() => [] as unknown[]);
    hasSession = Array.isArray(cookies) && cookies.length > 0;
  } catch { /* context already gone — can't verify, don't overclaim */ }

  // Fully close the context → quits the Chrome the relay launched → releases the
  // profile lock so the daemon can open it for session fetches.
  await ctx.close().catch(() => undefined);
  addLoginDomain(domain);
  log("");
  if (hasSession) {
    log(`  ${c.green("✓ signed in")} ${c.dim(`— ${domain} will now be fetched as you; every other site stays clean.`)}`);
  } else {
    log(`  ${c.yellow("⚠ saved, but I didn't see a session")} ${c.dim(`for ${domain}. If a fetch hits a login wall, run`)} ${c.bold(`relay login ${domain}`)} ${c.dim("again and complete the sign-in.")}`);
  }
  log("");
}

async function cmdDashboard(a: string[]): Promise<void> {
  const port = Number(arg(a, "--port") ?? 7373);
  const preview = a.includes("--preview");
  if (!preview) {
    const liveUrl = dashboardUrl();
    if (liveUrl) {
      log(`relay command center: ${liveUrl}`);
      log("(served by the running relay — detailed history stays on this computer.)");
      openBrowser(liveUrl);
      return;
    }
  }
  const [{ RelayEventStore }, { RelayRuntime }, { serveDashboard }] = await Promise.all([
    import("./audit.js"), import("./runtime.js"), import("./dashboard.js"),
  ]);
  const cfg = load();
  const store = preview ? undefined : new RelayEventStore({ retentionDays: cfg.retentionDays ?? 30 }).init();
  const runtime = preview ? undefined : new RelayRuntime({ daemon: "stopped" });
  const { url } = await serveDashboard(port, { preview, store, runtime, readOnly: !preview });
  log(`relay dashboard: ${url}`);
  log(preview
    ? "(UX preview — sample multi-pod activity; controls are simulated. Ctrl-C to close.)"
    : "(relay stopped — read-only saved history; local to this computer. Ctrl-C to close.)");
  openBrowser(url);
  await new Promise(() => {}); // stay up until Ctrl-C
}

async function cmdStatus(a: string[] = []): Promise<void> {
  const flag = (n: string) => a.includes(n);
  const sinceArg = a[a.indexOf("--since") + 1];
  const window: StatusWindow = a.includes("--since") && sinceArg && sinceArg in WINDOWS ? (sinceArg as StatusWindow) : "24h";
  const pid = isRunning();
  const cfg = load();
  let startedAt: string | undefined;
  try { startedAt = (JSON.parse(readFileSync(dashboardRuntimeFile(), "utf8")) as DashboardRuntimeRecord).startedAt; } catch {}
  // audit.js is fs-only; reload() reads the saved history without pruning or writing.
  const { RelayEventStore } = await import("./audit.js");
  const store = new RelayEventStore({ retentionDays: 30 });
  store.reload();
  // Streamed from disk, not the daemon's bounded window: a busy relay's 7-day counts stay exact.
  const data = statusData(store.scan(Date.now() - WINDOWS[window]), { state: pid ? "running" : "stopped", startedAt, link: pid ? await gatewayLinkState() : undefined }, window);
  const sup = supervisorState();
  const supervisor = sup && {
    pid: pid && sup.supervisorPid === pid ? pid : null,
    daemonPid: pid && sup.supervisorPid === pid ? sup.daemonPid : null,
    state: pid ? sup.state : sup.state === "repair-needed" ? sup.state : "stopped",
    restarts: sup.restarts,
    lastExitReason: sup.lastExitReason,
    lastExitAt: sup.lastExitAt,
  };
  const svc = readRecord(serviceFile());
  const service = svc ? { kind: svc.kind, active: serviceActive(host(), svc, !!pid) } : null;
  if (flag("--json")) return log(JSON.stringify({ ...data, pid, supervisor, service, gateway: cfg.gatewayUrl ?? null, asYou: cfg.loginDomains }, null, 2));
  log(renderStatus(data, { limit: flag("--all") ? Infinity : 10 }));
  if (supervisor) {
    const exit = supervisor.lastExitReason ? `last exit: ${supervisor.lastExitReason}${supervisor.lastExitAt ? `, ${ago(Date.now() - Date.parse(supervisor.lastExitAt))}` : ""}` : "no restarts";
    log("");
    log(c.dim(`supervisor ${supervisor.pid ?? "—"} · daemon ${supervisor.daemonPid ?? "—"} · restarts ${supervisor.restarts} · ${exit}`));
    if (supervisor.state === "repair-needed") log(c.yellow("re-pair needed: the gateway rejected this relay's pairing — run relay start --code <new code> (from your Podway settings)."));
  }
  log("");
  log(service
    ? c.dim(`service: installed (${KIND_LABEL[service.kind]}) · ${service.active ? "running" : "not running"}`)
    : c.dim("service: not installed — run relay install-service to start it at boot"));
  log(c.dim(`gateway ${cfg.gatewayUrl ?? "(unset)"} · as-you ${cfg.loginDomains.length ? cfg.loginDomains.join(", ") : "none"} · --since 1h|24h|7d · --all · --json`));
  log("");
}

/** Live gateway-link state, read from the running daemon's local dashboard (`/data`).
 * The daemon owns this in memory ("never state files"), so a separate `relay status`
 * can only learn it by asking the daemon — this is what makes status honest about a
 * link that dropped (host asleep/offline) instead of just "the process is alive". */
async function gatewayLinkState(): Promise<string> {
  const base = dashboardUrl();
  if (!base) return "starting";
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    const res = await fetch(`${base}/data`, { signal: ac.signal }).finally(() => clearTimeout(timer));
    const data = (await res.json()) as { state?: string };
    return data.state === "connected" || data.state === "reconnecting" || data.state === "stopped" ? data.state : "unknown";
  } catch {
    return "unreachable"; // the daemon isn't answering — relay restart
  }
}

/** Stop-then-start, reusing the stored gateway + reconnect token. The escape hatch for a
 * link that won't come back on its own — though the heartbeat should now auto-recover it. */
async function cmdRestart(a: string[]): Promise<void> {
  const pid = isRunning();
  if (pid) {
    await stopPid(pid, { graceMs: STOP_GRACE_MS, files: [pidFile(), dashboardRuntimeFile()] }); // waits until it is gone
    log(c.dim("restarting the relay…"));
  } else {
    log(c.dim("no relay was running — starting it."));
  }
  return cmdStart(a);
}

/** The pidfile holds the supervisor, which stops its daemon (≤ 4.5 s) before exiting itself. */
const STOP_GRACE_MS = 8_000;

function supervisorState(): SupervisorState | null {
  try { return JSON.parse(readFileSync(supervisorFile(), "utf8")) as SupervisorState; } catch { return null; }
}

async function cmdStop(): Promise<void> {
  const pid = isRunning();
  if (!pid) return log(c.dim("no relay running."));
  const how = await stopPid(pid, { graceMs: STOP_GRACE_MS, files: [pidFile(), dashboardRuntimeFile()] });
  log(how === "killed"
    ? `${c.green("✓")} relay stopped ${c.dim("(it did not exit within 5 s, so it was killed)")}.`
    : `${c.green("✓")} relay stopped.`);
  const svc = readRecord(serviceFile());
  if (svc && svc.kind !== "cron") log(c.dim(`the ${KIND_LABEL[svc.kind]} service starts it again in ~10 s — relay uninstall-service to stop it for good.`));
  else if (svc) log(c.dim("cron starts it again within 5 minutes — relay uninstall-service to stop it for good."));
}

const host = () => realHost({ platform: process.platform, uid: process.getuid?.() ?? -1, user: userInfo().username, home: homedir() });

async function cmdInstallService(): Promise<void> {
  const main = realpathSync(fileURLToPath(import.meta.url));
  if (isNpxPath(main)) die("this relay runs from the npx cache, which npx may wipe (ENOTEMPTY). Install it first:\n  npm i -g @podway/relay@latest\nthen run: relay install-service");
  const cfg = load();
  if (!cfg.consentedAt || !cfg.reconnectToken || !cfg.gatewayUrl) die("pair the relay once first: relay start --code <code> --accept (the code is in your Podway relay settings).");
  const cmd: Cmd = { node: process.execPath, main, relayHome: process.env.PB_RELAY_HOME, logFile: serviceLogFile() };
  const h = host();
  // The service runs its own relay: hand over from a manually started one (cron just finds it running).
  const pid = isRunning();
  const svc = readRecord(serviceFile());
  if (pid && !svc && detectKind(h) !== "cron") {
    log(c.dim("stopping the running relay so the service can take over…"));
    await stopPid(pid, { graceMs: STOP_GRACE_MS, files: [pidFile(), dashboardRuntimeFile()] });
  }
  let res;
  try { res = install(h, cmd, serviceFile()); } catch (e) { return die((e as Error).message); }
  if (!res.record) { for (const n of res.notes) log(n); process.exitCode = 1; return; }
  if (res.kind === "cron" && !isRunning()) await cmdStart([]);
  log(`${c.green("✓")} relay service installed (${KIND_LABEL[res.kind]})${res.record.file ? c.dim(` — ${res.record.file}`) : ""}. It starts at boot and restarts if it stops.`);
  for (const n of res.notes) log(c.yellow(n));
  log(c.dim(`logs: ${res.kind === "systemd-user" ? "journalctl --user -u podway-relay" : res.kind === "systemd-system" ? "journalctl -u podway-relay" : serviceLogFile()}`));
}

async function cmdUninstallService(): Promise<void> {
  const rec = uninstall(host(), serviceFile());
  if (!rec) return log(c.dim("no relay service installed."));
  log(`${c.green("✓")} relay service removed (${KIND_LABEL[rec.kind]}).${rec.kind === "cron" && isRunning() ? c.dim(" The relay still runs until relay stop.") : ""}`);
}

async function dispatch(a: string[]): Promise<void> {
  switch (a[0]) {
    case "start": return cmdStart(a.slice(1));
    case "login": return cmdLogin(a.slice(1));
    case "dashboard": return cmdDashboard(a.slice(1));
    case "status": return cmdStatus(a.slice(1));
    case "stop": return cmdStop();
    case "restart": return cmdRestart(a.slice(1));
    case "install-service": return cmdInstallService();
    case "uninstall-service": return cmdUninstallService();
    case "reset": resetProfile(); return log(`${c.green("✓")} wiped the relay's sessions, logins, and pairing.`);
    default:
      return usage();
  }
}

function usage(): void {
  log("");
  log(`${c.bold("relay")} ${c.dim("— fetch web pages through this machine for your Podway pods")}`);
  log("");
  // `start` carries flags, so it gets its own line rather than blowing out the column.
  log(`  ${c.cyan("start")}  ${c.dim("run the relay in the background:")}`);
  log(`         ${c.dim("relay start --gateway <url> --code <code> --accept")}`);
  log("");
  log(
    rows([
      ["login <site>", "let one site be fetched as you (everything else stays clean)"],
      ["dashboard", "open a local page of what it has fetched"],
      ["status", "is it running, is the gateway link up, and for which sites"],
      ["stop", "stop the relay"],
      ["restart", "stop then start it (e.g. after the host slept)"],
      ["install-service", "start it at boot (systemd / launchd / cron)"],
      ["uninstall-service", "remove that again"],
      ["reset", "forget all sessions, logins, and pairing"],
    ]),
  );
  log("");
}

async function main(): Promise<void> {
  const [, , ...args] = process.argv;
  // The binary IS `relay` now, so commands are top-level (`relay start`, `relay login <site>`).
  // Tolerate a stray leading `relay` — old `relay …` muscle memory, and the daemon's own
  // respawn — so `relay relay start` still resolves.
  if (args[0] === "relay") args.shift();
  return dispatch(args);
}
void main();
