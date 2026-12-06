/**
 * The daemon's self-check. It exits (and the supervisor restarts it) when it is no longer doing its
 * job: no gateway link for too long while paired, or memory above a cap. A daemon that swaps a small
 * NAS into a hang cannot be trusted to notice anything else, so this stays a dumb timer.
 */
import { EXIT } from "./supervisor.js";

export interface HealthLimits { maxRssMb: number; linkTimeoutMs: number }

const MB = 1024 * 1024;

/** `--max-rss-mb` / `--link-timeout-min` flags, else RELAY_MAX_RSS_MB / RELAY_LINK_TIMEOUT_MIN, else 300 MB / 5 min. */
export function healthLimits(args: string[], env: NodeJS.ProcessEnv = process.env): HealthLimits {
  const pick = (flag: string, name: string, fallback: number) => {
    const i = args.indexOf(flag);
    const n = Number(i >= 0 ? args[i + 1] : env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return { maxRssMb: pick("--max-rss-mb", "RELAY_MAX_RSS_MB", 300), linkTimeoutMs: pick("--link-timeout-min", "RELAY_LINK_TIMEOUT_MIN", 5) * 60_000 };
}

export function watchHealth(opts: {
  linkUp: () => boolean;
  limits: HealthLimits;
  onUnhealthy: (code: number, reason: string) => void;
  rssBytes?: () => number;
  intervalMs?: number;
  now?: () => number;
}): () => void {
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? 30_000;
  const rss = opts.rssBytes ?? (() => process.memoryUsage.rss());
  let lastUp = now();
  let lastTick = now();
  const timer = setInterval(() => {
    const t = now();
    // A tick far past due means the PROCESS was frozen (a Mac asleep), not that the link is gone:
    // restart the clock rather than exit the moment the host wakes, before reconnect has had a go.
    if (t - lastTick > interval * 2.5) lastUp = t;
    lastTick = t;
    if (opts.linkUp()) lastUp = t;
    const mb = Math.round(rss() / MB);
    let fail: [number, string] | null = null;
    if (mb > opts.limits.maxRssMb) fail = [EXIT.MEMORY, `memory ${mb} MB above the ${opts.limits.maxRssMb} MB cap`];
    else if (t - lastUp > opts.limits.linkTimeoutMs) fail = [EXIT.NO_LINK, `no gateway link for ${Math.round((t - lastUp) / 60_000)} min`];
    if (fail) { clearInterval(timer); opts.onUnhealthy(...fail); }
  }, interval);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

export interface RelayHealthReport {
  type: "relay-health";
  version: string;
  rssMb: number;
  uptimeSec: number;
  restarts: number;
  lastExitReason: string | null;
}

/** Sent to the gateway on connect and every minute: what the owner's and admin's dashboards show. */
export function healthReport(info: { version: string; startedAt: number; restarts: number; lastExitReason: string | null }, now = Date.now(), rssBytes = process.memoryUsage.rss()): RelayHealthReport {
  return {
    type: "relay-health",
    version: info.version,
    rssMb: Math.round(rssBytes / MB),
    uptimeSec: Math.max(0, Math.round((now - info.startedAt) / 1000)),
    restarts: info.restarts,
    lastExitReason: info.lastExitReason,
  };
}
