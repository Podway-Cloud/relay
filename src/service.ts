/**
 * `relay install-service` / `uninstall-service`: start the relay at boot with the host's own service
 * manager, so the owner runs one command instead of hand-writing a unit / plist / crontab.
 *
 * - Linux + systemd: a USER unit (no sudo) plus `loginctl enable-linger` so it starts without a login;
 *   root gets a system unit. The unit runs `relay start --foreground` (the supervisor, in the
 *   foreground) and systemd restarts it if it dies.
 * - macOS: a LaunchAgent (RunAtLoad + KeepAlive) running the same.
 * - Synology DSM / no systemd user session: the user's crontab — `@reboot` plus every 5 minutes, both a
 *   plain `relay start`, which exits 0 when a relay already runs.
 *
 * What install did is recorded in service.json, so uninstall removes exactly that (and only turns
 * linger back off if install turned it on).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ServiceKind = "systemd-user" | "systemd-system" | "launchd" | "cron";
export const KIND_LABEL: Record<ServiceKind, string> = {
  "systemd-user": "systemd user", "systemd-system": "systemd", launchd: "launchd", cron: "cron",
};
export const UNIT = "podway-relay.service";
export const LABEL = "cloud.podway.relay";
const CRON_MARK = "# podway-relay";

export interface RunResult { status: number | null; stdout: string; stderr: string; missing?: boolean }
/** The host, injectable for tests. */
export interface Host {
  platform: NodeJS.Platform;
  uid: number;
  user: string;
  home: string;
  exists(p: string): boolean;
  run(cmd: string, args: string[], input?: string): RunResult;
}

export const realHost = (h: Omit<Host, "exists" | "run">): Host => ({
  ...h,
  exists: existsSync,
  run: (cmd, args, input) => {
    const r = spawnSync(cmd, args, { input, encoding: "utf8", timeout: 30_000 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", missing: (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" };
  },
});

/** The command the service runs: node + the installed main.js (absolute; a boot PATH lacks nvm/npm-global). */
export interface Cmd { node: string; main: string; relayHome?: string; logFile: string }

/** npx unpacks into a cache that it may wipe or leave half-written (ENOTEMPTY) — never point a service at it. */
export const isNpxPath = (p: string): boolean => /[\\/]_npx[\\/]/.test(p);

export function detectKind(h: Host): ServiceKind | null {
  if (h.platform === "darwin") return "launchd";
  if (h.platform !== "linux") return null;
  if (h.exists("/etc/synoinfo.conf")) return "cron"; // DSM has systemd, but no user units
  if (h.exists("/run/systemd/system")) {
    if (h.uid === 0) return "systemd-system";
    if (h.run("systemctl", ["--user", "show-environment"]).status === 0) return "systemd-user";
  }
  return "cron";
}

const pathEnv = (c: Cmd) => `${path.dirname(c.node)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function systemdUnit(c: Cmd, h: Host, kind: "systemd-user" | "systemd-system"): string {
  const env = [`HOME=${h.home}`, `PATH=${pathEnv(c)}`, ...(c.relayHome ? [`PB_RELAY_HOME=${c.relayHome}`] : [])];
  return `[Unit]
Description=Podway relay
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=${q(c.node)} ${q(c.main)} start --foreground
${env.map((e) => `Environment=${q(e)}`).join("\n")}
Restart=always
RestartSec=10
# 78 = the pairing was rejected / never made: restarting cannot help until the owner re-pairs.
RestartPreventExitStatus=78

[Install]
WantedBy=${kind === "systemd-user" ? "default.target" : "multi-user.target"}
`;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function launchdPlist(c: Cmd, h: Host): string {
  const env: [string, string][] = [["HOME", h.home], ["PATH", pathEnv(c)], ...(c.relayHome ? [["PB_RELAY_HOME", c.relayHome] as [string, string]] : [])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(c.node)}</string>
    <string>${xml(c.main)}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(c.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(c.logFile)}</string>
</dict>
</plist>
`;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** The plain start line: what cron runs, and what DSM's Task Scheduler runs if there is no crontab. */
export function startLine(c: Cmd): string {
  return `${c.relayHome ? `PB_RELAY_HOME=${sq(c.relayHome)} ` : ""}${sq(c.node)} ${sq(c.main)} start >> ${sq(c.logFile)} 2>&1`;
}
export function cronLines(c: Cmd): string[] {
  return [`@reboot ${startLine(c)} ${CRON_MARK}`, `*/5 * * * * ${startLine(c)} ${CRON_MARK}`];
}
/** The crontab without our lines — what uninstall writes, and what install appends to (so re-installs don't duplicate). */
export const stripCron = (tab: string): string => tab.split("\n").filter((l) => !l.endsWith(CRON_MARK)).join("\n").replace(/\n*$/, "\n").replace(/^\n$/, "");

export const unitPath = (h: Host, kind: "systemd-user" | "systemd-system") =>
  kind === "systemd-user" ? path.join(h.home, ".config/systemd/user", UNIT) : path.join("/etc/systemd/system", UNIT);
export const plistPath = (h: Host) => path.join(h.home, "Library/LaunchAgents", `${LABEL}.plist`);

export interface ServiceRecord { kind: ServiceKind; file?: string; lingerAdded?: boolean; installedAt: string }

export function readRecord(file: string): ServiceRecord | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as ServiceRecord; } catch { return null; }
}

