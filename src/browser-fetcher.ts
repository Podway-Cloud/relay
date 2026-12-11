import { lookup } from "node:dns/promises";
import { publicHostOf, type FetchJob, type FetchOutput, type Fetcher } from "./relay-client.js";
import { isDisallowedTarget } from "./net-guard.js";

/**
 * Fetch a page on the OWNER's machine, choosing the session per the login policy.
 *
 *  - A host the owner explicitly signed into (`isSessionDomain`) is fetched in the
 *    PERSISTENT profile — as them, with their cookies. That is the deliberate,
 *    opt-in "fetch as me".
 *  - Every other host is fetched in a fresh EPHEMERAL context with no cookies — the
 *    residential IP, but not the owner's accounts. So a prompt-injected pod fetching
 *    gmail.com gets a logged-out page, not the owner's inbox.
 *
 * Both contexts: one page per request, always closed; warm and recycled after N pages;
 * scrape and return bytes, never an eval channel or a live handle.
 */
export interface BrowserOptions {
  profileDir: string;
  channel?: string;
  navTimeoutMs?: number;
  /** Hard ceiling on a WHOLE fetch (launch + nav + read). A browser that stalls past
   * this is aborted and torn down so it can't hang the relay — see `fetch`. */
  fetchDeadlineMs?: number;
  recycleAfter?: number;
  headless?: boolean;
  /** Does this host use the owner's signed-in session? Read from config per fetch. */
  isSessionDomain: (host: string) => boolean;
  /** Relay version, for the plain fallback's honest User-Agent. */
  version?: string;
}

/** A browser that could not START (missing, or crashing on launch) — not a page that failed. */
class BrowserLaunchError extends Error {}

const NO_BROWSER_RETRY_MS = 10 * 60_000;
const PLAIN_TIMEOUT_MS = 20_000;
const PLAIN_MAX_BYTES = 10 * 1024 * 1024;
const PLAIN_MAX_HOPS = 10;

/** The SSRF guard for a plain-fetch hop: the same public-host rule the relay applies to
 * every request, plus the resolved addresses (a public NAME pointing at the LAN). */
async function assertPublic(url: string): Promise<void> {
  const host = publicHostOf(url);
  if (!host) throw new Error("redirected to a non-public address");
  // ponytail: check-then-connect, so DNS rebinding between lookup and fetch is not covered.
  const addrs = await lookup(new URL(url).hostname, { all: true });
  if (addrs.some((a) => isDisallowedTarget(a.address))) throw new Error("refused: resolves to a non-public address");
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > PLAIN_MAX_BYTES) {
      chunks.push(value.subarray(0, PLAIN_MAX_BYTES - n));
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    n += value.length;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The fallback for a host where no browser can start: a plain HTTP GET, honest UA, no
 * cookies (never the owner's session), redirects followed by hand so EVERY hop passes the
 * guard before it is requested. A JS-rendered page comes back as a shell; the pod's
 * verifier judges it like any other rung.
 */
async function plainFetch(url: string, version: string): Promise<FetchOutput> {
  const signal = AbortSignal.timeout(PLAIN_TIMEOUT_MS);
  let current = url;
  for (let hop = 0; hop <= PLAIN_MAX_HOPS; hop++) {
    await assertPublic(current);
    const res = await fetch(current, { redirect: "manual", signal, headers: { "user-agent": `podway-relay/${version}` } });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => undefined);
      current = new URL(location, current).href;
      continue;
    }
    return { status: res.status, body: await readCapped(res), finalUrl: current, session: false, via: "plain" };
  }
  throw new Error("too many redirects");
}

interface Page {
  goto(url: string, o: { waitUntil: string; timeout: number }): Promise<{ status(): number } | null>;
  content(): Promise<string>;
  url(): string;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
  clearCookies(options?: { domain?: string | RegExp }): Promise<void>;
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
}

export class BrowserFetcher {
  private browser: { newContext(o?: Record<string, unknown>): Promise<Context> } | null = null;
  private session: Context | null = null; // persistent profile (login domains)
  private served = 0;
  /** Until when we skip the browser after a launch failure (a crashing Chromium would
   * otherwise be relaunched — and crash — on every fetch). */
  private noBrowserUntil = 0;

  constructor(private readonly opts: BrowserOptions) {}

  private async pw() {
    return (await import("playwright").catch(() => {
      throw new Error("Playwright missing. The relay bundles it; reinstall: npx @podway/relay@latest");
    })) as typeof import("playwright");
  }

