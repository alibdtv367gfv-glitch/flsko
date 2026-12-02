/**
 * Agent tools for Flsko — a small zod-validated registry.
 *
 * - web_search: no consent needed. Reuses the existing research path:
 *   configured open research provider, else Arabic Wikipedia API
 *   (same behavior as callOpenResearch in flsko-ai.ts).
 * - web_fetch: NEEDS CONSENT. Fetches a URL and returns readable text.
 *   SSRF-safe: http/https only, host resolved and checked against
 *   private/loopback/link-local/reserved ranges, max 3 redirects,
 *   10s timeout, 200KB body cap, HTML stripped to text, never sends
 *   auth headers or cookies.
 *
 * Worker-portable: only fetch + zod + standard JS. No node: imports.
 * Configuration (research provider, fetch, DNS resolver) comes through
 * ToolContext — never from process.env here.
 */

import { z } from "zod";
import { withCircuitBreaker } from "../circuit-breaker";
import type { ConsentStore } from "./consent";

export const WEB_FETCH_TIMEOUT_MS = 10_000;
export const WEB_FETCH_MAX_BODY_BYTES = 200_000;
export const WEB_FETCH_MAX_REDIRECTS = 3;
export const WEB_FETCH_MAX_TEXT_CHARS = 8_000;

export const webSearchArgsSchema = z.object({
  query: z.string().trim().min(1).max(500),
});

export const webFetchArgsSchema = z.object({
  url: z.string().trim().min(1).max(2000),
});

export type ToolName = "web_search" | "web_fetch";

export type ToolDefinition = {
  name: ToolName;
  description: string;
  /** True when the tool may only run with the user's explicit approval. */
  needsConsent: boolean;
  argsSchema: z.ZodTypeAny;
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "web_search",
    description: "ابحث في الويب عن موضوع واعرض مقتطفات موجزة مع عناوين المصادر. لا يحتاج موافقة.",
    needsConsent: false,
    argsSchema: webSearchArgsSchema,
  },
  {
    name: "web_fetch",
    description: "اجلب صفحة ويب عامة واقرأ نصها. يحتاج موافقة صريحة من المستخدم على النطاق أو على هذه المرة فقط.",
    needsConsent: true,
    argsSchema: webFetchArgsSchema,
  },
];

/** Resolves a hostname to IP addresses. Injected so tests can fake DNS. */
export type HostResolver = (hostname: string) => Promise<string[]>;

export type ToolContext = {
  userId: number;
  taskId: string;
  consent: ConsentStore;
  fetchImpl?: typeof fetch;
  resolveHost?: HostResolver;
  researchProviderUrl?: string;
  researchProviderKey?: string;
};

export type ToolResult = {
  ok: boolean;
  text: string;
  meta?: { url?: string; host?: string; chars?: number };
};

/** Thrown when a tool needs browsing consent the user has not given yet. */
export class ConsentRequiredError extends Error {
  url: string;
  host: string;

  constructor(url: string, host: string) {
    super(`تصفح الويب يحتاج موافقة المستخدم على ${host}`);
    this.name = "ConsentRequiredError";
    this.url = url;
    this.host = host;
  }
}

// ---------------------------------------------------------------------------
// IP / hostname safety (SSRF guards)
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

/**
 * Parses IPv4 literals in all the forms attackers use to smuggle a
 * private address past a naive check: dotted decimal, a single 32-bit
 * integer (2130706433), hex (0x7f000001), and octal (0177.0.0.1).
 * Returns the normalized dotted-quad string, or null when not an IP literal.
 */
export function parseIPv4Literal(host: string): string | null {
  const lower = host.toLowerCase();
  // Single integer / hex integer form.
  if (/^(0x[0-9a-f]+|\d+)$/.test(lower)) {
    const n = lower.startsWith("0x") ? Number.parseInt(lower.slice(2), 16) : Number(lower);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  const parts = lower.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    let n: number;
    if (/^0x[0-9a-f]+$/.test(part)) n = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) n = Number.parseInt(part.slice(1), 8);
    else if (/^\d+$/.test(part)) n = Number(part);
    else return null;
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums.join(".");
}

const IPV4_BLOCKED: Array<[number, number]> = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 — "this network"
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 — private
  [0x64400000, 0x647fffff], // 100.64.0.0/10 — CGNAT, not public
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 — loopback
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 — link-local
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 — private
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24 — IETF reserved
  [0xc0000200, 0xc00002ff], // 192.0.2.0/24 — TEST-NET-1
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 — private
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 — benchmarking
  [0xc6336400, 0xc63364ff], // 198.51.100.0/24 — TEST-NET-2
  [0xcb007100, 0xcb0071ff], // 203.0.113.0/24 — TEST-NET-3
  [0xe0000000, 0xefffffff], // 224.0.0.0/4 — multicast
  [0xf0000000, 0xffffffff], // 240.0.0.0/4 — reserved + broadcast
];

