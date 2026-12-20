import { describe, it, expect, afterEach } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { EdgeLinks, type EdgeSocket } from "../src/edge-links.js";
import { RelayTunnel, decodeTunnelData, encodeTunnelData, type DialedSocket, type Dialer } from "../src/relay-tunnel.js";

let cleanup: Array<() => void> = [];
afterEach(() => { cleanup.forEach((f) => f()); cleanup = []; });
const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return ok();
};

function fakeTarget() {
  const handlers: Record<string, ((c?: Buffer) => void)[]> = {};
  const written: Buffer[] = [];
  const sock = {
    on(ev: string, cb: (c?: Buffer) => void) { (handlers[ev] ??= []).push(cb); return sock; },
    write: (c: Buffer) => written.push(c),
    end() {}, destroy() {},
    remoteAddress: "93.184.216.34",
  } as unknown as DialedSocket;
  const dial: Dialer = (_h, _p, onConnect) => (queueMicrotask(() => onConnect(sock)), sock);
  return { dial, written: () => Buffer.concat(written).toString(), emit: (ev: string, c?: Buffer) => handlers[ev]?.forEach((h) => h(c)) };
}

async function edgeServer(onConn: (ws: WebSocket, url: string) => void) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws, req) => onConn(ws, req.url ?? ""));
  cleanup.push(() => wss.close());
  return `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/relay-tunnel`;
}

describe("EdgeLinks (relay ↔ box edge)", () => {
  it("links with the token, serves a tunnel stream there in binary, and closes when unlisted", async () => {
    const t = fakeTarget();
    let edgeWs: WebSocket | null = null;
    let urlSeen = "";
    const fromRelay: unknown[] = [];
    const url = await edgeServer((ws, u) => {
      edgeWs = ws;
      urlSeen = u;
      ws.on("message", (d, bin) => fromRelay.push(bin ? decodeTunnelData(d as Buffer) : JSON.parse(String(d))));
      ws.send(JSON.stringify({ type: "relay-hello", caps: ["bin1"] }));
    });
    const links = new EdgeLinks({
      connect: (u) => new WebSocket(u) as unknown as EdgeSocket,
      tunnel: (sink) => new RelayTunnel(sink, { dial: t.dial }),
    });
    cleanup.push(() => links.closeAll());
    links.set([url], "TOK");
    expect(await until(() => links.connected === 1)).toBe(true);
    expect(urlSeen).toBe("/relay-tunnel?token=TOK");
    expect(await until(() => fromRelay.length > 0)).toBe(true);
    expect(fromRelay[0]).toEqual({ type: "relay-online", caps: ["bin1"] });

    edgeWs!.send(JSON.stringify({ type: "tunnel-open", id: "et-phx-1", host: "example.com", port: 443 }));
    expect(await until(() => fromRelay.some((m) => (m as { type?: string }).type === "tunnel-ready"))).toBe(true);
    edgeWs!.send(encodeTunnelData("et-phx-1", Buffer.from("GET /")), { binary: true });
    expect(await until(() => t.written() === "GET /")).toBe(true);
    t.emit("data", Buffer.from("HTTP/1.1 200"));
    expect(await until(() => fromRelay.some((m) => (m as { id?: string }).id === "et-phx-1" && Buffer.isBuffer((m as { chunk?: Buffer }).chunk)))).toBe(true);

    links.set([], "TOK");
    expect(await until(() => edgeWs!.readyState === WebSocket.CLOSED)).toBe(true);
  });

  it("stops trying an edge that refuses the token (4401), and retries one that drops", async () => {
    let conns = 0;
    const refuse = await edgeServer((ws) => (conns++, ws.close(4401, "bad")));
    let drops = 0;
    const flaky = await edgeServer((ws) => (drops++, ws.close(1011, "blip")));
    const links = new EdgeLinks({ connect: (u) => new WebSocket(u) as unknown as EdgeSocket, tunnel: (sink) => new RelayTunnel(sink) });
    cleanup.push(() => links.closeAll());
    links.set([refuse, flaky], "TOK");
    expect(await until(() => drops >= 2)).toBe(true);
    expect(conns).toBe(1);
  });
});
