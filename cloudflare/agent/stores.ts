/**
 * D1-backed ConsentStore + TaskStore for the Cloudflare Worker.
 *
 * Same interfaces as the in-memory stores in server/agent/ — the agent
 * loop runs unchanged; only persistence moves from process memory to D1.
 * Tables are created lazily (ensureAgentTables, same convention as
 * ensureRouterTables/ensureBrainTables in worker.ts) and also live in
 * cloudflare/schema.sql for migrations — keep the two in sync.
 *
 * Worker-portable: only fetch-free D1 calls + standard JS. No node:
 * imports. The `now` override exists so tests can simulate expiry.
 */

import type { ConsentRequest, ConsentStore } from "../../server/agent/consent";
import { CONSENT_TTL_MS, extractHost } from "../../server/agent/consent";
import type {
  AgentStep,
  AgentTask,
  AgentTaskMode,
  AgentTaskStatus,
  TaskStore,
} from "../../server/agent/runner";
import type { Message } from "../../server/_core/llm";

/** Minimal structural type for the D1 binding (matches worker.ts). */
export type AgentD1Database = {
  prepare: (query: string) => AgentD1Statement;
};

export type AgentD1Statement = {
  bind: (...values: unknown[]) => {
    first: <T = Record<string, unknown>>() => Promise<T | null>;
    all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
    run: () => Promise<unknown>;
  };
};

