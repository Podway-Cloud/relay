import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock, EXIT, supervise, type SupervisorState } from "../src/supervisor.js";
import { healthLimits, healthReport, watchHealth } from "../src/health.js";

class FakeChild extends EventEmitter {
  static next = 100;
  pid = FakeChild.next++;
  signals: string[] = [];
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean { this.signals.push(signal); return true; }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void { this.emit("exit", code, signal); }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

function harness(opts: { note?: () => string | undefined } = {}) {
  const children: FakeChild[] = [];
  const states: SupervisorState[] = [];
  const spawns: Array<{ restarts: number; lastExitReason: string | null }> = [];
  const sup = supervise({
    spawnDaemon: (info) => { spawns.push(info); const c = new FakeChild(); children.push(c); return c; },
    readExitNote: opts.note,
    onState: (s) => states.push(s),
    now: () => Date.now(),
    pid: 42,
  });
  return { sup, children, states, spawns, last: () => children[children.length - 1]!, state: () => states[states.length - 1]! };
}

describe("relay supervisor", () => {
  it("restarts a daemon that exits, backing off 1 s → 60 s", async () => {
    const h = harness();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      const before = h.children.length;
      h.last().exit(EXIT.NO_LINK);
      const t0 = Date.now();
      while (h.children.length === before) await vi.advanceTimersByTimeAsync(100);
      delays.push(Date.now() - t0);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    expect(h.state()).toMatchObject({ state: "running", restarts: 8, lastExitReason: "no gateway link", supervisorPid: 42 });
    // The daemon is told how often it was restarted and why, for its health report.
    expect(h.spawns[8]).toEqual({ restarts: 8, lastExitReason: "no gateway link" });
  });

  it("resets the backoff after a daemon ran healthy for 10 minutes", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) { h.last().exit(1); await vi.advanceTimersByTimeAsync(60_000); }
    expect(h.children).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    h.last().exit(EXIT.MEMORY);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.children).toHaveLength(6);
  });

  it("prefers the daemon's own exit note over the generic code reason", async () => {
    const h = harness({ note: () => "memory 412 MB above the 300 MB cap" });
    h.last().exit(EXIT.MEMORY);
    expect(h.state()).toMatchObject({ state: "restarting", lastExitReason: "memory 412 MB above the 300 MB cap" });
  });

  it("stops (no restart) when the daemon exits 0 — relay stop / the dashboard's Stop", async () => {
    const h = harness();
    h.last().exit(0);
    expect((await h.sup.done).state).toBe("stopped");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("stops and says re-pair when the gateway rejected the pairing", async () => {
    const h = harness();
    h.last().exit(EXIT.REPAIR);
    expect(await h.sup.done).toMatchObject({ state: "repair-needed", daemonPid: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("a crash or an OOM kill is restarted", async () => {
    const h = harness();
    h.last().exit(null, "SIGKILL");
    expect(h.state().lastExitReason).toBe("killed (SIGKILL)");
    await vi.advanceTimersByTimeAsync(1000);
    h.last().exit(134);
    expect(h.state().lastExitReason).toBe("crashed (exit 134)");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.children).toHaveLength(3);
  });

  it("stop(): SIGTERMs the daemon, SIGKILLs it if it hangs, and never restarts it", async () => {
    const h = harness();
    const child = h.last();
    const stopped = h.sup.stop();
    expect(child.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    child.exit(null, "SIGKILL");
    await stopped;
    expect((await h.sup.done).state).toBe("stopped");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("stop() during a backoff wait cancels the pending restart", async () => {
    const h = harness();
    h.last().exit(1);
    await h.sup.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children).toHaveLength(1);
    expect((await h.sup.done).state).toBe("stopped");
  });
});

describe("one supervisor per data dir", () => {
  it("takes a free or stale lock, refuses a live one", () => {
    vi.useRealTimers();
    const file = path.join(mkdtempSync(path.join(tmpdir(), "relay-lock-")), "relay.pid");
    expect(acquireLock(file, 111)).toBe(true);
    // Held by a live process (this test's own pid stands in for a running supervisor).
    writeFileSync(file, String(process.pid));
    expect(acquireLock(file, 222)).toBe(false);
    // Held by a dead pid → stale → taken over.
    writeFileSync(file, "2147480000");
    expect(acquireLock(file, 333)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("333");
  });
});

describe("daemon self-check", () => {
  const limits = { maxRssMb: 300, linkTimeoutMs: 5 * 60_000 };

  it("exits NO_LINK after the link has been down for the timeout", async () => {
    let up = true;
    const onUnhealthy = vi.fn();
    watchHealth({ linkUp: () => up, limits, onUnhealthy, rssBytes: () => 50e6 });
    await vi.advanceTimersByTimeAsync(60_000);
    up = false;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(onUnhealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    expect(onUnhealthy.mock.calls[0]![0]).toBe(EXIT.NO_LINK);
    expect(onUnhealthy.mock.calls[0]![1]).toMatch(/^no gateway link for \d+ min$/);
  });

  it("a link that comes back in time resets the clock", async () => {
    let up = false;
    const onUnhealthy = vi.fn();
    watchHealth({ linkUp: () => up, limits, onUnhealthy, rssBytes: () => 50e6 });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    up = true;
    await vi.advanceTimersByTimeAsync(30_000);
    up = false;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(onUnhealthy).not.toHaveBeenCalled();
  });

  it("exits MEMORY when RSS goes above the cap", async () => {
    let rss = 100 * 1024 * 1024;
    const onUnhealthy = vi.fn();
    watchHealth({ linkUp: () => true, limits, onUnhealthy, rssBytes: () => rss });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onUnhealthy).not.toHaveBeenCalled();
    rss = 412 * 1024 * 1024;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onUnhealthy).toHaveBeenCalledWith(EXIT.MEMORY, "memory 412 MB above the 300 MB cap");
  });

  it("a frozen process (host asleep) does not count the sleep as link-down time", async () => {
    let up = true;
    const onUnhealthy = vi.fn();
    watchHealth({ linkUp: () => up, limits, onUnhealthy, rssBytes: () => 50e6 });
    await vi.advanceTimersByTimeAsync(30_000);
    up = false;
    // Timers paused while asleep: the wall clock jumps an hour between two ticks.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onUnhealthy).not.toHaveBeenCalled();
  });

  it("limits come from flags, then env, then 300 MB / 5 min", () => {
    expect(healthLimits([], {})).toEqual({ maxRssMb: 300, linkTimeoutMs: 300_000 });
    expect(healthLimits([], { RELAY_MAX_RSS_MB: "200", RELAY_LINK_TIMEOUT_MIN: "10" })).toEqual({ maxRssMb: 200, linkTimeoutMs: 600_000 });
    expect(healthLimits(["--max-rss-mb", "150", "--link-timeout-min", "2"], { RELAY_MAX_RSS_MB: "200" })).toEqual({ maxRssMb: 150, linkTimeoutMs: 120_000 });
    expect(healthLimits(["--max-rss-mb", "nope"], {})).toEqual({ maxRssMb: 300, linkTimeoutMs: 300_000 });
  });

  it("builds the health report the gateway stores", () => {
    expect(healthReport({ version: "0.2.8", startedAt: 0, restarts: 2, lastExitReason: "no gateway link" }, 90_500, 123 * 1024 * 1024))
      .toEqual({ type: "relay-health", version: "0.2.8", rssMb: 123, uptimeSec: 91, restarts: 2, lastExitReason: "no gateway link" });
  });
});
