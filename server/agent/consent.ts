/**
 * Consent store for agent web browsing — default DENY.
 *
 * Browsing never happens without an explicit user approval. A fetch that
 * needs consent pauses the task (status needs_consent) until the user
 * approves once, approves the domain, or denies. Approvals expire.
 *
 * Storage is behind the ConsentStore interface: the in-memory
 * implementation here is for the server package. Future: persist in D1
 * (same pattern as the circuit-breaker "Future: persist openedAt in D1").
 *
 * Worker-portable: only standard JS + fetch. No node: imports.
 */

export type ConsentScope = "once" | "domain";

export type ConsentStatus = "pending" | "approved" | "denied" | "expired" | "consumed";

export type ConsentRequest = {
  id: string;
  userId: number;
  taskId: string;
  url: string;
  host: string;
  /** Scope granted on approval ("once" = a single fetch, "domain" = allowlist). */
  scope: ConsentScope | null;
  status: ConsentStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
};

export type ConsentCheck = {
  allowed: boolean;
  mode?: "once" | "domain";
  requestId?: string;
};

export interface ConsentStore {
  requestConsent(userId: number, taskId: string, url: string): Promise<ConsentRequest>;
  getRequest(userId: number, requestId: string): Promise<ConsentRequest | null>;
  getPending(userId: number, taskId?: string): Promise<ConsentRequest[]>;
  approveOnce(userId: number, requestId: string): Promise<ConsentRequest>;
  approveDomain(userId: number, requestId: string): Promise<ConsentRequest>;
  deny(userId: number, requestId: string): Promise<ConsentRequest>;
  revokeDomain(userId: number, host: string): Promise<void>;
  listApprovedDomains(userId: number): Promise<string[]>;
  listConsents(userId: number): Promise<{
    pending: ConsentRequest[];
    approvedDomains: string[];
    denied: ConsentRequest[];
  }>;
  checkFetchAllowed(userId: number, taskId: string, url: string): Promise<ConsentCheck>;
  consumeOnce(userId: number, requestId: string): Promise<boolean>;
}

/** A consent request lives for 10 minutes; after that it is expired, never approved. */
export const CONSENT_TTL_MS = 10 * 60 * 1000;

export function extractHost(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

function newRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `consent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createMemoryConsentStore(options?: { now?: () => number }): ConsentStore {
  const now = options?.now ?? Date.now;
  const requests = new Map<string, ConsentRequest>();
  const approvedDomains = new Map<number, Set<string>>();

  function refresh(request: ConsentRequest): ConsentRequest {
    if (request.status === "pending" && now() > request.expiresAt) {
      request.status = "expired";
    }
    return request;
  }

  function owned(userId: number, requestId: string): ConsentRequest {
    const request = requests.get(requestId);
    if (!request || request.userId !== userId) {
      throw new Error("طلب الموافقة غير موجود");
    }
    return refresh(request);
  }

  return {
    async requestConsent(userId, taskId, url) {
      const host = extractHost(url);
      // Reuse an identical pending request instead of spamming the user.
      for (const request of requests.values()) {
        refresh(request);
        if (
          request.userId === userId &&
          request.taskId === taskId &&
          request.host === host &&
          request.status === "pending"
        ) {
          return request;
        }
      }
      const createdAt = now();
      const request: ConsentRequest = {
        id: newRequestId(),
        userId,
        taskId,
        url,
        host,
        scope: null,
        status: "pending",
        createdAt,
        expiresAt: createdAt + CONSENT_TTL_MS,
        decidedAt: null,
      };
      requests.set(request.id, request);
      return request;
    },

    async getRequest(userId, requestId) {
      const request = requests.get(requestId);
      if (!request || request.userId !== userId) return null;
      return refresh(request);
    },

    async getPending(userId, taskId) {
      const out: ConsentRequest[] = [];
      for (const request of requests.values()) {
        refresh(request);
        if (request.userId !== userId || request.status !== "pending") continue;
        if (taskId !== undefined && request.taskId !== taskId) continue;
        out.push(request);
      }
      return out.sort((a, b) => a.createdAt - b.createdAt);
    },

    async approveOnce(userId, requestId) {
      const request = owned(userId, requestId);
      if (request.status !== "pending") {
        throw new Error("طلب الموافقة لم يعد معلقًا");
      }
      request.status = "approved";
      request.scope = "once";
      request.decidedAt = now();
      return request;
    },

    async approveDomain(userId, requestId) {
      const request = owned(userId, requestId);
      if (request.status !== "pending") {
        throw new Error("طلب الموافقة لم يعد معلقًا");
      }
      request.status = "approved";
      request.scope = "domain";
      request.decidedAt = now();
      let set = approvedDomains.get(userId);
      if (!set) {
        set = new Set<string>();
        approvedDomains.set(userId, set);
      }
      set.add(request.host);
      return request;
    },

    async deny(userId, requestId) {
      const request = owned(userId, requestId);
      if (request.status !== "pending") {
        throw new Error("طلب الموافقة لم يعد معلقًا");
      }
      request.status = "denied";
      request.decidedAt = now();
      return request;
    },

    async revokeDomain(userId, host) {
      approvedDomains.get(userId)?.delete(host.toLowerCase());
    },

    async listApprovedDomains(userId) {
      return [...(approvedDomains.get(userId) ?? [])].sort();
    },

    async listConsents(userId) {
      const pending: ConsentRequest[] = [];
      const denied: ConsentRequest[] = [];
      for (const request of requests.values()) {
        refresh(request);
        if (request.userId !== userId) continue;
        if (request.status === "pending") pending.push(request);
        if (request.status === "denied") denied.push(request);
      }
      pending.sort((a, b) => a.createdAt - b.createdAt);
      denied.sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
      return { pending, approvedDomains: await this.listApprovedDomains(userId), denied: denied.slice(0, 20) };
    },

    async checkFetchAllowed(userId, taskId, url) {
      const host = extractHost(url);
      if (approvedDomains.get(userId)?.has(host)) {
        return { allowed: true, mode: "domain" };
      }
      for (const request of requests.values()) {
        refresh(request);
        if (
          request.userId === userId &&
          request.taskId === taskId &&
          request.host === host &&
          request.status === "approved" &&
          request.scope === "once"
        ) {
          return { allowed: true, mode: "once", requestId: request.id };
        }
      }
      return { allowed: false };
    },

    async consumeOnce(userId, requestId) {
      const request = requests.get(requestId);
      if (!request || request.userId !== userId) return false;
      refresh(request);
      if (request.status !== "approved" || request.scope !== "once") return false;
      request.status = "consumed";
      return true;
    },
  };
}

/** Shared in-memory store for the server package (single process). */
export const consentStore = createMemoryConsentStore();
