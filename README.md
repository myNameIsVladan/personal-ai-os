# Personal AI OS

Multi-agent sistem za profesionalni razvoj, učenje, produktivnost i (od faze 2) pronalaženje klijenata i poslova.
Centralni **Chief Manager** planira dan, delegira specijalizovanim agentima, provjerava njihov rad i javlja ti
samo ono što je bitno, preko dashboarda i Telegrama.

**Status: Phase 1 (Core MVP) je implementiran i testiran.** Vidi [docs/architecture.md](docs/architecture.md#6-phases).

| | |
|---|---|
| Agenti (faza 1) | Chief Manager · Learning & Mentor · Accountability & Productivity |
| Definisani za kasnije faze | Research, Client, Career (faza 2) · Project, Business, Execution (faza 3) |
| Stack | TypeScript · Node 24 · Hono · React + Vite · PostgreSQL (Supabase / PGlite) · Drizzle · Claude API · grammY · croner |
| Deployment | Docker Compose + Caddy na jednom VPS-u (Hetzner), Cloudflare DNS |

## Quick start (local, no API key needed)

```bash
npm install
npm test            # 68 tests against embedded Postgres (PGlite)
npm run build       # builds dashboard + server
npm run dev         # http://127.0.0.1:8787  (MOCK mode without ANTHROPIC_API_KEY)
```

Optional: `cp .env.example .env` and add `ANTHROPIC_API_KEY`, `TELEGRAM_BOT_TOKEN`, etc.
For dashboard hot-reload during UI work run `npm run dev:web` (http://localhost:5173, proxies `/api`).

## Repository layout

```
apps/server/        backend: API, agents, orchestration, scheduler, integrations
  src/agents/       definitions + system prompts, Chief, Learning, Accountability, context builder
  src/orchestration task queue, runner, approvals
  src/llm/          Claude provider, mock provider, budget-enforcing gateway, pricing
  src/security/     permissions (L1/L2/L3), audit log, untrusted-content handling
  src/scheduler/    cron jobs (Europe/Podgorica) + nightly maintenance
  src/integrations/ Telegram bot, Google Calendar (read-only)
  src/db/           schema, client (Postgres / PGlite), onboarding seed
  drizzle/          SQL migrations
  test/             unit + integration tests
apps/web/           React dashboard (served by the server in production)
deploy/             Caddyfile, backup script, portfolio placeholder
docs/               architecture, agents & prompts, database, ADRs, deployment, user guide
```

## Documentation
- [System architecture](docs/architecture.md): workflow, orchestration, memory, security, cost
- [Agent definitions & system prompts](docs/agents.md) (generated from code: `npm run docs:agents`)
- [Database schema](docs/database.md)
- [Architecture decisions](docs/adr/)
- [Deployment guide](docs/deployment.md)
- [Korisničko uputstvo](docs/user-guide.md)
- [Onboarding profil](docs/onboarding-profile.md)

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | backend + built dashboard, auto-restart on server changes |
| `npm run dev:web` | Vite dev server for the dashboard |
| `npm test` | all tests |
| `npm run typecheck` | TypeScript for server and web |
| `npm run build` / `npm start` | production build / run |
| `npm run db:generate` | new migration after editing `schema.ts` |
| `npm run db:migrate` | apply migrations + seed (also runs automatically on start) |
| `npm run docs:agents` | regenerate `docs/agents.md` |
