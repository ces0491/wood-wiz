import type { ScrapedProduct } from "../../src/lib/types";

const USER_AGENT =
  "wood-wiz/0.1 (+https://github.com/ces0491/wood-wiz; price comparison bot)";

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 1000;
// Ceiling on a server-supplied Retry-After. Shopify and Cloudflare typically
// ask for a few seconds; an origin asking for minutes is telling us the run is
// a write-off, and blocking that long would eat the workflow's 15m budget.
const MAX_RETRY_AFTER_MS = 15000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface HttpErrorResponse {
  server?: string | null;
  body?: string;
}

// Thrown for any non-ok response. Carries the status and any Retry-After the
// origin sent, both of which are lost if we only stringify into the message.
//
// The message also names the Server header and summarises the body. On
// 2026-11-29 Lancehoudt and Namibian Hardwood both logged a bare "HTTP 403",
// with nothing to say whether a CDN, a host firewall or WordPress refused the
// scraper. The header alone can't settle that behind Cloudflare, which stamps
// "server: cloudflare" on the origin's own responses too, so the body goes in.
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    url: string,
    retryAfterMs?: number,
    response: HttpErrorResponse = {},
  ) {
    const server = response.server ? ` (server: ${response.server})` : "";
    const body = response.body?.trim() ? `: ${summariseBody(response.body, "response")}` : "";
    super(`HTTP ${status} for ${url}${server}${body}`);
    this.name = "HttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// Retry-After is either delta-seconds ("120") or an HTTP-date
// ("Wed, 21 Oct 2026 07:28:00 GMT"). Returns undefined for an absent or
// unparseable header, and clamps past dates to 0.
export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();

  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10) * 1000;

  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

// Transient failures worth retrying: request timeouts (the AbortController
// fired — surfaces as AbortError), network-level errors (DNS, reset sockets —
// fetch reports these as a TypeError "fetch failed"), 5xx responses, and 429.
// 429 is the one 4xx that is definitionally transient — the origin is asking
// us to slow down, not telling us the URL is wrong. Runner IPs are shared, so
// a scheduled scrape can land mid-cooldown from someone else's traffic.
// Other 4xx responses and JSON parse errors are NOT retried — they won't fix
// themselves on a second attempt, and retrying end-of-pagination 4xx would
// just add latency before scrapeWooCommerce breaks the loop.
export function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError") return true; // request timed out
  if (err.name === "TypeError") return true; // network-level fetch failure
  if (err instanceof HttpError) return err.status === 429 || err.status >= 500;
  return /HTTP (?:5\d\d|429)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(
    err.message,
  );
}

// How long to wait before the next attempt. Honours a server-supplied
// Retry-After, but never retries sooner than our own linear backoff would have
// (a "Retry-After: 0" is no licence to hammer) and never blocks longer than
// MAX_RETRY_AFTER_MS.
export function retryDelayMs(err: unknown, backoffMs: number, attempt: number): number {
  const retryAfter = err instanceof HttpError ? err.retryAfterMs : undefined;
  return Math.max(Math.min(retryAfter ?? 0, MAX_RETRY_AFTER_MS), backoffMs * attempt);
}

// fetch reports a network-level failure as a bare TypeError "fetch failed" (or
// "terminated", mid-body) and keeps the reason on `cause`: connect timeout,
// DNS, reset socket, TLS. A timeout is an AbortError that names neither the URL
// nor the budget. Lancehoudt's failure on 2026-11-19 logged "fetch failed" and
// nothing else, so the cause had to be inferred from how long the step took.
export function describeFetchFailure(
  err: unknown,
  url: string,
  timeoutMs: number,
  attempts: number,
): string {
  const where = `${url} (${attempts} attempt${attempts === 1 ? "" : "s"})`;
  if (!(err instanceof Error)) return `${String(err)} for ${where}`;
  if (err.name === "AbortError") return `timed out after ${timeoutMs}ms for ${where}`;

  const { cause } = err;
  if (!(cause instanceof Error)) return `${err.message} for ${where}`;
  // Node reports a host that fails on more than one address as an
  // AggregateError with an empty message and one error per address tried.
  const reasons = cause instanceof AggregateError ? cause.errors : [cause];
  const detail = reasons.map((r) => (r instanceof Error ? r.message : String(r))).join("; ");
  const code = (cause as NodeJS.ErrnoException).code;
  const suffix = code && !detail.includes(code) ? ` [${code}]` : "";
  return `${err.message} for ${where}: ${detail}${suffix}`;
}

export interface FetchRetryOptions {
  attempts?: number;
  backoffMs?: number;
}

