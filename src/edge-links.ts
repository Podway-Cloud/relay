import { RelayTunnel, TUNNEL_BIN_CAP, decodeTunnelData, type TunnelSink } from "./relay-tunnel.js";

/**
 * Extra links to Podway's box edges, for tunnel bytes only (Podway per-box-edge E8). The gateway's
 * relay-hello lists `edges`; the relay links to each with its reconnect token, and a pod on that box then
 * gets its tunnel served box ↔ this machine, never through Podway's central gateway. A link that cannot
 * be made, or is refused, costs nothing: that box's streams keep coming over the main link.
 */
export interface EdgeSocket {
  readyState: number;
  on(ev: "open", cb: () => void): unknown;
  on(ev: "message", cb: (d: unknown, isBinary: boolean) => void): unknown;
  on(ev: "close", cb: (code: number) => void): unknown;
  on(ev: "error", cb: () => void): unknown;
  send(d: string | Buffer, opts?: { binary?: boolean }): void;
  close(): void;
}

export class EdgeLinks {
  private readonly links = new Map<string, { ws: EdgeSocket | null; tunnel: RelayTunnel | null; timer?: ReturnType<typeof setTimeout>; backoff: number }>();
  private token = "";

  constructor(
    private readonly o: {
      connect(url: string): EdgeSocket;
      /** The tunnel for one link — same audit, runtime and owner blocks as the main link. */
      tunnel(sink: TunnelSink): RelayTunnel;
      heartbeat?(ws: EdgeSocket): void;
    },
  ) {}

  /** Link to exactly these edges (from relay-hello). Unlisted links close. */
  set(urls: string[], token: string): void {
    this.token = token;
    // The token goes in the URL: TLS only (plain ws:// is allowed to loopback, for tests).
    const want = new Set(urls.filter((u) => /^wss:\/\//.test(u) || /^ws:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)));
    for (const u of [...this.links.keys()]) if (!want.has(u)) this.drop(u);
    for (const u of want) if (!this.links.has(u)) {
      this.links.set(u, { ws: null, tunnel: null, backoff: 1000 });
      this.open(u);
    }
  }

  get connected(): number {
    return [...this.links.values()].filter((l) => l.ws?.readyState === 1).length;
  }

  private open(url: string): void {
    const l = this.links.get(url);
    if (!l || !this.token) return;
    const ws = this.o.connect(`${url}?token=${encodeURIComponent(this.token)}`);
    let binary = false;
    const tunnel = this.o.tunnel({
      send: (j) => { try { ws.send(j); } catch { /* closing */ } },
      binary: () => binary,
      sendBinary: (f) => { try { ws.send(f, { binary: true }); } catch { /* closing */ } },
    });
    Object.assign(l, { ws, tunnel });
    ws.on("open", () => {
      l.backoff = 1000;
      ws.send(JSON.stringify({ type: "relay-online", caps: [TUNNEL_BIN_CAP] }));
      this.o.heartbeat?.(ws);
    });
    ws.on("message", (d, isBinary) => {
      if (isBinary) {
        const f = decodeTunnelData(Array.isArray(d) ? Buffer.concat(d as Buffer[]) : Buffer.from(d as Buffer));
        if (f) tunnel.handleData(f.id, f.chunk);
        return;
      }
      try {
        const m = JSON.parse(String(d)) as { type?: string; caps?: unknown };
        if (m.type === "relay-hello") binary = Array.isArray(m.caps) && m.caps.includes(TUNNEL_BIN_CAP);
        else if (m.type?.startsWith("tunnel-")) tunnel.handle(m as Parameters<RelayTunnel["handle"]>[0]);
      } catch { /* junk */ }
    });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      tunnel.closeAll();
      if (this.links.get(url) !== l || l.ws !== ws) return;
      l.ws = null;
      // Refused (bad/revoked token): stop trying this edge — its streams keep using the main link.
      if (code === 4401) return;
      l.timer = setTimeout(() => this.open(url), Math.min(l.backoff, 60_000));
      l.timer.unref?.();
      l.backoff *= 2;
    });
  }

  private drop(url: string): void {
    const l = this.links.get(url);
    if (!l) return;
    this.links.delete(url);
    clearTimeout(l.timer);
    l.tunnel?.closeAll();
    try { l.ws?.close(); } catch { /* already gone */ }
  }

  closeAll(): void {
    for (const u of [...this.links.keys()]) this.drop(u);
  }
}
