# Database Schema

Source: `apps/server/src/db/schema.ts` · Migrations: `apps/server/drizzle/` (generated with `npm run db:generate`).

| Area | Tables | Phase |
|---|---|---|
| User | `user_profile`, `goals`, `memories` | 1 |
| Learning | `skills`, `learning_roadmaps`, `lessons`, `learning_journal`, `learning_reviews` (spaced repetition) | 1 |
| Work | `projects`, `tasks` (task queue + user tasks) | 1 (projects UI: 3) |
| Daily rhythm | `daily_plans`, `daily_logs` (check-ins), `weekly_reviews`, `monthly_reviews` | 1 (reviews: 2) |
| Market & opportunities | `research_reports`, `market_trends`, `clients`, `leads`, `outreach`, `job_opportunities`, `job_applications`, `business_ideas` | 2–3 |
| Agents | `agents` (status, budgets), `agent_runs`, `agent_messages`, `agent_performance` | 1 (performance: 4) |
| Human-in-the-loop | `approvals`, `notifications`, `chat_messages`, `decisions` | 1 |
| System | `api_usage`, `system_settings`, `audit_log`, `conversation_state` | 1 |

## Key tables

### `tasks`
Task ID, title/description, `kind` (user/agent), `agent_id`, `handler`, `input`, priority + urgent/important flags,
status (10 values), due/scheduled dates, `depends_on`, expected result, acceptance criteria, estimated minutes,
API budget, result + summary, review status, attempts/max attempts, timeout, last error, next attempt time,
parent task + depth, dedup key, lock fields, timestamps, `created_by`.

### `memories`
`kind` ∈ long_term · short_term · project · preference · verified_fact · assumption; `scope` ∈ global ·
`agent:<id>` · `project:<uuid>`; `confidence` 0–1; optional `expires_at`.

### `api_usage`
Every LLM call: agent, run, model, input/output/cache tokens, web searches, cost (USD), `is_mock`.

### `audit_log`
Append-only: actor (agent/user/system/scheduler), action, entity, redacted details.

## Retention
`agent_runs` 90 days, read/sent notifications 60 days (nightly maintenance). Everything else is kept.

## Backups
Supabase free plan has no automatic backups → `deploy/backup.sh` (nightly `pg_dump`, 14 days kept).

## Supabase security
Migration `0001_enable_rls` enables Row Level Security (no policies) on every table, so Supabase's public Data API
(anon/authenticated keys) cannot read or write anything. The app connects as the table owner and is unaffected.
Every new table needs the same `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` in its migration.