// Single-vendor scrapes used to abort the whole run on one transient timeout
// (e.g. Lancehoudt's WooCommerce API occasionally exceeds the 20s budget under
// load). Retry transient failures with linear backoff before giving up.
export async function fetchText(
  url: string,
  timeoutMs = 20000,
  opts: FetchRetryOptions = {},
): Promise<string> {
  const { attempts = DEFAULT_ATTEMPTS, backoffMs = DEFAULT_BACKOFF_MS } = opts;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json,*/*" },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        // A body that fails to arrive mustn't turn an HTTP error into a
        // network error, which would be retried and reported as something else.
        const body = await res.text().catch(() => "");
        throw new HttpError(res.status, url, parseRetryAfter(res.headers.get("retry-after")), {
          server: res.headers.get("server"),
          body,
        });
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < attempts && isRetryableError(err)) {
        // Linear backoff: 1s, then 2s. Give a slow origin room to recover.
        await sleep(retryDelayMs(err, backoffMs, attempt));
        continue;
      }
      // HttpError already names its status, URL and server, and callers branch on it.
      if (err instanceof HttpError) throw err;
      throw new Error(describeFetchFailure(err, url, timeoutMs, attempt), { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr; // unreachable: the final attempt always returns or throws
}

// Known bot-challenge pages, matched on markers in their HTML. A store API
// answering with one of these, under a 200 or an error status, means the host
// is refusing the scraper, which no retry or parser change will fix.
const CHALLENGE_MARKERS: { pattern: RegExp; name: string }[] = [
  { pattern: /sgcaptcha/i, name: "SiteGround anti-bot challenge" },
  { pattern: /cf-chl|challenge-platform|cf_chl_opt/i, name: "Cloudflare challenge" },
  { pattern: /wordfence/i, name: "Wordfence block page" },
  { pattern: /imunify360|bot-protection/i, name: "Imunify360 bot protection" },
];

/**
 * A one-line account of a body that should have been JSON.
 *
 * JSON.parse's own message keeps the first ten characters, so Stompies'
 * failures read `"<html><hea"... is not valid JSON` for four days with nothing
 * to say what the page was.
 */
export function describeNonJson(body: string): string {
  return summariseBody(body, "non-JSON response");
}

// Names a known challenge page, or calls the body `unrecognised`, then adds
// the page title, the size and the start of the body.
function summariseBody(body: string, unrecognised: string): string {
  const challenge = CHALLENGE_MARKERS.find((m) => m.pattern.test(body));
  const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
  const snippet = body.replace(/\s+/g, " ").trim().slice(0, 160);
  const what = challenge ? `${challenge.name} page` : unrecognised;
  return `${what}${title ? ` titled "${title}"` : ""} (${body.length} bytes): ${snippet}`;
}

export async function fetchJson<T = unknown>(
  url: string,
  timeoutMs = 20000,
  opts: FetchRetryOptions = {},
): Promise<T> {
  const text = await fetchText(url, timeoutMs, opts);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON from ${url}, got ${describeNonJson(text)}`);
  }
}

// Shopify exposes /products.json on most storefronts with paginated product
// data. Page size defaults to 30; max 250 with ?limit=. We iterate until an
// empty page is returned.
interface ShopifyProduct {
  id: number;
  title: string;
  handle: string;
  body_html?: string;
  images: { src: string }[];
  variants: {
    id: number;
    title: string;
    price: string;
    compare_at_price: string | null;
    available: boolean;
    grams?: number;
    weight?: number;
    weight_unit?: string;
  }[];
}

export async function scrapeShopify(
  vendorId: string,
  storeUrl: string,
): Promise<ScrapedProduct[]> {
  const base = storeUrl.replace(/\/$/, "");
  const out: ScrapedProduct[] = [];
  const now = new Date().toISOString();
  for (let page = 1; page < 20; page++) {
    const url = `${base}/products.json?limit=250&page=${page}`;
    const data = await fetchJson<{ products: ShopifyProduct[] }>(url);
    if (!data.products || data.products.length === 0) break;
    for (const p of data.products) {
      for (const v of p.variants) {
        const price = parseFloat(v.price);
        if (!Number.isFinite(price) || price <= 0) continue;
        // Many Shopify stores set placeholder grams (e.g. 10g). Only trust
        // the field when it represents at least 1kg — otherwise fall back to
        // the variant title so the regex parser can find a real weight.
        const grams = v.grams ?? 0;
        const rawWeight =
          grams >= 1000
            ? `${grams / 1000}kg ${v.title}`
            : v.title;
        out.push({
          vendorId,
          externalId: `${p.id}-${v.id}`,
          title: p.variants.length > 1 ? `${p.title} — ${v.title}` : p.title,
          url: `${base}/products/${p.handle}?variant=${v.id}`,
          imageUrl: p.images?.[0]?.src,
          priceZar: price,
          regularPriceZar: v.compare_at_price ? parseFloat(v.compare_at_price) : undefined,
          inStock: v.available,
          rawWeightLabel: rawWeight,
          scrapedAt: now,
        });
      }
    }
    if (data.products.length < 250) break;
  }
  return out;
}

// WooCommerce Store API (public, no auth) lives at /wp-json/wc/store/v1/products
// on modern WooCommerce installs. Older sites may need HTML scraping instead.
export interface WooProduct {
  id: number;
  name: string;
  permalink: string;
  is_in_stock: boolean;
  prices: {
    price: string;
    regular_price: string;
    currency_minor_unit: number;
    price_range?: { min_amount: string; max_amount: string } | null;
  };
  images: { src: string }[];
  variation: string;
  type: string;
  weight?: string;
}

export interface WooPriceExtraction {
  priceZar: number;
  maxPriceZar?: number;
  regularPriceZar?: number;
}

// Pulls the customer-facing price (and optionally a max + sale-comparison
// regular price) out of a WooCommerce Store API product. Variable products
// are the awkward case: their parent `price` field is a stale default that
// doesn't match any selectable variant. See FAQ "delivery zones or other
// variants" for the user-facing version of this.
export function extractWooPrice(p: WooProduct): WooPriceExtraction | null {
  const minor = p.prices?.currency_minor_unit ?? 2;
  const divisor = Math.pow(10, minor);

  const isVariable = p.type === "variable";
  const range = p.prices?.price_range;
  let priceStr: string;
  let maxPriceZar: number | undefined;
  if (isVariable) {
    // Storefront shows price_range when variants differ, else regular_price
    // when all variants share a price. Both correspond to the same minimum.
    // Using || instead of ?? so empty strings (which some Woo installs
    // return for absent prices) fall through correctly.
    priceStr = range?.min_amount || p.prices?.regular_price || p.prices?.price || "0";
    if (range?.max_amount && range.max_amount !== range.min_amount) {
      maxPriceZar = parseFloat(range.max_amount) / divisor;
    }
  } else {
    priceStr = p.prices?.price || "0";
  }

  const price = parseFloat(priceStr) / divisor;
  if (!Number.isFinite(price) || price <= 0) return null;

  // Don't compute regular_price for variable products — we're already using
  // it (or range min) as the displayed price, so a "Sale" badge would be
  // structurally wrong.
  const regular =
    !isVariable && p.prices?.regular_price
      ? parseFloat(p.prices.regular_price) / divisor
      : undefined;

  return {
    priceZar: price,
    maxPriceZar,
    regularPriceZar: regular && regular !== price ? regular : undefined,
  };
}

export async function scrapeWooCommerce(
  vendorId: string,
  storeUrl: string,
): Promise<ScrapedProduct[]> {
  const base = storeUrl.replace(/\/$/, "");
  const out: ScrapedProduct[] = [];
  const now = new Date().toISOString();
  for (let page = 1; page < 30; page++) {
    const url = `${base}/wp-json/wc/store/v1/products?per_page=100&page=${page}`;
    let data: WooProduct[];
    try {
      data = await fetchJson<WooProduct[]>(url);
    } catch (err) {
      // Past the last page the Store API answers 200 with [] on the stores we
      // scrape, and some installs answer 400 instead. Anything else on a later
      // page is a real failure. Stopping the loop there used to publish a
      // truncated catalogue under an ok status, which the yield check can't
      // see because the raw and normalised counts shrink together.
      if (page > 1 && err instanceof HttpError && err.status === 400) break;
      throw err;
    }
    if (!Array.isArray(data) || data.length === 0) break;
    for (const p of data) {
      const extracted = extractWooPrice(p);
      if (!extracted) continue;
      out.push({
        vendorId,
        externalId: String(p.id),
        title: p.name,
        url: p.permalink,
        imageUrl: p.images?.[0]?.src,
        priceZar: extracted.priceZar,
        maxPriceZar: extracted.maxPriceZar,
        regularPriceZar: extracted.regularPriceZar,
        inStock: p.is_in_stock,
        rawWeightLabel: p.weight ? `${p.weight}kg` : undefined,
        scrapedAt: now,
      });
    }
    if (data.length < 100) break;
  }
  return out;
}

export function logScraper(vendorId: string, ...args: unknown[]) {
  console.log(`[${vendorId}]`, ...args);
}
