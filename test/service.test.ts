import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  detectKind, install, uninstall, systemdUnit, launchdPlist, cronLines, stripCron, isNpxPath, unitPath, plistPath,
  type Host, type Cmd, type RunResult,
} from "../src/service.js";

const okR: RunResult = { status: 0, stdout: "", stderr: "" };

/** A fake host: files that "exist", canned command results, and a log of every command run. */
function fakeHost(over: Partial<Host> & { files?: string[]; results?: Record<string, RunResult> } = {}) {
  const calls: string[] = [];
  let crontab: string | null = null;
  const home = mkdtempSync(path.join(tmpdir(), "relay-svc-"));
  const h: Host & { calls: string[]; crontab: () => string | null; setCrontab: (s: string | null) => void } = {
    platform: "linux", uid: 1000, user: "ann", home,
    exists: (p) => (over.files ?? []).includes(p),
    run: (cmd, args, input) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      if (cmd === "crontab" && over.results?.crontab) return over.results.crontab;
      if (line === "crontab -l") return crontab === null ? { status: 1, stdout: "", stderr: "no crontab for ann" } : { ...okR, stdout: crontab };
      if (line === "crontab -") { crontab = input ?? ""; return okR; }
      if (line === "crontab -r") { crontab = null; return okR; }
      return over.results?.[line] ?? okR;
    },
    ...over,
    calls,
    crontab: () => crontab,
    setCrontab: (s) => { crontab = s; },
  };
  return h;
}
const cmd = (h: Host): Cmd => ({ node: "/opt/node 22/bin/node", main: "/usr/lib/node_modules/@podway/relay/dist/main.js", logFile: path.join(h.home, ".podway/relay/service.log") });
const SYSTEMD = ["/run/systemd/system"];

describe("platform detection", () => {
  it("picks the service manager per host", () => {
    expect(detectKind(fakeHost({ platform: "darwin" }))).toBe("launchd");
    expect(detectKind(fakeHost({ platform: "win32" }))).toBeNull();
    expect(detectKind(fakeHost({ files: SYSTEMD }))).toBe("systemd-user");
    expect(detectKind(fakeHost({ files: SYSTEMD, uid: 0 }))).toBe("systemd-system");
    // Synology runs systemd but has no user units → cron.
    expect(detectKind(fakeHost({ files: [...SYSTEMD, "/etc/synoinfo.conf"] }))).toBe("cron");
    // systemd, but no user session bus (ssh without lingering, containers) → cron.
    expect(detectKind(fakeHost({ files: SYSTEMD, results: { "systemctl --user show-environment": { status: 1, stdout: "", stderr: "Failed to connect to bus" } } }))).toBe("cron");
    expect(detectKind(fakeHost({ files: [] }))).toBe("cron");
  });

  it("refuses the npx cache path", () => {
    expect(isNpxPath("/home/ann/.npm/_npx/1a2b/node_modules/@podway/relay/dist/main.js")).toBe(true);
    expect(isNpxPath("/usr/lib/node_modules/@podway/relay/dist/main.js")).toBe(false);
  });
});

describe("generated service files", () => {
  it("systemd unit runs the supervisor in the foreground with absolute paths and Restart=always", () => {
    const h = fakeHost();
    const u = systemdUnit(cmd(h), h, "systemd-user");
    expect(u).toContain(`ExecStart="/opt/node 22/bin/node" "/usr/lib/node_modules/@podway/relay/dist/main.js" start --foreground`);
    expect(u).toContain("Restart=always\nRestartSec=10");
    expect(u).toContain("RestartPreventExitStatus=78"); // a rejected pairing must not restart every 10 s forever
    expect(u).toContain(`Environment="HOME=${h.home}"`);
    expect(u).toContain("WantedBy=default.target");
    expect(systemdUnit(cmd(h), h, "systemd-system")).toContain("WantedBy=multi-user.target");
  });

  it("launchd plist has RunAtLoad + KeepAlive and logs to the relay dir", () => {
    const h = fakeHost({ platform: "darwin" });
    const p = launchdPlist(cmd(h), h);
    expect(p).toContain("<key>Label</key><string>cloud.podway.relay</string>");
    expect(p).toContain("<string>/opt/node 22/bin/node</string>\n    <string>/usr/lib/node_modules/@podway/relay/dist/main.js</string>\n    <string>start</string>\n    <string>--foreground</string>");
    expect(p).toContain("<key>RunAtLoad</key><true/>");
    expect(p).toContain("<key>KeepAlive</key><true/>");
    expect(p).toContain(`<key>StandardOutPath</key><string>${h.home}/.podway/relay/service.log</string>`);
  });

  it("cron: @reboot plus every 5 minutes, a plain (idempotent) start, marked for removal", () => {
    const h = fakeHost();
    expect(cronLines({ ...cmd(h), relayHome: "/x" })).toEqual([
      `@reboot PB_RELAY_HOME='/x' '/opt/node 22/bin/node' '/usr/lib/node_modules/@podway/relay/dist/main.js' start >> '${h.home}/.podway/relay/service.log' 2>&1 # podway-relay`,
      `*/5 * * * * PB_RELAY_HOME='/x' '/opt/node 22/bin/node' '/usr/lib/node_modules/@podway/relay/dist/main.js' start >> '${h.home}/.podway/relay/service.log' 2>&1 # podway-relay`,
    ]);
    expect(stripCron("0 1 * * * backup\n@reboot x # podway-relay\n")).toBe("0 1 * * * backup\n");
    expect(stripCron("@reboot x # podway-relay\n")).toBe("");
  });
});