/** DDL for the agent tables — mirrored in cloudflare/schema.sql. */
export const AGENT_TABLES_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    task TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'natural',
    status TEXT NOT NULL,
    steps TEXT NOT NULL DEFAULT '[]',
    result TEXT,
    error TEXT,
    pending_consent TEXT,
    pending_tool_call TEXT,
    messages TEXT NOT NULL DEFAULT '[]',
    deadline_at INTEGER NOT NULL,
    claim_token TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS agent_tasks_user_idx ON agent_tasks(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS agent_consents (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    task_id TEXT NOT NULL,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    scope TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS agent_consents_user_idx ON agent_consents(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS agent_consents_task_idx ON agent_consents(task_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS agent_domain_grants (
    user_id INTEGER NOT NULL,
    host TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, host)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_rate_limits (
    user_id INTEGER NOT NULL,
    scope TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    reset_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, scope)
  )`,
];

const tablesReady = new WeakMap<object, Promise<void>>();

/** Lazily creates the agent tables once per D1 binding (Worker isolate). */
export async function ensureAgentTables(db: AgentD1Database): Promise<void> {
  let ready = tablesReady.get(db as object);
  if (!ready) {
    ready = (async () => {
      for (const sql of AGENT_TABLES_DDL) {
        await db.prepare(sql).bind().run();
      }
    })();
    tablesReady.set(db as object, ready);
  }
  await ready;
}

function newId(prefix: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function runChanges(result: unknown): number {
  const meta = (result as { meta?: { changes?: number } } | null)?.meta;
  return typeof meta?.changes === "number" ? meta.changes : 0;
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

type TaskRow = {
  id: string;
  user_id: number;
  task: string;
  mode: string;
  status: string;
  steps: string;
  result: string | null;
  error: string | null;
  pending_consent: string | null;
  pending_tool_call: string | null;
  messages: string;
  deadline_at: number;
  created_at: number;
  updated_at: number;
};

function rowToTask(row: TaskRow): AgentTask {
  return {
    id: row.id,
    userId: row.user_id,
    task: row.task,
    mode: row.mode as AgentTaskMode,
    status: row.status as AgentTaskStatus,
    steps: JSON.parse(row.steps || "[]") as AgentStep[],
    result: row.result,
    error: row.error,
    pendingConsent: row.pending_consent ? (JSON.parse(row.pending_consent) as ConsentRequest) : null,
    pendingToolCall: row.pending_tool_call
      ? (JSON.parse(row.pending_tool_call) as { tool: string; args: Record<string, unknown> })
      : null,
    messages: JSON.parse(row.messages || "[]") as Message[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadlineAt: row.deadline_at,
  };
}

export type D1TaskStore = TaskStore & {
  /**
   * Optimistic claim for one stepwise advance: only the caller whose
   * claim token still matches may step the task. Prevents two
   * concurrent polls from planning/executing the same step twice.
   */
  claimForStep(userId: number, taskId: string): Promise<boolean>;
};

export function createD1TaskStore(db: AgentD1Database): D1TaskStore {
  return {
    async create(task) {
      await ensureAgentTables(db);
      await db
        .prepare(
          `INSERT INTO agent_tasks(id,user_id,task,mode,status,steps,result,error,pending_consent,pending_tool_call,messages,deadline_at,claim_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          task.id,
          task.userId,
          task.task,
          task.mode,
          task.status,
          JSON.stringify(task.steps),
          task.result,
          task.error,
          task.pendingConsent ? JSON.stringify(task.pendingConsent) : null,
          task.pendingToolCall ? JSON.stringify(task.pendingToolCall) : null,
          JSON.stringify(task.messages),
          task.deadlineAt,
          "",
          task.createdAt,
          task.updatedAt,
        )
        .run();
      return task;
    },

    async get(userId, taskId) {
      await ensureAgentTables(db);
      const row = await db
        .prepare(`SELECT * FROM agent_tasks WHERE id=? AND user_id=?`)
        .bind(taskId, userId)
        .first<TaskRow>();
      return row ? rowToTask(row) : null;
    },

    async save(task) {
      await ensureAgentTables(db);
      await db
        .prepare(
          `UPDATE agent_tasks SET status=?,steps=?,result=?,error=?,pending_consent=?,pending_tool_call=?,messages=?,deadline_at=?,updated_at=? WHERE id=? AND user_id=?`,
        )
        .bind(
          task.status,
          JSON.stringify(task.steps),
          task.result,
          task.error,
          task.pendingConsent ? JSON.stringify(task.pendingConsent) : null,
          task.pendingToolCall ? JSON.stringify(task.pendingToolCall) : null,
          JSON.stringify(task.messages),
          task.deadlineAt,
          task.updatedAt,
          task.id,
          task.userId,
        )
        .run();
    },

    async list(userId, limit = 20) {
      await ensureAgentTables(db);
      const rows = await db
        .prepare(`SELECT * FROM agent_tasks WHERE user_id=? ORDER BY created_at DESC LIMIT ?`)
        .bind(userId, limit)
        .all<TaskRow>();
      return (rows.results || []).map(rowToTask);
    },

    async claimForStep(userId, taskId) {
      await ensureAgentTables(db);
      const row = await db
        .prepare(`SELECT claim_token FROM agent_tasks WHERE id=? AND user_id=? AND status='running'`)
        .bind(taskId, userId)
        .first<{ claim_token: string }>();
      if (!row) return false;
      const token = newId("claim");
      const result = await db
        .prepare(
          `UPDATE agent_tasks SET claim_token=? WHERE id=? AND user_id=? AND status='running' AND claim_token=?`,
        )
        .bind(token, taskId, userId, row.claim_token)
        .run();
      return runChanges(result) > 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Consents
// ---------------------------------------------------------------------------

type ConsentRow = {
  id: string;
  user_id: number;
  task_id: string;
  url: string;
  host: string;
  scope: string | null;
  status: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
};

function rowToRequest(row: ConsentRow): ConsentRequest {
  return {
    id: row.id,
    userId: row.user_id,
    taskId: row.task_id,
    url: row.url,
    host: row.host,
    scope: row.scope as ConsentRequest["scope"],
    status: row.status as ConsentRequest["status"],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

export function createD1ConsentStore(
  db: AgentD1Database,
  options?: { now?: () => number },
): ConsentStore {
  const now = options?.now ?? Date.now;

  async function refresh(row: ConsentRow): Promise<ConsentRow> {
    if (row.status === "pending" && now() > row.expires_at) {
      await db.prepare(`UPDATE agent_consents SET status='expired' WHERE id=?`).bind(row.id).run();
      return { ...row, status: "expired" };
    }
    return row;
  }

  async function owned(userId: number, requestId: string): Promise<ConsentRow> {
    const row = await db
      .prepare(`SELECT * FROM agent_consents WHERE id=? AND user_id=?`)
      .bind(requestId, userId)
      .first<ConsentRow>();
    if (!row) throw new Error("طلب الموافقة غير موجود");
    return refresh(row);
  }

  return {
    async requestConsent(userId, taskId, url) {
      await ensureAgentTables(db);
      const host = extractHost(url);
      const existing = await db
        .prepare(
          `SELECT * FROM agent_consents WHERE user_id=? AND task_id=? AND host=? AND status='pending' ORDER BY created_at ASC`,
        )
        .bind(userId, taskId, host)
        .all<ConsentRow>();
      for (const row of existing.results || []) {
        const refreshed = await refresh(row);
        if (refreshed.status === "pending") return rowToRequest(refreshed);
      }
      const createdAt = now();
      const request: ConsentRequest = {
        id: newId("consent"),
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
      await db
        .prepare(
          `INSERT INTO agent_consents(id,user_id,task_id,url,host,scope,status,created_at,expires_at,decided_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          request.id,
          userId,
          taskId,
          url,
          host,
          null,
          "pending",
          createdAt,
          request.expiresAt,
          null,
        )
        .run();
      return request;
    },

    async getRequest(userId, requestId) {
      await ensureAgentTables(db);
      const row = await db
        .prepare(`SELECT * FROM agent_consents WHERE id=? AND user_id=?`)
        .bind(requestId, userId)
        .first<ConsentRow>();
      if (!row) return null;
      return rowToRequest(await refresh(row));
    },

    async getPending(userId, taskId) {
      await ensureAgentTables(db);
      const rows = await db
        .prepare(
          taskId !== undefined
            ? `SELECT * FROM agent_consents WHERE user_id=? AND task_id=? AND status='pending' ORDER BY created_at ASC`
            : `SELECT * FROM agent_consents WHERE user_id=? AND status='pending' ORDER BY created_at ASC`,
        )
        .bind(userId, ...(taskId !== undefined ? [taskId] : []))
        .all<ConsentRow>();
      const out: ConsentRequest[] = [];
      for (const row of rows.results || []) {
        const refreshed = await refresh(row);
        if (refreshed.status === "pending") out.push(rowToRequest(refreshed));
      }
      return out;
    },

    async approveOnce(userId, requestId) {
      await ensureAgentTables(db);
      const request = await owned(userId, requestId);
      if (request.status !== "pending") throw new Error("طلب الموافقة لم يعد معلقًا");
      await db
        .prepare(`UPDATE agent_consents SET status='approved', scope='once', decided_at=? WHERE id=?`)
        .bind(now(), requestId)
        .run();
      return { ...rowToRequest(request), status: "approved", scope: "once", decidedAt: now() };
    },

    async approveDomain(userId, requestId) {
      await ensureAgentTables(db);
      const request = await owned(userId, requestId);
      if (request.status !== "pending") throw new Error("طلب الموافقة لم يعد معلقًا");
      await db
        .prepare(`UPDATE agent_consents SET status='approved', scope='domain', decided_at=? WHERE id=?`)
        .bind(now(), requestId)
        .run();
      await db
        .prepare(`INSERT OR IGNORE INTO agent_domain_grants(user_id,host,created_at) VALUES(?,?,?)`)
        .bind(userId, request.host, now())
        .run();
      return { ...rowToRequest(request), status: "approved", scope: "domain", decidedAt: now() };
    },

    async deny(userId, requestId) {
      await ensureAgentTables(db);
      const request = await owned(userId, requestId);
      if (request.status !== "pending") throw new Error("طلب الموافقة لم يعد معلقًا");
      await db
        .prepare(`UPDATE agent_consents SET status='denied', decided_at=? WHERE id=?`)
        .bind(now(), requestId)
        .run();
      return { ...rowToRequest(request), status: "denied", decidedAt: now() };
    },

    async revokeDomain(userId, host) {
      await ensureAgentTables(db);
      await db
        .prepare(`DELETE FROM agent_domain_grants WHERE user_id=? AND host=?`)
        .bind(userId, host.toLowerCase())
        .run();
    },

    async listApprovedDomains(userId) {
      await ensureAgentTables(db);
      const rows = await db
        .prepare(`SELECT host FROM agent_domain_grants WHERE user_id=? ORDER BY host ASC`)
        .bind(userId)
        .all<{ host: string }>();
      return (rows.results || []).map((row) => row.host);
    },

    async listConsents(userId) {
      await ensureAgentTables(db);
      const pending = await this.getPending(userId);
      const deniedRows = await db
        .prepare(
          `SELECT * FROM agent_consents WHERE user_id=? AND status='denied' ORDER BY decided_at DESC LIMIT 20`,
        )
        .bind(userId)
        .all<ConsentRow>();
      return {
        pending,
        approvedDomains: await this.listApprovedDomains(userId),
        denied: (deniedRows.results || []).map(rowToRequest),
      };
    },

    async checkFetchAllowed(userId, taskId, url) {
      await ensureAgentTables(db);
      const host = extractHost(url);
      const grant = await db
        .prepare(`SELECT host FROM agent_domain_grants WHERE user_id=? AND host=?`)
        .bind(userId, host)
        .first<{ host: string }>();
      if (grant) return { allowed: true, mode: "domain" };
      const once = await db
        .prepare(
          `SELECT * FROM agent_consents WHERE user_id=? AND task_id=? AND host=? AND status='approved' AND scope='once' ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(userId, taskId, host)
        .first<ConsentRow>();
      if (once) return { allowed: true, mode: "once", requestId: once.id };
      return { allowed: false };
    },

    async consumeOnce(userId, requestId) {
      await ensureAgentTables(db);
      // Atomic: only one fetch can consume a once-approval, even under
      // concurrent polls.
      const result = await db
        .prepare(
          `UPDATE agent_consents SET status='consumed' WHERE id=? AND user_id=? AND status='approved' AND scope='once'`,
        )
        .bind(requestId, userId)
        .run();
      return runChanges(result) > 0;
    },
  };
}
