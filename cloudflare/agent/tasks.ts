/**
 * agent.tasks.* handlers for the Cloudflare Worker.
 *
 * Same procedure surface as server/routers.ts (agent.tasks), same
 * validation, same rate-limit scopes — but stepwise: a Worker request
 * cannot hold the 120s synchronous loop, so each request advances at
 * most ONE step and persists the task in D1; the client polls
 * agent.tasks.get until done / failed / needs_consent.
 *
 * Differences from the server path (deliberate, documented):
 * - run executes one step immediately, then returns the real status.
 * - approveConsent / denyConsent resume one step synchronously and
 *   return the task's real status, instead of the server's optimistic
 *   "running" (the server resumes in the background).
 * - get claims the step optimistically (claimForStep) so two
 *   concurrent polls cannot plan/execute the same step twice.
 * - Rate limits are enforced in D1 (agent_rate_limits) instead of
 *   in-memory buckets, because Worker isolates do not share memory.
 */

import {
  buildTask,
  cancelTask,
  publicAgentTask,
  resumeTask,
  runAgentLoop,
  type AgentTaskMode,
  type RunnerDeps,
} from "../../server/agent/runner";
import type { HostResolver } from "../../server/agent/tools";
import { createWorkerPlanner, type WorkerPlannerEnv } from "./planner";
import { assertWorkerRateLimit } from "./ratelimit";
import {
  createD1ConsentStore,
  createD1TaskStore,
  ensureAgentTables,
  type AgentD1Database,
} from "./stores";

export type WorkerAgentEnv = WorkerPlannerEnv & {
  DB: AgentD1Database;
  FLSKO_RESEARCH_PROVIDER_URL?: string;
  FLSKO_RESEARCH_PROVIDER_KEY?: string;
};

/** Test overrides: stub planner / fetch / resolver / step budget. */
export type WorkerAgentOverrides = {
  planner?: RunnerDeps["planner"];
  fetchImpl?: typeof fetch;
  resolveHost?: HostResolver;
  maxSteps?: number;
};

export function createWorkerAgentDeps(env: WorkerAgentEnv, overrides?: WorkerAgentOverrides): RunnerDeps {
  return {
    planner: overrides?.planner ?? createWorkerPlanner(env),
    consent: createD1ConsentStore(env.DB),
    tasks: createD1TaskStore(env.DB),
    toolContext: {
      researchProviderUrl: env.FLSKO_RESEARCH_PROVIDER_URL,
      researchProviderKey: env.FLSKO_RESEARCH_PROVIDER_KEY,
      ...(overrides?.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
      ...(overrides?.resolveHost ? { resolveHost: overrides.resolveHost } : {}),
    },
    ...(overrides?.maxSteps !== undefined ? { maxSteps: overrides.maxSteps } : {}),
  };
}

function parseMode(value: unknown): AgentTaskMode {
  return value === "pro-max" ? "pro-max" : value === "pro" ? "pro" : "natural";
}

function requireTaskId(value: unknown): string {
  const taskId = typeof value === "string" ? value.trim() : "";
  if (!taskId || taskId.length > 128) throw new Error("معرّف المهمة مطلوب");
  return taskId;
}

async function loadMemoriesAndProfile(env: WorkerAgentEnv, userId: number) {
  await ensureAgentTables(env.DB);
  const memories = await env.DB.prepare(
    `SELECT content FROM memories WHERE user_id=? AND consent=1 ORDER BY created_at DESC LIMIT 20`,
  )
    .bind(userId)
    .all<{ content: string }>();
  const profile = await env.DB.prepare(
    `SELECT display_name as displayName, governorate FROM profiles WHERE user_id=?`,
  )
    .bind(userId)
    .first<{ displayName?: string | null; governorate?: string | null }>()
    .catch(() => null);
  return {
    memories: (memories.results || []).map((row) => row.content),
    profile: profile
      ? { displayName: profile.displayName ?? null, governorate: profile.governorate ?? null }
      : undefined,
  };
}

export async function agentTasksRun(
  env: WorkerAgentEnv,
  userId: number,
  input: { message?: unknown; mode?: unknown },
  overrides?: WorkerAgentOverrides,
) {
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message || message.length > 6000) throw new Error("الرسالة مطلوبة وبحد أقصى 6000 حرف");
  await assertWorkerRateLimit(env.DB, userId, "agent-task", 5);
  const deps = createWorkerAgentDeps(env, overrides);
  const { memories, profile } = await loadMemoriesAndProfile(env, userId);
  const task = buildTask(deps, {
    userId,
    task: message,
    mode: parseMode(input.mode),
    memories,
    profile,
  });
  await deps.tasks.create(task);
  // One step now; the client polls agent.tasks.get for the rest.
  const stepped = await runAgentLoop(deps, userId, task.id, { maxIterations: 1 });
  return { taskId: stepped.id, status: stepped.status };
}

