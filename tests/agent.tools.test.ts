import { describe, expect, it } from "vitest";
import {
  ConsentRequiredError,
  assertSafeUrl,
  executeTool,
  htmlToText,
  isPrivateIPv4,
  isPrivateIPv6,
  parseIPv4Literal,
  type HostResolver,
  type ToolContext,
} from "../server/agent/tools";
import { createMemoryConsentStore } from "../server/agent/consent";

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function fakeFetch(handler: FetchHandler): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

const PUBLIC_RESOLVER: HostResolver = async () => ["93.184.216.34"];

function toolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 1,
    taskId: "task-1",
    consent: createMemoryConsentStore(),
    resolveHost: PUBLIC_RESOLVER,
    fetchImpl: fakeFetch(async () => new Response("ok", { status: 200 })),
    ...overrides,
  };
}

async function grantDomain(ctx: ToolContext, url: string) {
  const request = await ctx.consent.requestConsent(ctx.userId, ctx.taskId, url);
  await ctx.consent.approveDomain(ctx.userId, request.id);
}

describe("SSRF guards", () => {
  it("parses obfuscated IPv4 literals to their real address", () => {
    expect(parseIPv4Literal("2130706433")).toBe("127.0.0.1");
    expect(parseIPv4Literal("0x7f000001")).toBe("127.0.0.1");
    expect(parseIPv4Literal("0177.0.0.1")).toBe("127.0.0.1");
    expect(parseIPv4Literal("127.0.0.1")).toBe("127.0.0.1");
    expect(parseIPv4Literal("example.com")).toBeNull();
  });

  it("classifies private and reserved IPv4 ranges", () => {
    for (const ip of ["10.0.0.5", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.1.1", "0.0.0.0", "100.64.0.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255"]) {
      expect(isPrivateIPv4(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "93.184.216.34", "1.1.1.1"]) {
      expect(isPrivateIPv4(ip)).toBe(false);
    }
  });

  it("classifies private IPv6 ranges and mapped IPv4", () => {
    for (const ip of ["::1", "fe80::1", "fc00::1", "fd00::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateIPv6(ip)).toBe(true);
    }
    expect(isPrivateIPv6("2606:4700:4700::1111")).toBe(false);
  });

  it.each([
    ["http://127.0.0.1/admin", "loopback literal"],
    ["http://10.0.0.5/", "private 10/8"],
    ["http://192.168.1.1/", "private 192.168/16"],
    ["http://169.254.1.1/", "link-local"],
    ["http://[::1]/", "IPv6 loopback"],
    ["http://[fe80::1]/", "IPv6 link-local"],
    ["http://2130706433/", "decimal-encoded loopback"],
    ["http://0x7f000001/", "hex-encoded loopback"],
    ["http://0177.0.0.1/", "octal-encoded loopback"],
    ["http://localhost/", "localhost name"],
    ["http://api.internal/", ".internal name"],
    ["file:///etc/passwd", "file scheme"],
    ["ftp://example.com/file", "ftp scheme"],
    ["javascript:alert(1)", "javascript scheme"],
    ["https://user:secret@example.com/", "URL with credentials"],
  ])("rejects %s (%s)", async (url) => {
    await expect(assertSafeUrl(url, PUBLIC_RESOLVER)).rejects.toThrow();
  });

  it("allows a public URL whose DNS resolves to a public IP", async () => {
    const url = await assertSafeUrl("https://example.com/page", PUBLIC_RESOLVER);
    expect(url.hostname).toBe("example.com");
  });

  it("blocks a host that resolves to a private IP (DNS rebinding)", async () => {
    const evilResolver: HostResolver = async () => ["10.1.2.3"];
    await expect(assertSafeUrl("https://evil.example.com/", evilResolver)).rejects.toThrow("خاص أو محجوز");
  });

  it("fails closed when DNS cannot be verified", async () => {
    const brokenResolver: HostResolver = async () => {
      throw new Error("dns down");
    };
    await expect(assertSafeUrl("https://example.com/", brokenResolver)).rejects.toThrow("احترازيًا");
    const emptyResolver: HostResolver = async () => [];
    await expect(assertSafeUrl("https://example.com/", emptyResolver)).rejects.toThrow("تعذر حل النطاق");
  });
});

describe("htmlToText", () => {
  it("strips scripts, styles and tags and decodes entities", () => {
    const text = htmlToText(
      `<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>عنوان</h1><p>نص &amp; مثال &#65;</p></body></html>`,
    );
    expect(text).toContain("عنوان");
    expect(text).toContain("نص & مثال A");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("color:red");
  });
});

describe("web_fetch — consent gate", () => {
  it("refuses to fetch without consent and never touches the network", async () => {
    let calls = 0;
    const ctx = toolContext({
      fetchImpl: fakeFetch(async () => {
        calls += 1;
        return new Response("secret");
      }),
    });
    await expect(executeTool("web_fetch", { url: "https://example.com/page" }, ctx)).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(calls).toBe(0);
  });

  it("fetches and strips HTML after a domain grant, without auth headers", async () => {
    let seenHeaders: Record<string, string> = {};
    const ctx = toolContext({
      fetchImpl: fakeFetch(async (_url, init) => {
        seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response("<html><body><h1>أهلًا</h1><p>محتوى الصفحة</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }),
    });
    await grantDomain(ctx, "https://example.com/page");
    const result = await executeTool("web_fetch", { url: "https://example.com/page" }, ctx);
    expect(result.ok).toBe(true);
    expect(result.text).toContain("محتوى الصفحة");
    expect(result.meta?.host).toBe("example.com");
    expect(seenHeaders).not.toHaveProperty("authorization");
    expect(seenHeaders).not.toHaveProperty("cookie");
  });

  it("an approve-once grant allows exactly one fetch", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async () => new Response("صفحة عامة", { headers: { "content-type": "text/plain" } })),
    });
    const request = await ctx.consent.requestConsent(ctx.userId, ctx.taskId, "https://example.com/page");
    await ctx.consent.approveOnce(ctx.userId, request.id);
    const first = await executeTool("web_fetch", { url: "https://example.com/page" }, ctx);
    expect(first.text).toContain("صفحة عامة");
    await expect(executeTool("web_fetch", { url: "https://example.com/page" }, ctx)).rejects.toBeInstanceOf(ConsentRequiredError);
  });

  it("re-validates redirect targets and blocks a redirect to a private IP", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async (url) => {
        if (url === "https://example.com/start") {
          return new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } });
        }
        return new Response("should not be fetched");
      }),
    });
    await grantDomain(ctx, "https://example.com/start");
    await expect(executeTool("web_fetch", { url: "https://example.com/start" }, ctx)).rejects.toThrow("خاص أو محجوز");
  });

  it("stops after 3 redirects", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async () => new Response("", { status: 302, headers: { location: "https://example.com/next" } })),
    });
    await grantDomain(ctx, "https://example.com/start");
    await expect(executeTool("web_fetch", { url: "https://example.com/start" }, ctx)).rejects.toThrow("إعادة التوجيه");
  });

  it("rejects oversized bodies", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async () => new Response("x".repeat(300_000), { headers: { "content-type": "text/plain" } })),
    });
    await grantDomain(ctx, "https://example.com/big");
    await expect(executeTool("web_fetch", { url: "https://example.com/big" }, ctx)).rejects.toThrow("200KB");
  });

  it("reports non-OK statuses instead of returning an error page as text", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async () => new Response("not found", { status: 404 })),
    });
    await grantDomain(ctx, "https://example.com/missing");
    await expect(executeTool("web_fetch", { url: "https://example.com/missing" }, ctx)).rejects.toThrow("404");
  });

  it("uses the DNS-over-HTTPS resolver by default when none is injected", async () => {
    const seen: string[] = [];
    const ctx = toolContext({
      resolveHost: undefined,
      fetchImpl: fakeFetch(async (url) => {
        seen.push(url);
        if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
          return new Response(JSON.stringify({ Answer: [{ data: "93.184.216.34" }] }), { headers: { "content-type": "application/json" } });
        }
        return new Response("صفحة عبر DoH", { headers: { "content-type": "text/plain" } });
      }),
    });
    await grantDomain(ctx, "https://example.com/page");
    const result = await executeTool("web_fetch", { url: "https://example.com/page" }, ctx);
    expect(result.text).toContain("صفحة عبر DoH");
    expect(seen.some((url) => url.startsWith("https://cloudflare-dns.com/dns-query"))).toBe(true);
  });
});

