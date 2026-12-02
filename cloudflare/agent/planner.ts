/**
 * Worker planner for the agent loop: OpenRouter (JSON mode) with a
 * Gemini fallback (JSON mode).
 *
 * Deliberately self-contained — it does NOT import worker.ts (that would
 * be a circular import: worker.ts imports the agent handlers) and does
 * NOT import server/_core (process.env does not exist in Workers).
 * The two fetch calls mirror openRouterChat/geminiChat in worker.ts,
 * with response_format / responseMimeType added for JSON mode.
 */

import type { Message } from "../../server/_core/llm";
import type { Planner } from "../../server/agent/runner";

export type WorkerPlannerEnv = {
  OPENROUTER_API_KEY?: string;
  FLSKO_OPENROUTER_MODEL?: string;
  FLSKO_GEMINI_API_KEY?: string;
  FLSKO_GEMINI_MODEL?: string;
};

function contentToText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : "text" in part ? part.text : JSON.stringify(part)))
      .join("\n");
  }
  return "text" in content ? content.text : JSON.stringify(content);
}

function toPlainMessages(messages: Message[]): Array<{ role: string; content: string }> {
  return messages.map((message) => ({ role: message.role, content: contentToText(message.content) }));
}

async function openRouterJson(env: WorkerPlannerEnv, messages: Message[], maxTokens: number): Promise<string> {
  if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY missing");
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "HTTP-Referer": "https://flsko-api.flsko.workers.dev",
      "X-Title": "Flsko",
    },
    body: JSON.stringify({
      model: env.FLSKO_OPENROUTER_MODEL || "openrouter/free",
      messages: toPlainMessages(messages),
      temperature: 0.4,
      max_tokens: maxTokens,
      response_format: { type: "json_object" },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    error?: { message?: string };
  };
  if (!response.ok) throw new Error(payload.error?.message || `OpenRouter failed: ${response.status}`);
  const text = payload.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("OpenRouter empty response");
  return text.trim();
}

async function geminiJson(env: WorkerPlannerEnv, messages: Message[], maxTokens: number): Promise<string> {
  if (!env.FLSKO_GEMINI_API_KEY) throw new Error("FLSKO_GEMINI_API_KEY missing");
  const model = env.FLSKO_GEMINI_MODEL || "gemini-3.8-flash";
  const plain = toPlainMessages(messages);
  const system = plain
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const contents = plain
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.content }],
    }));
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.FLSKO_GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        system_instruction: system ? { parts: [{ text: system }] } : undefined,
        contents,
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4, responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout(60_000),
    },
  );
  const payload = (await response.json().catch(() => ({}))) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string };
  };
  if (!response.ok) throw new Error(payload.error?.message || `Gemini failed: ${response.status}`);
  const text = payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "";
  if (!text.trim()) throw new Error("Gemini empty response");
  return text.trim();
}

export function createWorkerPlanner(env: WorkerPlannerEnv): Planner {
  return async (messages) => {
    const errors: string[] = [];
    try {
      return await openRouterJson(env, messages, 800);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    try {
      return await geminiJson(env, messages, 800);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    throw new Error(`تعذر التخطيط للخطوة التالية (${errors.join("؛ ")})`.slice(0, 300));
  };
}
