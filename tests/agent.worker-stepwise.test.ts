import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { Message } from "../server/_core/llm";
import { createMemoryConsentStore } from "../server/agent/consent";
import { createMemoryTaskStore, runAgentLoop, type Planner } from "../server/agent/runner";
import {
  agentTasksApproveConsent,
  agentTasksCancel,
  agentTasksDenyConsent,
  agentTasksGet,
  agentTasksListConsents,
  agentTasksRevokeConsent,
  agentTasksRun,
  type WorkerAgentEnv,
  type WorkerAgentOverrides,
} from "../cloudflare/agent/tasks";
import { createD1TaskStore } from "../cloudflare/agent/stores";
import { createTestD1 } from "./helpers/sqlite-d1";

const SCHEMA = readFileSync(resolve(process.cwd(), "cloudflare/schema.sql"), "utf8");

const SEARCH_CALL = JSON.stringify({ tool: "web_search", args: { query: "سؤال تجريبي" } });
const FETCH_CALL = JSON.stringify({ tool: "web_fetch", args: { url: "https://example.com/page" } });
const FINAL = JSON.stringify({ final: "هذه خلاصة المهمة." });

function setup() {
  const { db, d1 } = createTestD1();
  db.exec(SCHEMA);
  const env = { DB: d1 } as unknown as WorkerAgentEnv;
  return { env, d1 };
}

