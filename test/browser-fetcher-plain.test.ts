import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A host where Chromium cannot start (a Synology NAS, live 2026-12-06): every launch throws.
const launches = vi.hoisted(() => ({ n: 0 }));
vi.mock("playwright", () => {
  const fail = async () => {
    launches.n++;
    throw new Error("browserType.launch: Target page, context or browser has been closed");
  };
  return { chromium: { launch: fail, launchPersistentContext: fail } };
});
// DNS: example.com is public; lan.example.com is a public NAME that resolves to the LAN.
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => [{ address: host.startsWith("lan.") ? "192.168.1.5" : "93.184.215.14", family: 4 }],
}));

const { BrowserFetcher } = await import("../src/browser-fetcher.js");

const make = () => new BrowserFetcher({ profileDir: "/nonexistent", isSessionDomain: () => false, version: "9.9.9" });
const res = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers });

describe("BrowserFetcher plain-HTTP fallback (no browser can launch)", () => {
  let calls: { url: string; ua: string | null }[];
  beforeEach(() => {
    launches.n = 0;
    calls = [];
  });
  afterEach(() => vi.unstubAllGlobals());

  const stubFetch = (route: (url: string) => Response) =>
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, ua: new Headers(init?.headers).get("user-agent") });
      return route(url);
    });

  it("falls back to a plain fetch with an honest UA and marks it via: plain", async () => {
    stubFetch(() => res(200, "<html>hello</html>"));
    const out = await make().fetch({ id: "1", url: "https://example.com/a" });
    expect(out).toMatchObject({ status: 200, body: "<html>hello</html>", finalUrl: "https://example.com/a", via: "plain" });
    expect(calls[0]!.ua).toBe("podway-relay/9.9.9");
  });

  it("remembers the launch failure: the next fetch does not retry the browser", async () => {
    stubFetch(() => res(200, "ok"));
    const f = make();
    await f.fetch({ id: "1", url: "https://example.com/" });
    const after = launches.n;
    await f.fetch({ id: "2", url: "https://example.com/" });
    expect(after).toBeGreaterThan(0);
    expect(launches.n).toBe(after);
  });

  it("follows redirects, re-checking every hop", async () => {
    stubFetch((u) => (u.endsWith("/a") ? res(302, "", { location: "/b" }) : res(200, "landed")));
    const out = await make().fetch({ id: "1", url: "https://example.com/a" });
    expect(out).toMatchObject({ status: 200, body: "landed", finalUrl: "https://example.com/b" });
  });

  it("the guard still blocks a redirect to a private IP — never requested", async () => {
    stubFetch((u) => (u.startsWith("https://example.com") ? res(302, "", { location: "http://192.168.1.1/admin" }) : res(200, "router")));
    await expect(make().fetch({ id: "1", url: "https://example.com/" })).rejects.toThrow(/non-public/);
    expect(calls.map((c) => c.url)).toEqual(["https://example.com/"]);
  });

  it("the guard blocks a public name that resolves to a LAN address", async () => {
    stubFetch(() => res(200, "nas"));
    await expect(make().fetch({ id: "1", url: "https://lan.example.com/" })).rejects.toThrow(/non-public/);
    expect(calls).toEqual([]);
  });

  it("caps the body size", async () => {
    stubFetch(() => res(200, "x".repeat(11 * 1024 * 1024)));
    const out = await make().fetch({ id: "1", url: "https://example.com/" });
    expect(out.body.length).toBeLessThanOrEqual(10 * 1024 * 1024);
  });
});
