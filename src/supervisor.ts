/**
 * `relay start` runs a tiny supervisor that runs the daemon and restarts it when it exits. Plain Node,
 * no systemd/launchd, so a Mac, a Linux box and a NAS behave the same. The daemon exits ITSELF when it
 * is unhealthy (no gateway link for too long, memory above a cap — see health.ts); a hung daemon on a
 * 512 MB NAS used to stay hung until the owner noticed (2026-12-06).
 *
 * Exit codes are the contract between the two: 0 = stopped on purpose (relay stop, the dashboard's
 * Stop) → the supervisor stops too; REPAIR = the gateway rejected the pairing → restarting cannot
 * help, stop and say "re-pair"; anything else (unhealthy, crash, OOM kill) → restart with backoff.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

export const EXIT = { STOPPED: 0, NO_LINK: 75, MEMORY: 76, REPAIR: 78 } as const;

export interface DaemonChild {
  pid?: number;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface SupervisorState {
  state: "running" | "restarting" | "stopped" | "repair-needed";
  supervisorPid: number;
  daemonPid: number | null;
  startedAt: string;
  restarts: number;
  lastExitReason: string | null;
  lastExitAt: string | null;
}

export function exitReason(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return `killed (${signal})`;
  if (code === EXIT.NO_LINK) return "no gateway link";
  if (code === EXIT.MEMORY) return "memory above the cap";
  if (code === EXIT.REPAIR) return "pairing rejected — re-pair with a new code";
  return `crashed (exit ${code})`;
}

export interface SuperviseOptions {
  /** Start one daemon; `restarts`/`lastExitReason` are handed to it for its health report. */
  spawnDaemon: (info: { restarts: number; lastExitReason: string | null }) => DaemonChild;
  /** The daemon's own note on why it exited (more specific than the code), read once per exit. */
  readExitNote?: () => string | undefined;
  onState?: (state: SupervisorState) => void;
  now?: () => number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** A daemon that ran this long before exiting was healthy: the next restart waits minBackoffMs again. */
  healthyResetMs?: number;
  /** On stop: SIGTERM the daemon, SIGKILL it after this. The daemon hard-exits itself within 4 s. */
  stopGraceMs?: number;
  pid?: number;
}

export function supervise(opts: SuperviseOptions): { stop: () => Promise<void>; done: Promise<SupervisorState> } {
  const now = opts.now ?? Date.now;
  const min = opts.minBackoffMs ?? 1_000;
  const max = opts.maxBackoffMs ?? 60_000;
  const healthyResetMs = opts.healthyResetMs ?? 10 * 60_000;
  const iso = () => new Date(now()).toISOString();
  const state: SupervisorState = {
    state: "running", supervisorPid: opts.pid ?? process.pid, daemonPid: null, startedAt: iso(),
    restarts: 0, lastExitReason: null, lastExitAt: null,
  };
  const emit = () => opts.onState?.({ ...state });
  let child: DaemonChild | null = null;
  let childStartedAt = 0;
  let backoff = min;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let finish!: (s: SupervisorState) => void;
  const done = new Promise<SupervisorState>((resolve) => { finish = resolve; });
  const end = (final: SupervisorState["state"]) => {
    state.state = final;
    state.daemonPid = null;
    emit();
    finish({ ...state });
  };

  const start = () => {
    timer = undefined;
    childStartedAt = now();
    const c = opts.spawnDaemon({ restarts: state.restarts, lastExitReason: state.lastExitReason });
    child = c;
    state.state = "running";
    state.daemonPid = c.pid ?? null;
    emit();
    c.once("exit", (code, signal) => {
      child = null;
      state.daemonPid = null;
      if (stopping) return end("stopped");
      state.lastExitReason = opts.readExitNote?.() ?? exitReason(code, signal);
      state.lastExitAt = iso();
      if (code === EXIT.STOPPED && !signal) return end("stopped");
      if (code === EXIT.REPAIR) return end("repair-needed");
      if (now() - childStartedAt >= healthyResetMs) backoff = min;
      state.restarts++;
      state.state = "restarting";
      emit();
      timer = setTimeout(start, backoff);
      backoff = Math.min(backoff * 2, max);
    });
  };

  const stop = async () => {
    if (stopping) return void (await done);
    stopping = true;
    if (timer) { clearTimeout(timer); timer = undefined; }
    const c = child;
    if (!c) { end("stopped"); return; }
    c.kill("SIGTERM");
    const kill = setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } }, opts.stopGraceMs ?? 4_500);
    await done;
    clearTimeout(kill);
  };

  start();
  return { stop, done };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** One supervisor per data dir: the pidfile is created exclusively; a stale one (dead pid) is taken over. */
export function acquireLock(file: string, pid = process.pid): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let held = 0;
      try { held = Number(readFileSync(file, "utf8").trim()); } catch { /* vanished */ }
      if (held && held !== pid && alive(held)) return false;
      try { unlinkSync(file); } catch { /* raced */ }
    }
  }
  return false;
}
