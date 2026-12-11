import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("relay start is idempotent (the cron service runs it every 5 minutes)", () => {
  it("exits 0 quietly when a relay is already running", () => {
    const home = mkdtempSync(path.join(tmpdir(), "relay-start-"));
    // Any live pid stands in for a running supervisor: this test process.
    writeFileSync(path.join(home, "relay.pid"), String(process.pid));
    const r = spawnSync(process.execPath, [path.join(here, "../dist/main.js"), "start"], {
      env: { ...process.env, PB_RELAY_HOME: home }, encoding: "utf8", timeout: 10_000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("already running");
    expect(r.stderr).toBe("");
  });
});

describe("relay install-service refuses to run from the npx cache", () => {
  it("tells the owner to npm i -g first", () => {
    const root = mkdtempSync(path.join(tmpdir(), "relay-npx-"));
    const pkg = path.join(root, "_npx", "abc", "node_modules", "@podway", "relay");
    cpSync(path.join(here, "../dist"), path.join(pkg, "dist"), { recursive: true });
    cpSync(path.join(here, "../package.json"), path.join(pkg, "package.json"));
    const r = spawnSync(process.execPath, [path.join(pkg, "dist/main.js"), "install-service"], {
      env: { ...process.env, PB_RELAY_HOME: mkdtempSync(path.join(tmpdir(), "relay-home-")) }, encoding: "utf8", timeout: 10_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("npm i -g @podway/relay@latest");
  });
});

describe("relay start --foreground without a pairing (what systemd runs after a rejected pairing)", () => {
  it("exits 78 so the unit's RestartPreventExitStatus stops the 10-second restart loop", () => {
    const home = mkdtempSync(path.join(tmpdir(), "relay-unpaired-"));
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ gatewayUrl: "ws://127.0.0.1:9", consentedAt: "2026-12-11T00:00:00Z", loginDomains: [] }));
    const r = spawnSync(process.execPath, [path.join(here, "../dist/main.js"), "start", "--foreground"], {
      env: { ...process.env, PB_RELAY_HOME: home }, encoding: "utf8", timeout: 10_000,
    });
    expect(r.status).toBe(78);
    expect(r.stderr).toContain("need --code");
  });
});