export function isPrivateIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return false;
  return IPV4_BLOCKED.some(([from, to]) => value >= from && value <= to);
}

export function isPrivateIPv6(ip: string): boolean {
  // URL.hostname keeps IPv6 literals bracketed ("[::1]") — strip them.
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // fe80::/10 link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 unique-local
  if (lower.startsWith("ff")) return true; // ff00::/8 multicast
  if (lower.startsWith("2001:db8")) return true; // documentation
  if (lower === "100::" || lower.startsWith("100::")) return true; // discard-only
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 — check the embedded IPv4.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]);
  const mappedHex = lower.match(/^::ffff:([0-9a-f:]+)$/);
  if (mappedHex) {
    const hex = mappedHex[1].replace(/:/g, "");
    if (hex.length === 8) {
      const n = Number.parseInt(hex, 16);
      const dotted = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
      return isPrivateIPv4(dotted);
    }
  }
  return false;
}

export function isBlockedHostname(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, "");
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".intranet")) return true;
  if (lower.endsWith(".lan") || lower.endsWith(".home.arpa")) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  if (ip.includes(":")) return isPrivateIPv6(ip);
  return isPrivateIPv4(ip);
}

/**
 * DNS-over-HTTPS resolver (Cloudflare, JSON API) — Worker-portable,
 * uses only fetch. Fails closed: when DNS cannot be verified, the
 * fetch is refused rather than allowed blindly.
 */
export function createDoHResolver(fetchImpl: typeof fetch = fetch): HostResolver {
  return async (hostname: string): Promise<string[]> => {
    const ips: string[] = [];
    for (const type of ["A", "AAAA"] as const) {
      const response = await fetchImpl(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) },
      );
      if (!response.ok) continue;
      const payload = (await response.json()) as { Answer?: Array<{ data?: string }> };
      for (const answer of payload.Answer ?? []) {
        if (typeof answer.data === "string") ips.push(answer.data);
      }
    }
    return ips;
  };
}

/**
 * Validates a URL for fetching: http/https only, no blocked hostnames,
 * no private/reserved IP literals, and — when a resolver is given —
 * every resolved address must be public.
 */
export async function assertSafeUrl(rawUrl: string, resolveHost?: HostResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("الرابط غير صالح");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("يُسمح فقط بروابط http و https");
  }
  if (url.username || url.password) {
    throw new Error("الروابط التي تحمل بيانات دخول غير مسموحة");
  }
  const host = url.hostname.toLowerCase();
  if (isBlockedHostname(host)) {
    throw new Error(`النطاق ${host} محظور`);
  }
  const literal = parseIPv4Literal(host);
  if (literal) {
    if (isPrivateIPv4(literal)) throw new Error(`عنوان IP ${literal} خاص أو محجوز`);
    return url;
  }
  // Bracketed IPv6 literal, e.g. http://[::1]/
  if (host.includes(":")) {
    if (isPrivateIPv6(host)) throw new Error(`عنوان IP ${host} خاص أو محجوز`);
    return url;
  }
  if (resolveHost) {
    let ips: string[];
    try {
      ips = await resolveHost(host);
    } catch {
      throw new Error(`تعذر التحقق من عنوان ${host} — رُفض الجلب احترازيًا`);
    }
    if (!ips.length) throw new Error(`تعذر حل النطاق ${host}`);
    for (const ip of ips) {
      if (isBlockedIp(ip)) throw new Error(`النطاق ${host} يحل إلى عنوان خاص أو محجوز (${ip})`);
    }
  }
  return url;
}