describe("install / uninstall", () => {
  it("systemd user: writes the unit, enables it, turns linger on, and uninstall undoes exactly that", () => {
    const h = fakeHost({ files: SYSTEMD });
    const rec = path.join(h.home, ".podway/relay/service.json");
    const r = install(h, cmd(h), rec);
    expect(r.kind).toBe("systemd-user");
    expect(readFileSync(unitPath(h, "systemd-user"), "utf8")).toBe(systemdUnit(cmd(h), h, "systemd-user"));
    expect(h.calls).toEqual(expect.arrayContaining(["systemctl --user enable podway-relay.service", "systemctl --user restart podway-relay.service", "loginctl enable-linger ann"]));
    // Idempotent: a second install keeps "we turned linger on" even though linger is now already on.
    const h2 = { ...h, run: (c: string, a: string[], i?: string) => ([c, ...a].join(" ") === "loginctl show-user ann -p Linger" ? { ...okR, stdout: "Linger=yes" } : h.run(c, a, i)) };
    install(h2, cmd(h), rec);
    expect(JSON.parse(readFileSync(rec, "utf8")).lingerAdded).toBe(true);
    expect(uninstall(h, rec)?.kind).toBe("systemd-user");
    expect(existsSync(unitPath(h, "systemd-user"))).toBe(false);
    expect(existsSync(rec)).toBe(false);
    expect(h.calls).toEqual(expect.arrayContaining(["systemctl --user disable --now podway-relay.service", "loginctl disable-linger ann"]));
    expect(uninstall(h, rec)).toBeNull();
  });

  it("systemd user: leaves linger alone when it was already on, and prints the sudo line when it cannot", () => {
    const already = fakeHost({ files: SYSTEMD, results: { "loginctl show-user ann -p Linger": { ...okR, stdout: "Linger=yes" } } });
    const rec = path.join(already.home, "service.json");
    install(already, cmd(already), rec);
    uninstall(already, rec);
    expect(already.calls).not.toContain("loginctl disable-linger ann");
    const denied = fakeHost({ files: SYSTEMD, results: { "loginctl enable-linger ann": { status: 1, stdout: "", stderr: "Access denied" } } });
    expect(install(denied, cmd(denied), path.join(denied.home, "s.json")).notes.join("\n")).toContain("sudo loginctl enable-linger ann");
  });

  it("launchd: writes the plist and bootstraps it; uninstall boots it out and removes it", () => {
    const h = fakeHost({ platform: "darwin", uid: 501 });
    const rec = path.join(h.home, "service.json");
    install(h, cmd(h), rec);
    expect(existsSync(plistPath(h))).toBe(true);
    expect(h.calls).toContain(`launchctl bootstrap gui/501 ${plistPath(h)}`);
    uninstall(h, rec);
    expect(existsSync(plistPath(h))).toBe(false);
    expect(h.calls).toContain("launchctl bootout gui/501/cloud.podway.relay");
  });

  it("cron: keeps the owner's lines, never duplicates ours, and uninstall restores the crontab", () => {
    const h = fakeHost({ files: ["/etc/synoinfo.conf"] });
    const rec = path.join(h.home, "service.json");
    h.setCrontab("0 3 * * * backup\n");
    install(h, cmd(h), rec);
    install(h, cmd(h), rec);
    expect(h.crontab()).toBe("0 3 * * * backup\n" + cronLines(cmd(h)).join("\n") + "\n");
    uninstall(h, rec);
    expect(h.crontab()).toBe("0 3 * * * backup\n");
    // Only our lines: uninstall removes the crontab it created.
    install(fakeHost(), cmd(h), rec);
    const fresh = fakeHost();
    install(fresh, cmd(fresh), rec);
    uninstall(fresh, rec);
    expect(fresh.crontab()).toBeNull();
  });

  it("no crontab at all (DSM without it): installs nothing and prints the Task Scheduler line", () => {
    const h = fakeHost({ files: ["/etc/synoinfo.conf"], results: { crontab: { status: null, stdout: "", stderr: "", missing: true } } });
    const rec = path.join(h.home, "service.json");
    const r = install(h, cmd(h), rec);
    expect(r.record).toBeNull();
    expect(r.notes.join("\n")).toContain("Task Scheduler");
    expect(r.notes.join("\n")).toContain("'/usr/lib/node_modules/@podway/relay/dist/main.js' start");
    expect(existsSync(rec)).toBe(false);
  });
});
