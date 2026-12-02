/**
 * D1-backed per-user rate limit for the Worker agent tasks.
 *
 * Mirrors server/rate-limit.ts (60s fixed window, same Arabic message)
 * because the Worker has no shared in-memory bucket across isolates.
 * Table: agent_rate_limits (created by ensureAgentTables in stores.ts).
 */

import { ensureAgentTables, type AgentD1Database } from "./stores";

const WINDOW_MS = 60_000;

export async function assertWorkerRateLimit(
  db: AgentD1Database,
  userId: number,
  scope: string,
  limit: number,
  now = Date.now(),
): Promise<void> {
  await ensureAgentTables(db);
  const row = await db
    .prepare(`SELECT hits, reset_at FROM agent_rate_limits WHERE user_id=? AND scope=?`)
    .bind(userId, scope)
    .first<{ hits: number; reset_at: number }>();
  if (!row || row.reset_at <= now) {
    await db
      .prepare(
        `INSERT INTO agent_rate_limits(user_id,scope,hits,reset_at) VALUES(?,?,1,?) ON CONFLICT(user_id,scope) DO UPDATE SET hits=1, reset_at=excluded.reset_at`,
      )
      .bind(userId, scope, now + WINDOW_MS)
      .run();
    return;
  }
  if (row.hits >= limit) {
    const retryAfter = Math.max(1, Math.ceil((row.reset_at - now) / 1000));
    throw new Error(`تم الوصول إلى الحد المؤقت للطلبات. حاول بعد ${retryAfter} ثانية.`);
  }
  await db
    .prepare(`UPDATE agent_rate_limits SET hits=hits+1 WHERE user_id=? AND scope=?`)
    .bind(userId, scope)
    .run();
}