const fail = (what: string, r: RunResult) => new Error(`${what} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`);
const ok = (what: string, r: RunResult) => { if (r.status !== 0) throw fail(what, r); };

export interface InstallResult { kind: ServiceKind; notes: string[]; record: ServiceRecord | null }

/** Install (or re-install) the service. Idempotent: writes the same file and replaces our cron lines. */
export function install(h: Host, c: Cmd, recordFile: string, now = new Date()): InstallResult {
  const kind = detectKind(h);
  if (!kind) throw new Error(`no supported service manager on ${h.platform} — start the relay with your own startup tool: ${startLine(c)}`);
  const notes: string[] = [];
  const prev = readRecord(recordFile);
  const record: ServiceRecord = { kind, installedAt: now.toISOString() };
  if (kind === "systemd-user" || kind === "systemd-system") {
    const file = unitPath(h, kind);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, systemdUnit(c, h, kind));
    record.file = file;
    const sc = kind === "systemd-user" ? ["--user"] : [];
    ok("systemctl daemon-reload", h.run("systemctl", [...sc, "daemon-reload"]));
    ok("systemctl enable", h.run("systemctl", [...sc, "enable", UNIT]));
    ok("systemctl restart", h.run("systemctl", [...sc, "restart", UNIT]));
    if (kind === "systemd-user") {
      const lingering = /Linger=yes/.test(h.run("loginctl", ["show-user", h.user, "-p", "Linger"]).stdout);
      if (lingering) record.lingerAdded = prev?.lingerAdded ?? false;
      else if (h.run("loginctl", ["enable-linger", h.user]).status === 0) record.lingerAdded = true;
      else notes.push(`to start it at boot before you log in, run once: sudo loginctl enable-linger ${h.user}`);
    }
  } else if (kind === "launchd") {
    const file = plistPath(h);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, launchdPlist(c, h));
    record.file = file;
    h.run("launchctl", ["bootout", `gui/${h.uid}/${LABEL}`]); // not loaded yet is fine
    ok("launchctl bootstrap", h.run("launchctl", ["bootstrap", `gui/${h.uid}`, file]));
  } else {
    const cur = h.run("crontab", ["-l"]);
    if (cur.missing) {
      notes.push("no crontab on this host — add a boot task instead (Synology: Control Panel → Task Scheduler → Create → Triggered Task → User-defined script → Boot-up), running:");
      notes.push(`  ${startLine(c)}`);
      return { kind, notes, record: null };
    }
    // `crontab -l` exits 1 with "no crontab for <user>" when there is none yet.
    const tab = stripCron(cur.status === 0 ? cur.stdout : "") + cronLines(c).join("\n") + "\n";
    ok("crontab", h.run("crontab", ["-"], tab));
  }
  mkdirSync(path.dirname(recordFile), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile, JSON.stringify(record, null, 2), { mode: 0o600 });
  return { kind, notes, record };
}

/** Remove exactly what install added. Returns null when nothing was installed. */
export function uninstall(h: Host, recordFile: string): ServiceRecord | null {
  const record = readRecord(recordFile);
  if (!record) return null;
  if (record.kind === "systemd-user" || record.kind === "systemd-system") {
    const sc = record.kind === "systemd-user" ? ["--user"] : [];
    h.run("systemctl", [...sc, "disable", "--now", UNIT]);
    if (record.file) rmSync(record.file, { force: true });
    h.run("systemctl", [...sc, "daemon-reload"]);
    if (record.lingerAdded) h.run("loginctl", ["disable-linger", h.user]);
  } else if (record.kind === "launchd") {
    h.run("launchctl", ["bootout", `gui/${h.uid}/${LABEL}`]);
    if (record.file) rmSync(record.file, { force: true });
  } else {
    const cur = h.run("crontab", ["-l"]);
    if (cur.status === 0 && cur.stdout.split("\n").some((l) => l.endsWith(CRON_MARK))) {
      const rest = stripCron(cur.stdout);
      ok("crontab", rest.trim() ? h.run("crontab", ["-"], rest) : h.run("crontab", ["-r"]));
    }
  }
  rmSync(recordFile, { force: true });
  return record;
}

/** For `relay status`: is the service manager running it? (cron has no such notion → the relay's own pid.) */
export function serviceActive(h: Host, record: ServiceRecord, relayRunning: boolean): boolean {
  if (record.kind === "systemd-user") return h.run("systemctl", ["--user", "is-active", UNIT]).stdout.trim() === "active";
  if (record.kind === "systemd-system") return h.run("systemctl", ["is-active", UNIT]).stdout.trim() === "active";
  if (record.kind === "launchd") return h.run("launchctl", ["print", `gui/${h.uid}/${LABEL}`]).status === 0 && relayRunning;
  return relayRunning;
}
