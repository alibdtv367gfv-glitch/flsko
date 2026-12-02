/**
 * Minimal D1-compatible wrapper over node:sqlite for testing the
 * D1-backed stores against real SQLite: real SQL syntax, real
 * ON CONFLICT handling, real `changes` counts from UPDATE.
 */

import { DatabaseSync } from "./sqlite-node";

export type TestD1 = {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = Record<string, unknown>>() => Promise<T | null>;
      all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
      run: () => Promise<{ meta: { changes: number; last_row_id: number | string } }>;
    };
  };
};

export function createTestD1() {
  const db = new DatabaseSync(":memory:");
  const d1: TestD1 = {
    prepare(query: string) {
      const stmt = db.prepare(query) as unknown as {
        get: (...params: unknown[]) => Record<string, unknown> | undefined;
        all: (...params: unknown[]) => Record<string, unknown>[];
        run: (...params: unknown[]) => { changes: number; lastInsertRowid: number | string };
      };
      return {
        bind(...values: unknown[]) {
          return {
            async first<T = Record<string, unknown>>(): Promise<T | null> {
              const row = stmt.get(...values) as T | undefined;
              return row ?? null;
            },
            async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
              return { results: stmt.all(...values) as T[] };
            },
            async run(): Promise<{ meta: { changes: number; last_row_id: number | string } }> {
              const info = stmt.run(...values);
              return { meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
            },
          };
        },
      };
    },
  };
  return { db, d1 };
}
