/**
 * Agent task runner — turns Flsko from a one-shot answerer into an agent
 * that executes real multi-step tasks.
 *
 * Loop: plan with the managed LLM (JSON tool-call protocol) → execute one
 * tool → feed the result back → repeat until the model returns a final
 * answer, the step limit is hit, or a step needs browsing consent.
 *
 * Consent pause: when web_fetch needs approval, the task pauses with
 * status "needs_consent" and a pending consent request. Approving
 * (once or domain) resumes the loop; denying lets the agent finish
 * gracefully without the page.
 *
 * Tasks are persisted behind the TaskStore interface (in-memory here,
 * D1-backed later — same pattern as the consent store).
 *
 * Worker-portable: only fetch + zod + standard JS. No node: imports.
 */

import { z } from "zod";
import type { Message } from "../_core/llm";
import { withCircuitBreaker } from "../circuit-breaker";
import {
  ConsentRequiredError,
  TOOL_DEFINITIONS,
  executeTool,
  type ToolContext,
} from "./tools";
import type { ConsentRequest, ConsentStore } from "./consent";

export type AgentTaskStatus = "running" | "needs_consent" | "done" | "failed" | "cancelled";

export type AgentStep = {
  index: number;
  tool: string;
  argsSummary: string;
  resultSummary: string;
  latencyMs: number;
  status: "ok" | "error";
  error?: string;
};

export type AgentTaskMode = "natural" | "pro" | "pro-max";

export type AgentTask = {
  id: string;
  userId: number;
  task: string;
  mode: AgentTaskMode;
  status: AgentTaskStatus;
  steps: AgentStep[];
  result: string | null;
  error: string | null;
  pendingConsent: ConsentRequest | null;
  pendingToolCall: { tool: string; args: Record<string, unknown> } | null;
  /** Full LLM conversation, kept so a paused task resumes with context. */
  messages: Message[];
  createdAt: number;
  updatedAt: number;
  /**
   * Wall-clock deadline for the whole task (createdAt + overall timeout,
   * refreshed on resume). Persisted so stepwise execution (Worker) enforces
   * the same budget across requests instead of resetting it per poll.
   */
  deadlineAt: number;
};

export interface TaskStore {
  create(task: AgentTask): Promise<AgentTask>;
  get(userId: number, taskId: string): Promise<AgentTask | null>;
  save(task: AgentTask): Promise<void>;
  list(userId: number, limit?: number): Promise<AgentTask[]>;
}

