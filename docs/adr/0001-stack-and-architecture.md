# ADR 0001 — Stack and architecture

**Date:** 2026-11-26 · **Status:** Accepted

## Context
One user, a budget of 10–30 €/month (API + hosting), must run 24/7 on a cheap VPS, be maintainable by a junior
full-stack TypeScript developer, and be extendable to 9 agents over 4 phases.

## Decisions

1. **TypeScript everywhere** (Node 24). One language for backend and dashboard; matches the user's stack and portfolio.
2. **Single backend process** (Hono API + scheduler + task runner + Telegram bot). Fewer moving parts, ~200–300 MB RAM.
   The runner and scheduler can be split into a separate process later (`WORKER_ENABLED=false` on the API instance).
3. **React + Vite SPA served by the backend** instead of Next.js. No SSR is needed for a private dashboard; one
   deployable, no second server process. (The public portfolio site can still be Next.js, served separately by Caddy.)
4. **PostgreSQL as the only stateful component, also used as the task queue** (atomic `UPDATE … RETURNING` claims,
   dedup keys, retries). No Redis, BullMQ, LangGraph or CrewAI: the orchestration we need (queue, review, approvals,
   loop limits) is ~400 lines of explicit, testable code, and an extra framework would add cost and opacity.
5. **Supabase (free) in production, PGlite in development and tests.** PGlite is real Postgres compiled to WASM:
   no Docker or local Postgres install, and tests run against the same SQL as production.
6. **Drizzle ORM** — typed schema in TS, SQL migrations generated into `apps/server/drizzle`.
7. **Claude API via the official SDK**, with tiered model routing (Haiku 5.5 / Sonnet 5.5 / Opus 5.5) and structured
   outputs validated by zod. A deterministic **mock provider** (clearly labelled `[MOCK]`) keeps the system usable and
   testable without an API key.
8. **croner** for timezone-aware cron (`Europe/Podgorica`), schedules stored in the DB and editable in the dashboard.
9. **grammY** (Telegram, long polling) — no webhook/domain needed, works locally and on the VPS.
10. **Docker Compose + Caddy** on one Hetzner VPS, Cloudflare for DNS/domain.

## Consequences
- Pros: cheap (≈ €7/month hosting), simple to operate, fully tested locally without external services.
- Cons: a single process is a single point of failure (mitigated by `restart: unless-stopped`, health check, idempotent
  jobs and stale-task recovery). Horizontal scaling is not a goal for a single-user system.
- If a future need appears (e.g. very long-running execution agents), the runner can move to its own container with no
  code changes.
