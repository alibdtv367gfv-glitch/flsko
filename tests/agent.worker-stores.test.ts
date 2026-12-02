import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertWorkerRateLimit } from "../cloudflare/agent/ratelimit";
import { createD1ConsentStore, createD1TaskStore } from "../cloudflare/agent/stores";
import { buildTask } from "../server/agent/runner";
import { createTestD1 } from "./helpers/sqlite-d1";

const SCHEMA = readFileSync(resolve(process.cwd(), "cloudflare/schema.sql"), "utf8");

function setup() {
  const { db, d1 } = createTestD1();
  // The migration file itself must be valid SQLite.
  db.exec(SCHEMA);
  return { db, d1 };
}

describe("agent schema.sql", () => {
  it("creates the agent tables", () => {
    const { db } = setup();
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'agent_%' ORDER BY name`)
      .all() as Array<{ name: string }>;
    expect(names.map((row) => row.name)).toEqual([
      "agent_consents",
      "agent_domain_grants",
      "agent_rate_limits",
      "agent_tasks",
    ]);
  });
});

describe("D1 consent store", () => {
  it("denies by default and approves once, consuming the approval on use", async () => {
    const { d1 } = setup();
    const consent = createD1ConsentStore(d1);
    expect(await consent.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({
      allowed: false,
    });
    const request = await consent.requestConsent(1, "task-1", "https://example.com/page");
    expect(request.status).toBe("pending");
    expect(request.host).toBe("example.com");

    await consent.approveOnce(1, request.id);
    expect(await consent.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({
      allowed: true,
      mode: "once",
      requestId: request.id,
    });
    expect(await consent.consumeOnce(1, request.id)).toBe(true);
    expect(await consent.consumeOnce(1, request.id)).toBe(false);
    expect(await consent.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({
      allowed: false,
    });
  });

  it("approves a domain for later tasks and revokes it", async () => {
    const { d1 } = setup();
    const consent = createD1ConsentStore(d1);
    const request = await consent.requestConsent(1, "task-1", "https://example.com/a");
    await consent.approveDomain(1, request.id);
    expect(await consent.checkFetchAllowed(1, "task-2", "https://example.com/b")).toEqual({
      allowed: true,
      mode: "domain",
    });
    expect(await consent.listApprovedDomains(1)).toEqual(["example.com"]);
    await consent.revokeDomain(1, "example.com");
    expect(await consent.listApprovedDomains(1)).toEqual([]);
    expect(await consent.checkFetchAllowed(1, "task-2", "https://example.com/b")).toEqual({
      allowed: false,
    });
  });

  it("records denials and reuses an identical pending request", async () => {
    const { d1 } = setup();
    const consent = createD1ConsentStore(d1);
    const first = await consent.requestConsent(1, "task-1", "https://example.com/page");
    const second = await consent.requestConsent(1, "task-1", "https://example.com/page");
    expect(second.id).toBe(first.id);
    await consent.deny(1, first.id);
    const listed = await consent.listConsents(1);
    expect(listed.pending).toHaveLength(0);
    expect(listed.denied).toHaveLength(1);
    expect(listed.denied[0]?.id).toBe(first.id);
    expect(await consent.checkFetchAllowed(1, "task-1", "https://example.com/page")).toEqual({
      allowed: false,
    });
  });

  it("expires a pending request after 10 minutes and isolates users", async () => {
    const { d1 } = setup();
    let fakeNow = 1_700_000_000_000;
    const consent = createD1ConsentStore(d1, { now: () => fakeNow });
    const request = await consent.requestConsent(1, "task-1", "https://example.com/page");
    expect(await consent.getRequest(2, request.id)).toBeNull();
    await expect(consent.approveOnce(2, request.id)).rejects.toThrow("غير موجود");

    fakeNow += 10 * 60 * 1000 + 1;
    const expired = await consent.getRequest(1, request.id);
    expect(expired?.status).toBe("expired");
    await expect(consent.approveOnce(1, request.id)).rejects.toThrow("لم يعد معلقًا");
  });
});

describe("D1 task store", () => {
  it("round-trips a task with steps, messages and pending consent", async () => {
    const { d1 } = setup();
    const tasks = createD1TaskStore(d1);
    const task = buildTask({}, { userId: 1, task: "مهمة تجريبية" });
    task.steps = [
      { index: 1, tool: "web_search", argsSummary: "{}", resultSummary: "نتيجة", latencyMs: 12, status: "ok" },
    ];
    task.messages.push({ role: "assistant", content: "مسودة" });
    task.status = "needs_consent";
    task.pendingConsent = {
      id: "consent-1",
      userId: 1,
      taskId: task.id,
      url: "https://example.com/page",
      host: "example.com",
      scope: null,
      status: "pending",
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      decidedAt: null,
    };
    task.pendingToolCall = { tool: "web_fetch", args: { url: "https://example.com/page" } };
    await tasks.create(task);

    const loaded = await tasks.get(1, task.id);
    expect(loaded).toMatchObject({
      id: task.id,
      userId: 1,
      task: "مهمة تجريبية",
      status: "needs_consent",
      deadlineAt: task.deadlineAt,
    });
    expect(loaded?.steps).toHaveLength(1);
    expect(loaded?.messages).toHaveLength(3);
    expect(loaded?.pendingConsent?.host).toBe("example.com");
    expect(loaded?.pendingToolCall?.tool).toBe("web_fetch");
    expect(await tasks.get(2, task.id)).toBeNull();
  });

  it("lists newest first with a limit and saves updates", async () => {
    const { d1 } = setup();
    const tasks = createD1TaskStore(d1);
    const first = buildTask({ now: () => 1000 }, { userId: 1, task: "أولى" });
    const second = buildTask({ now: () => 2000 }, { userId: 1, task: "ثانية" });
    const third = buildTask({ now: () => 3000 }, { userId: 1, task: "ثالثة" });
    await tasks.create(first);
    await tasks.create(second);
    await tasks.create(third);
    expect((await tasks.list(1)).map((task) => task.task)).toEqual(["ثالثة", "ثانية", "أولى"]);
    expect((await tasks.list(1, 2)).map((task) => task.task)).toEqual(["ثالثة", "ثانية"]);
    expect(await tasks.list(2)).toEqual([]);

    second.status = "done";
    second.result = "تمت";
    second.updatedAt = 4000;
    await tasks.save(second);
    expect((await tasks.get(1, second.id))?.status).toBe("done");
    expect((await tasks.get(1, second.id))?.result).toBe("تمت");
  });

  it("claims a running task and refuses once it is done", async () => {
    const { d1, db } = setup();
    const tasks = createD1TaskStore(d1);
    const task = buildTask({}, { userId: 1, task: "مهمة" });
    await tasks.create(task);
    expect(await tasks.claimForStep(1, task.id)).toBe(true);
    const token = (
      db.prepare(`SELECT claim_token FROM agent_tasks WHERE id=?`).get(task.id) as { claim_token: string }
    ).claim_token;
    expect(token.length).toBeGreaterThan(0);
    expect(await tasks.claimForStep(1, "missing")).toBe(false);

    task.status = "done";
    await tasks.save(task);
    expect(await tasks.claimForStep(1, task.id)).toBe(false);
  });
});

describe("D1 rate limit", () => {
  it("allows up to the limit per minute, then refuses until the window passes", async () => {
    const { d1 } = setup();
    const now = 1_700_000_000_000;
    for (let i = 0; i < 5; i += 1) {
      await assertWorkerRateLimit(d1, 1, "agent-task", 5, now + i);
    }
    await expect(assertWorkerRateLimit(d1, 1, "agent-task", 5, now + 10)).rejects.toThrow("الحد المؤقت");
    // Another user is unaffected, and the next window resets the count.
    await assertWorkerRateLimit(d1, 2, "agent-task", 5, now + 10);
    await assertWorkerRateLimit(d1, 1, "agent-task", 5, now + 61_000);
  });
});