function newTaskId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createMemoryTaskStore(options?: { now?: () => number }): TaskStore {
  const tasks = new Map<string, AgentTask>();
  return {
    async create(task) {
      tasks.set(task.id, task);
      return task;
    },
    async get(userId, taskId) {
      const task = tasks.get(taskId);
      if (!task || task.userId !== userId) return null;
      return task;
    },
    async save(task) {
      tasks.set(task.id, task);
    },
    async list(userId, limit = 20) {
      return [...tasks.values()]
        .filter((task) => task.userId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },
  };
}

/** Shared in-memory store for the server package (single process). */
export const taskStore = createMemoryTaskStore();

export const MAX_STEPS = 8;
export const STEP_TIMEOUT_MS = 25_000;
export const OVERALL_TIMEOUT_MS = 120_000;

export type Planner = (messages: Message[]) => Promise<string>;

export type RunnerDeps = {
  planner?: Planner;
  consent: ConsentStore;
  tasks: TaskStore;
  /** Tool config without per-task fields (userId/taskId are filled in per run). */
  toolContext: Omit<ToolContext, "userId" | "taskId" | "consent">;
  maxSteps?: number;
  stepTimeoutMs?: number;
  overallTimeoutMs?: number;
  now?: () => number;
};

/** Task view returned to clients — internal LLM messages stay server-side. */
export function publicAgentTask(task: AgentTask): Omit<AgentTask, "messages" | "pendingToolCall"> {
  const { messages: _messages, pendingToolCall: _pendingToolCall, ...rest } = task;
  return rest;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function modeLine(mode: AgentTaskMode): string {
  if (mode === "pro") return "وضع العمل: برو — تحقق من المعطيات وقدم خلاصة منظمة.";
  if (mode === "pro-max") return "وضع العمل: برو ماكس — حلل من عدة زوايا وراجع التناقضات قبل الخلاصة.";
  return "وضع العمل: طبيعي وسريع — أجب بوضوح دون استعراض خطواتك الداخلية.";
}

function buildSystemPrompt(mode: AgentTaskMode, memories: string[], profile?: { displayName?: string | null; governorate?: string | null }): string {
  const toolList = TOOL_DEFINITIONS.map(
    (tool) => `- ${tool.name} ${tool.needsConsent ? "(يحتاج موافقة المستخدم على التصفح)" : "(بدون موافقة)"}: ${tool.description}`,
  ).join("\n");
  const memoryLine = memories.length
    ? `\nمعلومات وافق المستخدم على تذكرها:\n- ${memories.slice(0, 5).join("\n- ")}`
    : "";
  const profileLine = profile
    ? `\nالمستخدم: ${profile.displayName || "غير محدد"} — المحافظة/اللهجة الأقرب: ${profile.governorate || "غير محددة"}`
    : "";
  return `أنت فلسقوا، الوكيل السوري الذكي. أنشأك علي يوسف. تنفذ مهام حقيقية متعددة الخطوات بالعربية، وترد دائمًا بالعربية وبلهجة قريبة من المستخدم.
${modeLine(mode)}${memoryLine}${profileLine}

الأدوات المتاحة:
${toolList}

بروتوكول الرد — ردك كاملًا يجب أن يكون JSON فقط، بدون أي نص خارجه، وبأحد الشكلين:
1) لتنفيذ خطوة: {"tool": "web_search", "args": {"query": "..."}} أو {"tool": "web_fetch", "args": {"url": "..."}}
2) لإنهاء المهمة بخلاصة: {"final": "النتيجة النهائية هنا"}

قواعد:
- استخدم الأدوات فقط عند الحاجة الحقيقية، وخطوة واحدة في كل رد.
- التصفح (web_fetch) لا يتم إلا بعد موافقة المستخدم؛ إن طُلب منك التصفح فاطلبه عبر الأداة وسيتوقف التنفيذ بانتظار الموافقة.
- لا تخترع روابط أو نتائج؛ إن فشلت أداة فتابع بدونها أو أنهِ بخلاصة صريحة.
- لا تكشف أسماء النماذج أو تفاصيل التنفيذ الداخلية.`;
}

const toolCallSchema = z.object({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
});

type ParsedReply =
  | { kind: "tool"; tool: string; args: Record<string, unknown> }
  | { kind: "final"; text: string }
  | { kind: "error"; message: string };

function parseModelReply(raw: string): ParsedReply {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = (fenced?.[1] ?? raw).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "error", message: "الرد ليس JSON صالحًا" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "error", message: "الرد ليس كائن JSON" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.final === "string" && record.final.trim()) {
    return { kind: "final", text: record.final.trim() };
  }
  const toolParsed = toolCallSchema.safeParse(parsed);
  if (!toolParsed.success) {
    return { kind: "error", message: "الرد لا يحتوي على final أو استدعاء أداة صالح" };
  }
  const def = TOOL_DEFINITIONS.find((tool) => tool.name === toolParsed.data.tool);
  if (!def) {
    return { kind: "error", message: `أداة غير معروفة: ${toolParsed.data.tool}` };
  }
  const argsParsed = def.argsSchema.safeParse(toolParsed.data.args);
  if (!argsParsed.success) {
    return { kind: "error", message: `وسائط الأداة ${def.name} غير صالحة: ${argsParsed.error.issues[0]?.message ?? "تحقق من القيم"}` };
  }
  return { kind: "tool", tool: def.name, args: argsParsed.data as Record<string, unknown> };
}

function summarizeArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function summarizeResult(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

function failTask(task: AgentTask, error: string, now: number): AgentTask {
  task.status = "failed";
  task.error = error;
  task.updatedAt = now;
  return task;
}

/** Runs one tool step: executes, logs, and appends the result to the conversation. */
async function executeStep(
  deps: RunnerDeps,
  task: AgentTask,
  tool: string,
  args: Record<string, unknown>,
  now: () => number,
): Promise<"continue" | "paused"> {
  const stepStart = now();
  const index = task.steps.length + 1;
  const toolCtx: ToolContext = {
    userId: task.userId,
    taskId: task.id,
    consent: deps.consent,
    ...deps.toolContext,
  };
  try {
    const result = await withTimeout(
      executeTool(tool, args, toolCtx),
      deps.stepTimeoutMs ?? STEP_TIMEOUT_MS,
      "انتهت مهلة تنفيذ الأداة (25 ثانية)",
    );
    task.steps.push({
      index,
      tool,
      argsSummary: summarizeArgs(args),
      resultSummary: summarizeResult(result.text),
      latencyMs: now() - stepStart,
      status: "ok",
    });
    task.messages.push({
      role: "user",
      content: `نتيجة الأداة ${tool}:\n${result.text.slice(0, 4000)}`,
    });
    return "continue";
  } catch (error) {
    if (error instanceof ConsentRequiredError) {
      const request = await deps.consent.requestConsent(task.userId, task.id, error.url);
      task.status = "needs_consent";
      task.pendingConsent = request;
      task.pendingToolCall = { tool, args };
      task.updatedAt = now();
      await deps.tasks.save(task);
      return "paused";
    }
    const message = error instanceof Error ? error.message : "خطأ غير معروف";
    task.steps.push({
      index,
      tool,
      argsSummary: summarizeArgs(args),
      resultSummary: "",
      latencyMs: now() - stepStart,
      status: "error",
      error: message,
    });
    task.messages.push({
      role: "user",
      content: `فشلت الأداة ${tool}: ${message}. تابع بدونها أو أنهِ المهمة بخلاصة صريحة.`,
    });
    return "continue";
  }
}

/**
 * The loop body: plans steps until done, failed, cancelled, or paused.
 * `maxIterations` caps how many steps one call performs — the Worker
 * passes 1 (one step per request, state persisted in D1 between polls);
 * the server leaves it uncapped and runs the whole loop.
 */
async function continueLoop(deps: RunnerDeps, task: AgentTask, opts?: { maxIterations?: number }): Promise<AgentTask> {
  const now = deps.now ?? Date.now;
  const maxSteps = deps.maxSteps ?? MAX_STEPS;
  const overallTimeoutMs = deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS;
  const stepTimeoutMs = deps.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  const planner = deps.planner;
  if (!planner) {
    await deps.tasks.save(failTask(task, "لم يُهيأ مخطط للنموذج لهذه المهمة", now()));
    return task;
  }
  // Persisted deadline (set at creation, refreshed on resume). Falls back
  // to createdAt + budget for tasks built before deadlineAt existed.
  const deadlineAt = task.deadlineAt ?? task.createdAt + overallTimeoutMs;
  const maxIterations = opts?.maxIterations ?? Number.POSITIVE_INFINITY;
  let iterations = 0;

  while (task.status === "running" && iterations < maxIterations) {
    iterations += 1;
    if (now() > deadlineAt) {
      await deps.tasks.save(failTask(task, "تجاوزت المهمة الحد الزمني الإجمالي (120 ثانية).", now()));
      return task;
    }
    if (task.steps.length >= maxSteps) {
      await deps.tasks.save(failTask(task, `بلغت المهمة الحد الأقصى للخطوات (${maxSteps}) دون إكمالها.`, now()));
      return task;
    }
    // Cancellation is honored between steps.
    const fresh = await deps.tasks.get(task.userId, task.id);
    if (fresh && fresh.status !== "running") {
      Object.assign(task, fresh);
      return task;
    }

    let raw: string;
    try {
      raw = await withTimeout(planner(task.messages), stepTimeoutMs, "انتهت مهلة التخطيط (25 ثانية)");
    } catch (error) {
      await deps.tasks.save(failTask(task, error instanceof Error ? error.message : "تعذر التخطيط للخطوة التالية", now()));
      return task;
    }

    let parsed = parseModelReply(raw);
    if (parsed.kind === "error") {
      // One repair attempt, then fail gracefully.
      task.messages.push({
        role: "user",
        content: `ردك الأخير غير صالح: ${parsed.message}. أعد الرد بصيغة JSON صحيحة فقط، إما {"tool": ...} أو {"final": "..."}.`,
      });
      try {
        const repaired = await withTimeout(planner(task.messages), stepTimeoutMs, "انتهت مهلة التخطيط (25 ثانية)");
        parsed = parseModelReply(repaired);
      } catch (error) {
        await deps.tasks.save(failTask(task, error instanceof Error ? error.message : "تعذر التخطيط للخطوة التالية", now()));
        return task;
      }
      if (parsed.kind === "error") {
        await deps.tasks.save(failTask(task, `تعذر فهم رد النموذج بعد محاولة إصلاح: ${parsed.message}`, now()));
        return task;
      }
    }

    if (parsed.kind === "final") {
      task.status = "done";
      task.result = parsed.text;
      task.updatedAt = now();
      await deps.tasks.save(task);
      return task;
    }

    const outcome = await executeStep(deps, task, parsed.tool, parsed.args, now);
    if (outcome === "paused") return task;
    task.updatedAt = now();
    await deps.tasks.save(task);
  }
  return task;
}

export type StartTaskInput = {
  userId: number;
  task: string;
  mode?: AgentTaskMode;
  memories?: string[];
  profile?: { displayName?: string | null; governorate?: string | null };
};

/** Builds a fresh task record (shared by the server background start and the Worker stepwise start). */
export function buildTask(
  deps: Pick<RunnerDeps, "now" | "overallTimeoutMs">,
  input: StartTaskInput,
): AgentTask {
  const now = deps.now ?? Date.now;
  const createdAt = now();
  return {
    id: newTaskId(),
    userId: input.userId,
    task: input.task,
    mode: input.mode ?? "natural",
    status: "running",
    steps: [],
    result: null,
    error: null,
    pendingConsent: null,
    pendingToolCall: null,
    messages: [
      { role: "system", content: buildSystemPrompt(input.mode ?? "natural", input.memories ?? [], input.profile) },
      { role: "user", content: input.task },
    ],
    createdAt,
    updatedAt: createdAt,
    deadlineAt: createdAt + (deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS),
  };
}

/**
 * Creates a task and starts the loop in the background. Returns immediately
 * with the created task (status "running"); poll with getTask / the
 * agent.tasks.get procedure for progress.
 */
export async function startTask(deps: RunnerDeps, input: StartTaskInput): Promise<AgentTask> {
  const task = buildTask(deps, input);
  await deps.tasks.create(task);
  void continueLoop(deps, task).catch(async (error: unknown) => {
    const current = await deps.tasks.get(task.userId, task.id);
    if (current && (current.status === "running" || current.status === "needs_consent")) {
      current.status = "failed";
      current.error = error instanceof Error ? error.message : "خطأ غير متوقع أثناء تنفيذ المهمة";
      current.updatedAt = (deps.now ?? Date.now)();
      await deps.tasks.save(current);
    }
  });
  return task;
}

/**
 * Awaitable loop entry point (used by tests and resume). With
 * `opts.maxIterations` set, advances at most that many steps — the
 * Worker passes 1 per request.
 */
export async function runAgentLoop(deps: RunnerDeps, userId: number, taskId: string, opts?: { maxIterations?: number }): Promise<AgentTask> {
  const task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  if (task.status !== "running") return task;
  return continueLoop(deps, task, opts);
}

/**
 * Resumes a paused task after the user approved or denied consent.
 * Approval re-runs the pending tool call, then the loop continues.
 * Denial tells the model the page is unavailable, then the loop continues.
 */
export async function resumeTask(deps: RunnerDeps, userId: number, taskId: string, opts?: { maxIterations?: number }): Promise<AgentTask> {
  const now = deps.now ?? Date.now;
  const task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  if (task.status !== "needs_consent") return task;
  if (!task.pendingConsent || !task.pendingToolCall) {
    task.status = "failed";
    task.error = "تعذر استئناف المهمة: لا يوجد طلب موافقة معلق";
    task.updatedAt = now();
    await deps.tasks.save(task);
    return task;
  }
  const request = await deps.consent.getRequest(userId, task.pendingConsent.id);
  if (!request) {
    task.status = "failed";
    task.error = "تعذر استئناف المهمة: طلب الموافقة غير موجود";
    task.updatedAt = now();
    await deps.tasks.save(task);
    return task;
  }
  if (request.status === "pending" || request.status === "expired") {
    // Still waiting — nothing to resume yet.
    return task;
  }
  const pendingCall = task.pendingToolCall;
  task.pendingConsent = null;
  task.pendingToolCall = null;
  task.status = "running";
  task.updatedAt = now();
  // Fresh overall budget from the resume, like the synchronous loop had.
  task.deadlineAt = now() + (deps.overallTimeoutMs ?? OVERALL_TIMEOUT_MS);
  await deps.tasks.save(task);
  if (request.status === "denied") {
    task.messages.push({
      role: "user",
      content: `رفض المستخدم تصفح ${request.url}. لا تحاول جلبه مجددًا؛ تابع بدون هذه الصفحة أو أنهِ المهمة بخلاصة صريحة.`,
    });
    await deps.tasks.save(task);
    return continueLoop(deps, task, opts);
  }
  // Approved (once or domain): run the pending tool call, then continue.
  const outcome = await executeStep(deps, task, pendingCall.tool, pendingCall.args, now);
  if (outcome === "paused") return task;
  task.updatedAt = now();
  await deps.tasks.save(task);
  if (task.status !== "running") return task;
  return continueLoop(deps, task, opts);
}

export async function cancelTask(deps: RunnerDeps, userId: number, taskId: string): Promise<AgentTask> {
  const now = deps.now ?? Date.now;
  const task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  if (task.status === "running" || task.status === "needs_consent") {
    task.status = "cancelled";
    task.pendingConsent = null;
    task.updatedAt = now();
    await deps.tasks.save(task);
  }
  return task;
}

export async function getTask(deps: RunnerDeps, userId: number, taskId: string): Promise<AgentTask | null> {
  return deps.tasks.get(userId, taskId);
}
