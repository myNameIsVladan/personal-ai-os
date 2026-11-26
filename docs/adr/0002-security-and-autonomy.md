# ADR 0002 — Security, autonomy and cost control

**Date:** 2026-11-26 · **Status:** Accepted

## Decisions
1. **Side effects only through `requestAction()`.** Agents never call external services directly for actions with
   consequences. The permission table maps action types to L1/L2/L3; unknown actions default to L2 (fail safe).
2. **Level 3 needs approval *and* a typed confirmation phrase** (`POTVRĐUJEM`), so a single accidental click cannot
   approve money movement or data deletion.
3. **Prompt-injection defence in depth:** untrusted content is tagged and sanitised, system prompts forbid following
   embedded instructions, and — decisively — permissions are enforced in code, not in prompts.
4. **Budget is enforced before every LLM call** (emergency stop → agent pause → monthly → per-agent daily). Critical
   jobs (briefing, check-in) may use a 10% reserve so the daily rhythm survives a budget overrun.
5. **Check-in and nudges use no LLM.** Deterministic templates are cheaper and can never invent results.
6. **Never invent results:** a day without check-in answers is stored as `no_data`.
7. **Single-user auth** with an HMAC-signed cookie; the server refuses to listen on a public interface without a password.

## Consequences
Phase 1 has almost no L2 actions (by design). Approval executors for e-mail, outreach and GitHub arrive with their
agents in Phases 2–3; until then an approved action is marked "approved — execute manually".
