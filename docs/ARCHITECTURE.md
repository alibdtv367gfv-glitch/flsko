# Flsko Architecture (Orchestrator, Identity, Free Providers)

## Stack

- **Mobile:** Expo + React Native + TypeScript  
- **API (production):** Cloudflare Workers + D1 (`https://flsko-api.flsko.workers.dev`)  
- **Repo server package:** Node/Express reference implementation under `server/` (used for local/dev and shared logic)

## Legal constraints

- No unauthorized scraping, credential stuffing, or API key bypasses.  
- Only documented HTTP APIs, official free tiers, or operator-configured endpoints.  
- Google Play policy compliance required for any store release.

## Phase map

| Phase | Status in repo | Notes |
|-------|----------------|--------|
| 1 Orchestrator + translation bridge + circuit breaker | **Implemented (server package)** | `circuit-breaker.ts`, `translation-bridge.ts`, scoring in `flsko-ai.ts` |
| 2 Free media providers | **Partial** | Images: Pollinations + AI Horde chain. Video/music: configured URLs + graceful degrade |
| 3 Expo Dev Build / ONNX | **Documented only** | Requires leaving Expo Go; JNI draft not shipped |
| 4 Git + docs sync | **Ongoing** | This file + README |
| 5 Semantic identity | **Implemented** | `flsko-identity.ts` — name Flsko/فلسقوا, creator علي يوسف |
| 6 Agent tasks + consent browsing | **Implemented (server + Worker)** | `server/agent/` — loop, tools, consent store; `cloudflare/agent/` — D1 stores, Worker planner, stepwise handlers; `agent.tasks.*` branches in `cloudflare/worker.ts` — see `docs/agent-tasks.md` |

## Identity (Phase 5)

System prompt (injected every chat turn) enforces:

- Name: **Flsko / فلسقوا** only  
- Creator: **Ali Youssef / علي يوسف**  
- Never claim to be ChatGPT/Claude/Llama/etc.  
- Semantic answers to “who made you?” via LLM context, not keyword if/else  

## Agent tasks (Phase 6)

`server/agent/` turns Flsko from a one-shot answerer into a multi-step agent:

- `runner.ts` — plan → tool → result loop (JSON tool-call protocol, max 8 steps,
  25s per step, 120s overall), with one repair attempt for invalid model replies.
  Shared by the server and the Worker: no `node:` imports, no value imports
  from `server/_core` (the managed-LLM planner lives in the server-only
  `managed-planner.ts`). One call advances at most `maxIterations` steps;
  the persisted `deadlineAt` keeps the 120s budget across stepwise polls.
- `tools.ts` — `web_search` (no consent; existing research path / Arabic Wikipedia)
  and `web_fetch` (consent required; SSRF-safe: scheme + hostname + DNS checks,
  max 3 redirects, 10s timeout, 200KB cap, no auth headers).
- `consent.ts` — default-DENY store: pending requests (10 min expiry),
  approve-once / approve-domain / deny / revoke. In-memory on the server,
  D1-backed in the Worker.
- tRPC: `agent.tasks.run/get/approveConsent/denyConsent/cancel/listConsents/revokeConsent`
  in `server/routers.ts` (protected + rate-limited, existing procedures untouched).

Worker (production) wiring — done on branch `agent/worker-wiring`:

- `cloudflare/agent/stores.ts` — D1-backed `ConsentStore` / `TaskStore`
  (`agent_tasks`, `agent_consents`, `agent_domain_grants`, `agent_rate_limits`;
  DDL also in `cloudflare/schema.sql`), with an optimistic step claim
  (`claimForStep`) so two concurrent polls cannot execute the same step twice,
  and an atomic once-approval consume.
- `cloudflare/agent/planner.ts` — Worker planner: OpenRouter JSON mode with
  a Gemini JSON-mode fallback (self-contained; no import from `worker.ts`,
  which would be circular).
- `cloudflare/agent/tasks.ts` — `agent.tasks.*` handlers; each request
  advances at most one step and persists state in D1; the client polls
  `agent.tasks.get` until done / failed / needs_consent. Rate limits are
  enforced in D1 (same scopes and limits as the server).
- `cloudflare/worker.ts` — the seven `agent.tasks.*` branches next to
  `agent.chat`, same session check; `Env` gains optional
  `FLSKO_RESEARCH_PROVIDER_URL` / `FLSKO_RESEARCH_PROVIDER_KEY`.

Deploy: apply the D1 migration (`wrangler d1 execute flsko-db --file=cloudflare/schema.sql`
or rely on the lazy table creation), set the research-provider secrets if used,
then `pnpm deploy:worker`. Pushing to GitHub alone does not change production.

Still remaining (client): a task screen showing steps, and a consent card
at `needs_consent` (once / domain / deny) that polls `get` until completion.
Full detail in `docs/agent-tasks.md`.

## Circuit breaker

`server/circuit-breaker.ts`: after 3 failures a provider opens for 60s, then half-open.  
Future: persist `openedAt` in D1 for multi-isolate Workers.

## Free image chain

Order after paid/configured providers fail:

1. Pollinations public image URL API  
2. AI Horde async REST (`aihorde.net`) — optional `AI_HORDE_API_KEY`, anonymous key allowed with lower priority  

## Video / music

Remain **async / queued** when only `FLSKO_VIDEO_PROVIDER_URL` / `FLSKO_MUSIC_PROVIDER_URL` are set.  
Public Gradio/HF Spaces must be wired as **your** server-side adapters (not direct mobile → Space scraping).

## Deploy note

Pushing to GitHub updates this repo. **Cloudflare Workers production must be redeployed** from the Worker project that serves `flsko-api.flsko.workers.dev` for API behavior to change live.
