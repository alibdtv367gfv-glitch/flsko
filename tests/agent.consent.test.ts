import { describe, expect, it } from "vitest";
import {
  CONSENT_TTL_MS,
  createMemoryConsentStore,
} from "../server/agent/consent";

describe("consent store — default deny", () => {
  it("denies browsing when nothing was approved", async () => {
    const store = createMemoryConsentStore();
    expect(await store.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({ allowed: false });
    expect(await store.listApprovedDomains(1)).toEqual([]);
  });

  it("approve-once allows exactly one fetch, then denies again", async () => {
    const store = createMemoryConsentStore();
    const request = await store.requestConsent(1, "task-1", "https://example.com/page");
    expect(request.status).toBe("pending");

    await store.approveOnce(1, request.id);
    const check = await store.checkFetchAllowed(1, "task-1", "https://example.com/page");
    expect(check).toMatchObject({ allowed: true, mode: "once", requestId: request.id });

    expect(await store.consumeOnce(1, request.id)).toBe(true);
    expect(await store.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({ allowed: false });
    // Consuming twice is a no-op.
    expect(await store.consumeOnce(1, request.id)).toBe(false);
  });

  it("approve-domain allows repeated fetches until revoked", async () => {
    const store = createMemoryConsentStore();
    const request = await store.requestConsent(1, "task-1", "https://example.com/a");
    await store.approveDomain(1, request.id);

    expect(await store.checkFetchAllowed(1, "task-1", "https://example.com/b")).toMatchObject({ allowed: true, mode: "domain" });
    expect(await store.checkFetchAllowed(1, "task-2", "https://example.com/c")).toMatchObject({ allowed: true, mode: "domain" });
    expect(await store.listApprovedDomains(1)).toEqual(["example.com"]);

    await store.revokeDomain(1, "example.com");
    expect(await store.checkFetchAllowed(1, "task-1", "https://example.com/b")).toEqual({ allowed: false });
    expect(await store.listApprovedDomains(1)).toEqual([]);
  });

  it("denial blocks the fetch and is listed", async () => {
    const store = createMemoryConsentStore();
    const request = await store.requestConsent(1, "task-1", "https://example.com/page");
    await store.deny(1, request.id);

    expect(await store.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({ allowed: false });
    const list = await store.listConsents(1);
    expect(list.denied).toHaveLength(1);
    expect(list.denied[0]?.id).toBe(request.id);
    expect(list.pending).toHaveLength(0);
  });

  it("reuses an identical pending request instead of duplicating it", async () => {
    const store = createMemoryConsentStore();
    const first = await store.requestConsent(1, "task-1", "https://example.com/page");
    const second = await store.requestConsent(1, "task-1", "https://example.com/page");
    expect(second.id).toBe(first.id);
    expect(await store.getPending(1, "task-1")).toHaveLength(1);
  });

  it("requests expire after 10 minutes and can no longer be approved", async () => {
    let nowMs = 1_000_000;
    const store = createMemoryConsentStore({ now: () => nowMs });
    const request = await store.requestConsent(1, "task-1", "https://example.com/page");
    expect(request.expiresAt - request.createdAt).toBe(CONSENT_TTL_MS);

    nowMs += CONSENT_TTL_MS + 1;
    const fetched = await store.getRequest(1, request.id);
    expect(fetched?.status).toBe("expired");
    expect(await store.getPending(1)).toHaveLength(0);
    await expect(store.approveOnce(1, request.id)).rejects.toThrow("لم يعد معلقًا");
  });

  it("a user cannot see or decide another user's requests", async () => {
    const store = createMemoryConsentStore();
    const request = await store.requestConsent(1, "task-1", "https://example.com/page");
    expect(await store.getRequest(2, request.id)).toBeNull();
    await expect(store.approveOnce(2, request.id)).rejects.toThrow("غير موجود");
    await expect(store.deny(2, request.id)).rejects.toThrow("غير موجود");
  });
});