describe("web_search", () => {
  it("falls back to Arabic Wikipedia when no research provider is configured", async () => {
    const ctx = toolContext({
      fetchImpl: fakeFetch(async (url) => {
        expect(url).toContain("ar.wikipedia.org");
        return new Response(
          JSON.stringify({ query: { search: [{ title: "الذكاء الاصطناعي", snippet: "تعريف <b>مختصر</b>" }] } }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });
    const result = await executeTool("web_search", { query: "الذكاء الاصطناعي" }, ctx);
    expect(result.text).toContain("الذكاء الاصطناعي");
    expect(result.text).not.toContain("<b>");
  });

  it("uses the configured research provider when present", async () => {
    const ctx = toolContext({
      researchProviderUrl: "https://research.example.test/search",
      researchProviderKey: "test-key",
      fetchImpl: fakeFetch(async (url, init) => {
        expect(url).toBe("https://research.example.test/search");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(JSON.stringify({ answer: "جواب البحث", sources: [{ title: "مصدر 1", url: "https://example.com/1" }] }), {
          headers: { "content-type": "application/json" },
        });
      }),
    });
    const result = await executeTool("web_search", { query: "سؤال تجريبي" }, ctx);
    expect(result.text).toContain("جواب البحث");
    expect(result.text).toContain("مصدر 1");
  });
});

describe("tool registry validation", () => {
  it("rejects unknown tools and invalid args with zod", async () => {
    const ctx = toolContext();
    await expect(executeTool("no_such_tool", {}, ctx)).rejects.toThrow("غير معروفة");
    await expect(executeTool("web_search", { query: "" }, ctx)).rejects.toThrow();
    await expect(executeTool("web_search", {}, ctx)).rejects.toThrow();
    await expect(executeTool("web_fetch", { url: "not a url" }, ctx)).rejects.toThrow("الرابط غير صالح");
  });
});