export async function agentTasksGet(
  env: WorkerAgentEnv,
  userId: number,
  input: { taskId?: unknown },
  overrides?: WorkerAgentOverrides,
) {
  const taskId = requireTaskId(input.taskId);
  await assertWorkerRateLimit(env.DB, userId, "agent-task-get", 30);
  const deps = createWorkerAgentDeps(env, overrides);
  let task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  if (task.status === "running") {
    const claimed = await createD1TaskStore(env.DB).claimForStep(userId, taskId);
    if (claimed) {
      task = await runAgentLoop(deps, userId, taskId, { maxIterations: 1 });
    } else {
      // Another poll is already stepping this task; return fresh state.
      task = (await deps.tasks.get(userId, taskId)) ?? task;
    }
  }
  return publicAgentTask(task);
}

export async function agentTasksApproveConsent(
  env: WorkerAgentEnv,
  userId: number,
  input: { taskId?: unknown; requestId?: unknown; scope?: unknown },
  overrides?: WorkerAgentOverrides,
) {
  const taskId = requireTaskId(input.taskId);
  const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
  const scope = input.scope === "once" ? "once" : input.scope === "domain" ? "domain" : null;
  if (!requestId || requestId.length > 128 || !scope) {
    throw new Error("معرّف المهمة وطلب الموافقة والنطاق مطلوبة");
  }
  await assertWorkerRateLimit(env.DB, userId, "agent-task-consent", 10);
  const deps = createWorkerAgentDeps(env, overrides);
  const task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  if (scope === "once") await deps.consent.approveOnce(userId, requestId);
  else await deps.consent.approveDomain(userId, requestId);
  const resumed = await resumeTask(deps, userId, taskId, { maxIterations: 1 });
  return { taskId, status: resumed.status, message: "تمت الموافقة، تستأنف المهمة." };
}

export async function agentTasksDenyConsent(
  env: WorkerAgentEnv,
  userId: number,
  input: { taskId?: unknown; requestId?: unknown },
  overrides?: WorkerAgentOverrides,
) {
  const taskId = requireTaskId(input.taskId);
  const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
  if (!requestId || requestId.length > 128) throw new Error("معرّف المهمة وطلب الموافقة مطلوبان");
  await assertWorkerRateLimit(env.DB, userId, "agent-task-consent", 10);
  const deps = createWorkerAgentDeps(env, overrides);
  const task = await deps.tasks.get(userId, taskId);
  if (!task) throw new Error("المهمة غير موجودة");
  await deps.consent.deny(userId, requestId);
  const resumed = await resumeTask(deps, userId, taskId, { maxIterations: 1 });
  return { taskId, status: resumed.status, message: "تم الرفض، تكمل المهمة دون هذه الصفحة." };
}

export async function agentTasksCancel(
  env: WorkerAgentEnv,
  userId: number,
  input: { taskId?: unknown },
  overrides?: WorkerAgentOverrides,
) {
  const taskId = requireTaskId(input.taskId);
  await assertWorkerRateLimit(env.DB, userId, "agent-task-cancel", 10);
  const deps = createWorkerAgentDeps(env, overrides);
  const task = await cancelTask(deps, userId, taskId);
  return { taskId: task.id, status: task.status };
}

export async function agentTasksListConsents(env: WorkerAgentEnv, userId: number) {
  await assertWorkerRateLimit(env.DB, userId, "agent-task-consents", 10);
  return createD1ConsentStore(env.DB).listConsents(userId);
}

export async function agentTasksRevokeConsent(
  env: WorkerAgentEnv,
  userId: number,
  input: { host?: unknown },
) {
  const host = typeof input.host === "string" ? input.host.trim() : "";
  if (!host || host.length > 255) throw new Error("النطاق مطلوب");
  await assertWorkerRateLimit(env.DB, userId, "agent-task-consents", 10);
  await createD1ConsentStore(env.DB).revokeDomain(userId, host);
  return { revoked: host.toLowerCase() };
}