function stubFetch() {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("ar.wikipedia.org")) {
      return new Response(
        JSON.stringify({ query: { search: [{ title: "نتيجة بحث", snippet: "مقتطف تجريبي" }] } }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("<html><body><p>محتوى الصفحة العامة</p></body></html>", {
      headers: { "content-type": "text/html" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function scriptedPlanner(replies: string[], seen: Message[][] = []): Planner {
  let i = 0;
  return async (messages) => {
    seen.push(messages);
    const reply = replies[Math.min(i, replies.length - 1)];
    i += 1;
    return reply;
  };
}

function overrides(planner: Planner, extra: Partial<WorkerAgentOverrides> = {}): WorkerAgentOverrides {
  const { fetchImpl } = stubFetch();
  return {
    planner,
    fetchImpl,
    resolveHost: async () => ["93.184.216.34"],
    ...extra,
  };
}

async function readTask(d1: ReturnType<typeof createTestD1>["d1"], taskId: string) {
  return createD1TaskStore(d1).get(1, taskId);
}

describe("stepwise primitive (shared runner, memory stores)", () => {
  it("advances exactly one step per call", async () => {
    const deps = {
      planner: scriptedPlanner([SEARCH_CALL, SEARCH_CALL, FINAL]),
      consent: createMemoryConsentStore(),
      tasks: createMemoryTaskStore(),
      toolContext: { fetchImpl: stubFetch().fetchImpl, resolveHost: async () => ["93.184.216.34"] },
    };
    const task = await deps.tasks.create({
      id: "task-step-1",
      userId: 1,
      task: "مهمة تجريبية",
      mode: "natural",
      status: "running",
      steps: [],
      result: null,
      error: null,
      pendingConsent: null,
      pendingToolCall: null,
      messages: [
        { role: "system", content: "نظام تجريبي" },
        { role: "user", content: "مهمة تجريبية" },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      deadlineAt: Date.now() + 120_000,
    });
    const afterOne = await runAgentLoop(deps, 1, task.id, { maxIterations: 1 });
    expect(afterOne.status).toBe("running");
    expect(afterOne.steps).toHaveLength(1);
    const afterTwo = await runAgentLoop(deps, 1, task.id, { maxIterations: 1 });
    expect(afterTwo.steps).toHaveLength(2);
    const done = await runAgentLoop(deps, 1, task.id, { maxIterations: 1 });
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
  });
});

describe("Worker agent.tasks handlers (D1, stepwise)", () => {
  it("runs one step, then each get advances one step until done", async () => {
    const { env, d1 } = setup();
    const ov = overrides(scriptedPlanner([SEARCH_CALL, SEARCH_CALL, FINAL]));
    const started = await agentTasksRun(env, 1, { message: "مهمة تجريبية" }, ov);
    expect(started.status).toBe("running");
    expect((await readTask(d1, started.taskId))?.steps).toHaveLength(1);

    const mid = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(mid.status).toBe("running");
    expect(mid.steps).toHaveLength(2);
    expect(mid).not.toHaveProperty("messages");

    const done = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
    expect(done.steps).toHaveLength(2);
  });

  it("pauses on missing consent, resumes after a one-time approval", async () => {
    const { env, d1 } = setup();
    const { fetchImpl, calls } = stubFetch();
    const ov: WorkerAgentOverrides = {
      planner: scriptedPlanner([FETCH_CALL, FINAL]),
      fetchImpl,
      resolveHost: async () => ["93.184.216.34"],
    };
    const started = await agentTasksRun(env, 1, { message: "اجلب الصفحة" }, ov);
    expect(started.status).toBe("needs_consent");
    const paused = await readTask(d1, started.taskId);
    expect(paused?.pendingConsent?.host).toBe("example.com");
    expect(paused?.steps).toHaveLength(0);

    // Polling while paused advances nothing.
    const still = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(still.status).toBe("needs_consent");
    expect(still.steps).toHaveLength(0);
    expect(calls.filter((url) => url.includes("example.com/page"))).toHaveLength(0);

    const resumed = await agentTasksApproveConsent(
      env,
      1,
      { taskId: started.taskId, requestId: paused!.pendingConsent!.id, scope: "once" },
      ov,
    );
    expect(resumed.status).toBe("done");
    expect(calls.filter((url) => url.includes("example.com/page"))).toHaveLength(1);
    const done = await readTask(d1, started.taskId);
    expect(done?.steps).toHaveLength(1);
    expect(done?.steps[0]).toMatchObject({ tool: "web_fetch", status: "ok" });
  });

  it("continues gracefully after a denial, without fetching the page", async () => {
    const { env, d1 } = setup();
    const seen: Message[][] = [];
    const { fetchImpl, calls } = stubFetch();
    const ov: WorkerAgentOverrides = {
      planner: scriptedPlanner([FETCH_CALL, FINAL], seen),
      fetchImpl,
      resolveHost: async () => ["93.184.216.34"],
    };
    const started = await agentTasksRun(env, 1, { message: "اجلب الصفحة" }, ov);
    expect(started.status).toBe("needs_consent");
    const paused = await readTask(d1, started.taskId);
    const denied = await agentTasksDenyConsent(
      env,
      1,
      { taskId: started.taskId, requestId: paused!.pendingConsent!.id },
      ov,
    );
    expect(denied.status).toBe("done");
    expect(calls.filter((url) => url.includes("example.com/page"))).toHaveLength(0);
    const lastCall = seen[seen.length - 1] ?? [];
    expect(
      lastCall.find(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("رفض المستخدم"),
      ),
    ).toBeDefined();
  });

  it("fails when the step limit is reached without a final answer", async () => {
    const { env } = setup();
    const ov = overrides(scriptedPlanner([SEARCH_CALL]), { maxSteps: 2 });
    const started = await agentTasksRun(env, 1, { message: "مهمة بلا نهاية" }, ov);
    expect(started.status).toBe("running");
    const mid = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(mid.status).toBe("running");
    const failed = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("الحد الأقصى للخطوات");
    expect(failed.steps).toHaveLength(2);
  });

  it("cancels a running task and polling leaves it cancelled", async () => {
    const { env, d1 } = setup();
    const ov = overrides(scriptedPlanner([SEARCH_CALL, FINAL]));
    const started = await agentTasksRun(env, 1, { message: "مهمة للإلغاء" }, ov);
    const cancelled = await agentTasksCancel(env, 1, { taskId: started.taskId }, ov);
    expect(cancelled.status).toBe("cancelled");
    const polled = await agentTasksGet(env, 1, { taskId: started.taskId }, ov);
    expect(polled.status).toBe("cancelled");
    expect((await readTask(d1, started.taskId))?.steps).toHaveLength(1);
  });

  it("limits run to 5 per minute and validates inputs", async () => {
    const { env } = setup();
    const ov = overrides(scriptedPlanner([FINAL]));
    for (let i = 0; i < 5; i += 1) {
      const started = await agentTasksRun(env, 1, { message: `مهمة ${i}` }, ov);
      expect(started.status).toBe("done");
    }
    await expect(agentTasksRun(env, 1, { message: "مهمة سادسة" }, ov)).rejects.toThrow("الحد المؤقت");
    await expect(agentTasksRun(env, 1, { message: "   " }, ov)).rejects.toThrow("الرسالة مطلوبة");
    await expect(agentTasksGet(env, 1, { taskId: "missing" }, ov)).rejects.toThrow("المهمة غير موجودة");
  });

  it("lists consents, approves a domain, then revokes it", async () => {
    const { env, d1 } = setup();
    const ov = overrides(scriptedPlanner([FETCH_CALL, FINAL]));
    const started = await agentTasksRun(env, 1, { message: "اجلب الصفحة" }, ov);
    const paused = await readTask(d1, started.taskId);
    const listed = await agentTasksListConsents(env, 1);
    expect(listed.pending).toHaveLength(1);
    expect(listed.pending[0]?.id).toBe(paused!.pendingConsent!.id);

    const approved = await agentTasksApproveConsent(
      env,
      1,
      { taskId: started.taskId, requestId: paused!.pendingConsent!.id, scope: "domain" },
      ov,
    );
    expect(approved.status).toBe("done");
    expect((await agentTasksListConsents(env, 1)).approvedDomains).toEqual(["example.com"]);
    expect((await agentTasksRevokeConsent(env, 1, { host: "example.com" })).revoked).toBe("example.com");
    expect((await agentTasksListConsents(env, 1)).approvedDomains).toEqual([]);
  });
});
