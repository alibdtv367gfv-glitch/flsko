import { describe, expect, it } from "vitest";
import type { Message } from "../server/_core/llm";
import { createMemoryConsentStore } from "../server/agent/consent";
import {
  cancelTask,
  createMemoryTaskStore,
  resumeTask,
  runAgentLoop,
  startTask,
  type Planner,
  type RunnerDeps,
} from "../server/agent/runner";

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function fakeFetch(handler: FetchHandler): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

const fetchImpl = fakeFetch(async (url) => {
  if (url.includes("ar.wikipedia.org")) {
    return new Response(
      JSON.stringify({ query: { search: [{ title: "نتيجة بحث", snippet: "مقتطف تجريبي" }] } }),
      { headers: { "content-type": "application/json" } },
    );
  }
  return new Response("<html><body><p>محتوى الصفحة العامة</p></body></html>", {
    headers: { "content-type": "text/html" },
  });
});

function scriptedPlanner(replies: string[], seen: Message[][] = []): Planner {
  let i = 0;
  return async (messages) => {
    seen.push(messages);
    const reply = replies[Math.min(i, replies.length - 1)];
    i += 1;
    return reply;
  };
}

function makeDeps(planner: Planner, overrides: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    planner,
    consent: createMemoryConsentStore(),
    tasks: createMemoryTaskStore(),
    toolContext: {
      fetchImpl,
      resolveHost: async () => ["93.184.216.34"],
    },
    ...overrides,
  };
}

const SEARCH_CALL = JSON.stringify({ tool: "web_search", args: { query: "سؤال تجريبي" } });
const FETCH_CALL = JSON.stringify({ tool: "web_fetch", args: { url: "https://example.com/page" } });
const FINAL = JSON.stringify({ final: "هذه خلاصة المهمة." });

async function createRunningTask(deps: RunnerDeps) {
  return deps.tasks.create({
    id: "task-test-1",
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
}

describe("agent runner", () => {
  it("runs a search step then finishes with the model's final answer", async () => {
    const deps = makeDeps(scriptedPlanner([SEARCH_CALL, FINAL]));
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
    expect(done.steps).toHaveLength(1);
    expect(done.steps[0]).toMatchObject({ tool: "web_search", status: "ok" });
  });

  it("pauses on missing consent, then resumes after a one-time approval", async () => {
    const deps = makeDeps(scriptedPlanner([FETCH_CALL, FINAL]));
    const task = await createRunningTask(deps);
    const paused = await runAgentLoop(deps, 1, task.id);
    expect(paused.status).toBe("needs_consent");
    expect(paused.pendingConsent).not.toBeNull();
    expect(paused.pendingConsent?.host).toBe("example.com");
    expect(paused.pendingToolCall?.tool).toBe("web_fetch");

    await deps.consent.approveOnce(1, paused.pendingConsent!.id);
    const done = await resumeTask(deps, 1, task.id);
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
    expect(done.steps).toHaveLength(1);
    expect(done.steps[0]).toMatchObject({ tool: "web_fetch", status: "ok" });
  });

  it("continues gracefully after a denial, without fetching the page", async () => {
    const seen: Message[][] = [];
    const deps = makeDeps(scriptedPlanner([FETCH_CALL, FINAL], seen));
    const task = await createRunningTask(deps);
    const paused = await runAgentLoop(deps, 1, task.id);
    expect(paused.status).toBe("needs_consent");

    await deps.consent.deny(1, paused.pendingConsent!.id);
    const done = await resumeTask(deps, 1, task.id);
    expect(done.status).toBe("done");
    // The model was told the user refused, and still produced a final answer.
    const lastCall = seen[seen.length - 1] ?? [];
    const denialNote = lastCall.find(
      (message) => message.role === "user" && typeof message.content === "string" && message.content.includes("رفض المستخدم"),
    );
    expect(denialNote).toBeDefined();
    expect(done.steps).toHaveLength(0);
  });

  it("fails when the step limit is reached without a final answer", async () => {
    const deps = makeDeps(scriptedPlanner([SEARCH_CALL]), { maxSteps: 3 });
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("الحد الأقصى للخطوات");
    expect(done.steps).toHaveLength(3);
  });

  it("repairs an invalid model reply once, then finishes", async () => {
    const deps = makeDeps(scriptedPlanner(["هذا ليس JSON", FINAL]));
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
  });

  it("fails gracefully when the model reply stays invalid after repair", async () => {
    const deps = makeDeps(scriptedPlanner(["garbage one", "garbage two"]));
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("تعذر فهم رد النموذج");
  });

  it("treats an unknown tool as an invalid reply and repairs it", async () => {
    const deps = makeDeps(scriptedPlanner([JSON.stringify({ tool: "nope", args: {} }), FINAL]));
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("done");
    expect(done.result).toBe("هذه خلاصة المهمة.");
  });

  it("fails when a planning step exceeds its timeout", async () => {
    const slowPlanner: Planner = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return FINAL;
    };
    const deps = makeDeps(slowPlanner, { stepTimeoutMs: 50 });
    const task = await createRunningTask(deps);
    const done = await runAgentLoop(deps, 1, task.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("مهلة التخطيط");
  });

  it("cancel stops a paused task and resume leaves it cancelled", async () => {
    const deps = makeDeps(scriptedPlanner([FETCH_CALL, FINAL]));
    const task = await createRunningTask(deps);
    const paused = await runAgentLoop(deps, 1, task.id);
    expect(paused.status).toBe("needs_consent");
    const cancelled = await cancelTask(deps, 1, task.id);
    expect(cancelled.status).toBe("cancelled");
    const resumed = await resumeTask(deps, 1, task.id);
    expect(resumed.status).toBe("cancelled");
  });

  it("startTask returns immediately and the loop finishes in the background", async () => {
    const deps = makeDeps(scriptedPlanner([SEARCH_CALL, FINAL]));
    const started = await startTask(deps, { userId: 1, task: "مهمة خلفية" });
    expect(started.status).toBe("running");
    const deadline = Date.now() + 2000;
    let current = await deps.tasks.get(1, started.id);
    while (current && current.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      current = await deps.tasks.get(1, started.id);
    }
    expect(current?.status).toBe("done");
    expect(current?.result).toBe("هذه خلاصة المهمة.");
  });
});