// ---------------------------------------------------------------------------
// HTML → readable text
// ---------------------------------------------------------------------------

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function htmlToText(html: string): string {
  const noScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ");
  const withBreaks = noScripts
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, " ");
  return decodeEntities(stripped).replace(/[ \t\r]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

// ---------------------------------------------------------------------------
// web_search — existing research path (open provider, else Arabic Wikipedia)
// ---------------------------------------------------------------------------

function cleanResearchQuery(userMessage: string): string {
  return (
    userMessage
      .replace(/(جاوبني|رد[ّ ]?علي|بالشامي|بالفصحى|باختصار|بالتفصيل).*/u, "")
      .replace(/^(شو بتعرف عن|ما هو|ما هي|أخبرني عن)\s*/u, "")
      .trim() || userMessage
  );
}

async function runWebSearch(
  args: z.infer<typeof webSearchArgsSchema>,
  ctx: Pick<ToolContext, "fetchImpl" | "researchProviderUrl" | "researchProviderKey">,
): Promise<ToolResult> {
  const doFetch = ctx.fetchImpl ?? fetch;
  const query = cleanResearchQuery(args.query);
  if (ctx.researchProviderUrl) {
    const result = await withCircuitBreaker("open-research", async () => {
      const response = await doFetch(ctx.researchProviderUrl!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(ctx.researchProviderKey ? { authorization: `Bearer ${ctx.researchProviderKey}` } : {}),
        },
        body: JSON.stringify({ query, language: "ar", include_sources: true }),
        signal: AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Open research failed: ${response.status}`);
      const payload = (await response.json()) as {
        answer?: string;
        text?: string;
        summary?: string;
        sources?: Array<{ title?: string; url?: string }>;
      };
      const text = payload.answer || payload.text || payload.summary || "";
      if (!text) throw new Error("Open research returned no answer");
      const sourceText =
        payload.sources
          ?.filter((source) => source.title || source.url)
          .slice(0, 3)
          .map((source) => `\nالمصدر: ${source.title || source.url}`)
          .join("") || "";
      return `${text}${sourceText}`;
    });
    return { ok: true, text: result.slice(0, WEB_FETCH_MAX_TEXT_CHARS) };
  }

  const text = await withCircuitBreaker("wikipedia-ar", async () => {
    const url = `https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=4&srprop=snippet&format=json&utf8=1`;
    const response = await doFetch(url, {
      headers: { accept: "application/json", "user-agent": "Flsko/1.0 (open research)" },
      signal: AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Wikipedia research failed: ${response.status}`);
    const payload = (await response.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string }> };
    };
    const items = payload.query?.search || [];
    const out = items.map((item) => `${item.title || "مصدر"}: ${(item.snippet || "").replace(/<[^>]+>/g, "")}`).join("\n");
    if (!out) throw new Error("Wikipedia returned no research");
    return `مقتطفات من ويكيبيديا العربية للمقارنة:\n${out}`;
  });
  return { ok: true, text: text.slice(0, WEB_FETCH_MAX_TEXT_CHARS) };
}

// ---------------------------------------------------------------------------
// web_fetch — consent-gated, SSRF-safe page fetch
// ---------------------------------------------------------------------------

async function readCappedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > WEB_FETCH_MAX_BODY_BYTES) {
      throw new Error("الصفحة أكبر من الحد المسموح (200KB)");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > WEB_FETCH_MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("الصفحة أكبر من الحد المسموح (200KB)");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function runWebFetch(
  args: z.infer<typeof webFetchArgsSchema>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const doFetch = ctx.fetchImpl ?? fetch;
  const resolver = ctx.resolveHost ?? createDoHResolver(doFetch);
  const initial = await assertSafeUrl(args.url, resolver);
  const host = initial.hostname.toLowerCase();

  // Consent is checked before ANY network fetch of the target.
  const check = await ctx.consent.checkFetchAllowed(ctx.userId, ctx.taskId, args.url);
  if (!check.allowed) {
    throw new ConsentRequiredError(args.url, host);
  }
  if (check.mode === "once" && check.requestId) {
    // One approval = one fetch attempt, even if the fetch then fails.
    await ctx.consent.consumeOnce(ctx.userId, check.requestId);
  }

  let current = initial;
  let response: Response | null = null;
  for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop++) {
    response = await doFetch(current.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS),
      headers: {
        accept: "text/html,application/xhtml+xml,text/plain,*/*;q=0.8",
        "user-agent": "Flsko/1.0",
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) break;
      if (hop === WEB_FETCH_MAX_REDIRECTS) {
        throw new Error("تجاوزت الصفحة الحد المسموح من عمليات إعادة التوجيه (3)");
      }
      try {
        await response.body?.cancel();
      } catch {
        // Body already settled.
      }
      // Every redirect target is re-validated before it is fetched.
      current = await assertSafeUrl(new URL(location, current).toString(), resolver);
      continue;
    }
    break;
  }
  if (!response) throw new Error("تعذر جلب الصفحة");
  if (!response.ok) {
    throw new Error(`تعذر جلب الصفحة: الخادم رد بالحالة ${response.status}`);
  }
  const contentType = response.headers.get("content-type") || "";
  const raw = await readCappedBody(response);
  const text = contentType.includes("html") ? htmlToText(raw) : raw;
  const trimmed = text.replace(/\s+/g, " ").trim().slice(0, WEB_FETCH_MAX_TEXT_CHARS);
  if (!trimmed) throw new Error("الصفحة لا تحتوي نصًا قابلًا للقراءة");
  return {
    ok: true,
    text: trimmed,
    meta: { url: current.toString(), host: current.hostname.toLowerCase(), chars: trimmed.length },
  };
}

// ---------------------------------------------------------------------------
// Registry entry point
// ---------------------------------------------------------------------------

export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const def = TOOL_DEFINITIONS.find((tool) => tool.name === name);
  if (!def) throw new Error(`أداة غير معروفة: ${name}`);
  const args = def.argsSchema.parse(rawArgs);
  if (name === "web_search") return runWebSearch(args as z.infer<typeof webSearchArgsSchema>, ctx);
  return runWebFetch(args as z.infer<typeof webFetchArgsSchema>, ctx);
}