  /**
   * Launch, preferring the owner's installed Chrome (no download) and falling back to
   * Playwright's bundled Chromium. A missing browser entirely is a clear, actionable
   * error, not a stack trace.
   */
  private async launch<T>(fn: (o: Record<string, unknown>) => Promise<T>): Promise<T> {
    const base = { headless: this.opts.headless ?? true, viewport: { width: 1440, height: 900 } };
    try {
      return await fn({ ...base, channel: this.opts.channel ?? "chrome" });
    } catch {
      try {
        return await fn(base); // bundled chromium
      } catch (e) {
        throw new BrowserLaunchError(
          `no browser found. Install one for the relay: npx playwright install chromium  (${String(e).slice(0, 400)})`,
        );
      }
    }
  }

  private async sessionCtx(): Promise<Context> {
    if (this.session) return this.session;
    const pw = await this.pw();
    this.session = (await this.launch((o) =>
      pw.chromium.launchPersistentContext(this.opts.profileDir, o),
    )) as unknown as Context;
    return this.session;
  }

  private async cleanCtx(): Promise<Context> {
    if (!this.browser) {
      const pw = await this.pw();
      this.browser = (await this.launch((o) => pw.chromium.launch(o))) as unknown as {
        newContext(o?: Record<string, unknown>): Promise<Context>;
      };
    }
    return this.browser.newContext({ viewport: { width: 1440, height: 900 } });
  }

  /**
   * WATCHDOG: a fetch that stalls (a site refusing a headless browser, a hung context,
   * a wedged persistent profile) must NEVER hang the relay — that was the whole
   * "relay running but nothing comes back" failure (live-caught on reddit, 2026-08-03).
   * The nav timeout only bounds `goto`; launch, `content()`, and context creation could
   * hang unbounded. So the whole fetch races a hard deadline, and on a blown deadline we
   * TEAR DOWN the browser so the NEXT fetch relaunches clean rather than inheriting a
   * wedged one.
   */
  readonly fetch: Fetcher = async (job: FetchJob): Promise<FetchOutput> => {
    const version = this.opts.version ?? "0";
    if (Date.now() < this.noBrowserUntil) return plainFetch(job.url, version);
    const host = hostOf(job.url);
    const useSession = this.opts.isSessionDomain(host);
    const deadlineMs = this.opts.fetchDeadlineMs ?? 25_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`relay fetch timed out after ${deadlineMs}ms`)), deadlineMs);
    });
    try {
      return await Promise.race([this.doFetch(job, useSession), deadline]);
    } catch (e) {
      await this.resetBrowser(useSession); // a hung/errored browser must not poison the next fetch
      if (!(e instanceof BrowserLaunchError)) throw e;
      // No browser can start here (none installed, or Chromium crashes — a NAS). Serve
      // what a plain fetch can, and don't retry the browser for a while.
      this.noBrowserUntil = Date.now() + NO_BROWSER_RETRY_MS;
      return plainFetch(job.url, version);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  private async doFetch(job: FetchJob, useSession: boolean): Promise<FetchOutput> {
    const ctx = useSession ? await this.sessionCtx() : await this.cleanCtx();
    const page = await ctx.newPage();
    try {
      const res = await page.goto(job.url, { waitUntil: "domcontentloaded", timeout: this.opts.navTimeoutMs ?? 20_000 });
      await page.waitForTimeout(1500);
      const out: FetchOutput = { status: res?.status() ?? 0, body: await page.content(), finalUrl: page.url(), session: useSession };
      this.served++;
      return out;
    } finally {
      await page.close().catch(() => undefined);
      // Ephemeral contexts are closed immediately (each is single-use); the persistent
      // session stays warm. Recycle the shared clean browser after N pages.
      if (!useSession) await ctx.close().catch(() => undefined);
      if (this.served >= (this.opts.recycleAfter ?? 200) && this.browser) {
        const b = this.browser as unknown as { close(): Promise<void> };
        this.browser = null;
        this.served = 0;
        await b.close().catch(() => undefined);
      }
    }
  }

  /** Drop the wedged context so the next fetch launches a fresh one. */
  private async resetBrowser(useSession: boolean): Promise<void> {
    if (useSession) {
      const s = this.session;
      this.session = null;
      await (s as unknown as { close?(): Promise<void> })?.close?.().catch(() => undefined);
    } else {
      const b = this.browser;
      this.browser = null;
      this.served = 0;
      await (b as unknown as { close?(): Promise<void> })?.close?.().catch(() => undefined);
    }
  }

  /** Remove only one site's relay-profile cookies; clean contexts and siblings stay intact. */
  async revokeDomain(domain: string): Promise<void> {
    const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ctx = await this.sessionCtx();
    await ctx.clearCookies({ domain: new RegExp(`(^|\\.)${escaped}$`, "i") });
  }

  async close(): Promise<void> {
    await this.session?.close().catch(() => undefined);
    await (this.browser as unknown as { close?(): Promise<void> })?.close?.().catch(() => undefined);
  }
}
