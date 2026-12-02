/**
 * Server-only managed planner: the managed LLM (forge) behind the
 * circuit breaker, JSON mode.
 *
 * Kept out of runner.ts on purpose: runner.ts is imported by the
 * Cloudflare Worker, and this module pulls process.env via
 * server/_core/env — which does not exist in the Workers runtime.
 * The Worker injects its own planner (OpenRouter/Gemini) instead;
 * the server injects this one in server/routers.ts.
 */

import { invokeLLM, type Message } from "../_core/llm";
import { withCircuitBreaker } from "../circuit-breaker";
import type { Planner } from "./runner";

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part === "string" ? part : (part as { text?: string }).text || "")).join(" ").trim();
  }
  return "";
}

/** Default planner: managed LLM behind the circuit breaker, JSON mode. */
export function createManagedPlanner(): Planner {
  return async (messages: Message[]) => {
    const result = await withCircuitBreaker("managed-fallback", () =>
      invokeLLM({ messages, responseFormat: { type: "json_object" }, maxTokens: 800 }),
    );
    const text = extractText(result.choices?.[0]?.message?.content);
    if (!text) throw new Error("النموذج لم يرد بنص");
    return text;
  };
}
