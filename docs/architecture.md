# System Architecture — Personal AI OS

## 1. Overview

```
            Telegram (phone)                Browser (dashboard)
                  │  long polling                  │  HTTPS (Caddy)
                  ▼                                ▼
┌──────────────────────────── one Node.js process (apps/server) ─────────────────────────────┐
│  Telegram bot ──┐                      Hono HTTP API + static React SPA (apps/web/dist)   │
│                 ├─► Chief chat / check-in ◄───────────────┘                                │
│  Scheduler (croner, Europe/Podgorica) ──► enqueue tasks ──► Task queue (Postgres `tasks`)  │
│                                                            │                               │
│                                   Task runner (claim → run → review → report)              │
│                                                            │                               │
│        Agents: Chief · Learning · Accountability   (Phase 2–3 agents defined, disabled)    │
│                                                            │                               │
│   LLM gateway: emergency stop → agent pause → monthly budget → agent daily budget          │
│                → model routing (Haiku / Sonnet / Opus) → usage + cost → budget alerts      │
│   Security: permissions (L1/L2/L3) · approval queue · audit log · untrusted-data wrapping  │
└─────────────────────────────────────────────┬──────────────────────────────────────────────┘
                                              ▼
                     PostgreSQL — Supabase (prod) / PGlite embedded (dev, tests)
```

Everything that changes state goes through the database, which is the single source of truth. The process can
restart at any time: tasks stuck `in_progress` are recovered, scheduled jobs are idempotent (dedup keys), and
notifications that failed to push are retried.

## 2. Workflow

`Goal → Planning → Task Creation → Agent Assignment → Execution → Review → Approval (if needed) → Database Update → User Report`

| Step | Implementation |
|---|---|
| Goal | `goals` table (seeded from onboarding; editable in Settings) |
| Planning | `chief.morning_briefing` → `daily_plans` + 3 planned user tasks + `decisions` entry |
| Task creation | `orchestration/tasks.ts → createTask()` — zod validation, permission check, dedup key, depth limit, per-agent daily cap |
| Assignment | agent tasks start as `assigned` with a `handler` (e.g. `learning.create_roadmap`) |
| Execution | `orchestration/runner.ts` — atomic claim, dependency check, timeout, retries with backoff, `agent_runs` log |
| Review | tasks with acceptance criteria go `in_review`; `chief.review_task` approves or returns with feedback (counts as an attempt) |
| Approval | `orchestration/approvals.ts → requestAction()` — Level 2/3 actions become `approvals` rows; task → `awaiting_approval` |
| DB update / report | results stored on the task, `agent_messages` report to Chief, notification to dashboard/Telegram |

### Task statuses
`backlog, planned, assigned, in_progress, blocked, awaiting_approval, in_review, completed, failed, cancelled` —
transitions are validated (`canTransition`).

### Loop & runaway protection
- Delegation depth ≤ 3 (`parent_task_id` chain)
- Max attempts per task (default 3, max 5); review rejections consume attempts
- Max 25 agent tasks per agent per 24h
- Dedup keys for every scheduled job (`job:<id>:<date>`) and review (`review:<task>:<attempt>`)
- Per-agent daily budget + monthly budget + emergency stop
- Disabled (later-phase) agents are never executed

## 3. Model routing & cost

| Tier | Default model | Used for |
|---|---|---|
| fast | `claude-haiku-5-5` | chat intent + replies, Chief review of agent output |
| standard | `claude-sonnet-5-5` | roadmaps, lessons, detailed chat answers (escalation) |
| deep | `claude-opus-5-5` | morning briefing (most valuable daily decision) |

Models are configurable via `LLM_MODEL_*`. Sonnet/Opus calls use the server-side refusal fallback
(`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`). The system prompt is sent as a cacheable block.
Structured outputs (`output_config.format` + zod) guarantee parseable agent results.

**Estimated monthly cost (Phase 1, estimates, not measurements):** briefing ~$2–4, lessons ~$1–2, reviews/chat on
Haiku ~$1–2 → **~$4–8/month**. Real numbers are tracked in `api_usage` and visible in Analytics. Check-in and
nudges use no LLM at all.

## 4. Memory model

| Kind | Where | Notes |
|---|---|---|
| Long-term memory | `memories.kind = long_term` | durable facts about direction/strategy |
| Short-term context | `memories.kind = short_term` (+ `expires_at`), today's plan, last 5 check-ins | expires after 7 days |
| Project context | `memories.scope = project:<id>`, `projects` | |
| Execution history | `agent_runs`, `agent_messages`, `audit_log` | runs kept 90 days |
| User preferences | `memories.kind = preference`, `user_profile` | |
| Verified facts | `memories.kind = verified_fact` (confidence 1) | |
| Assumptions & estimates | `memories.kind = assumption` (confidence < 1) | shown to agents with their confidence |

Agents receive only the context sections listed in their `memoryScopes` (`agents/context-builder.ts`).

## 5. Security

- **Autonomy levels** (`security/permissions.ts`): L1 autonomous, L2 approval required, L3 restricted (approval +
  typed confirmation `POTVRĐUJEM`). Unknown actions default to L2. Each agent has an allow-list of actions.
- **Human-in-the-loop**: approval queue with expiry (72h), dashboard Approval Center, Telegram notification.
- **Prompt-injection protection**: external content wrapped in `<untrusted_data>` with closing-tag neutralisation and
  control-character stripping; every system prompt carries the security rules; and — the real guarantee — agents
  cannot execute L2/L3 actions without a human, whatever the model outputs.
- **Input validation**: zod on every API body and every LLM structured output.
- **Secrets**: only in `.env` (never committed); audit log redacts keys like `password`, `token`, `apiKey`.
- **Dashboard auth**: password → HMAC-signed HttpOnly SameSite=Strict cookie; login rate limit (5/15 min);
  CSRF header on all mutating requests; refuses to bind to a public interface without a password.
- **Telegram**: only `TELEGRAM_ALLOWED_CHAT_ID` is served; flood limit 20 msgs/min.
- **Emergency stop**: dashboard button or `/stop` on Telegram — runner, scheduler and LLM gateway all halt.
- **Pause/resume** per agent; **budget limits** (monthly, per-agent daily, alerts at 50/80/100%).
- **Audit log** of every state change and action.

## 6. Phases

| Phase | Status | Contents |
|---|---|---|
| 1 — Core MVP | ✅ implemented & tested | Chief, Learning, Accountability, DB, task queue, briefing, check-in, scheduler, dashboard, Telegram, approvals, budget, security |
| 2 — Intelligence | ⏳ next | Research, Client, Career agents, web search, CRM, Job Tracker, weekly review, Gmail (read + drafts) |
| 3 — Autonomous execution | planned | Project, Business, Execution agents, GitHub integration, approval executors |
| 4 — Optimization | planned | advanced analytics, agent performance evaluation, cost optimisation, long-term strategy personalisation |

Phase 2–4 tables already exist in the schema so later phases need no breaking migrations.
