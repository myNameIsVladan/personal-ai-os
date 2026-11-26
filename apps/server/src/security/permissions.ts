/**
 * Autonomy levels & agent permissions.
 *
 *  Level 1 — Autonomous: research, analysis, drafts, internal task organisation, allowed data updates.
 *  Level 2 — Approval Required: anything with external consequences (email, outreach, applications, posts,
 *            calendar writes, production changes, pushing code).
 *  Level 3 — Restricted: money, deleting important data, sharing confidential information, using credentials.
 *            Requires an approval *plus* an explicit confirmation phrase.
 *
 * Unknown action types default to Level 2 (fail safe).
 */
import { getAgent } from "../agents/definitions.js";
import type { AgentId } from "../db/schema.js";

export type AutonomyLevel = 1 | 2 | 3;

export const ACTION_LEVELS: Record<string, AutonomyLevel> = {
  // Level 1
  "task.create": 1,
  "task.update": 1,
  "task.delegate": 1,
  "plan.update": 1,
  "memory.write": 1,
  "decision.log": 1,
  "notify.user": 1,
  "review.task": 1,
  "roadmap.create": 1,
  "lesson.create": 1,
  "review.create": 1,
  "skill.update": 1,
  "journal.write": 1,
  "checkin.record": 1,
  "research.save": 1,
  "trend.save": 1,
  "lead.save": 1,
  "job.save": 1,
  "idea.save": 1,
  "project.create": 1,
  "project.update": 1,
  "draft.create": 1,
  "outreach.draft": 1,
  "application.draft": 1,
  "code.write_branch": 1,
  // Level 2
  "outreach.send": 2,
  "email.send": 2,
  "job.apply": 2,
  "public.post": 2,
  "calendar.write": 2,
  "github.pr_draft": 2,
  "github.push": 2,
  "production.change": 2,
  // Level 3
  "payment.execute": 3,
  "data.delete": 3,
  "confidential.share": 3,
  "credentials.use": 3,
};

/** Phrase the user must type to approve a Level 3 action. */
export const LEVEL3_CONFIRMATION = "POTVRĐUJEM";

export function levelOf(actionType: string): AutonomyLevel {
  return ACTION_LEVELS[actionType] ?? 2;
}

export interface PermissionDecision {
  allowed: boolean;
  level: AutonomyLevel;
  /** true when the action may run immediately without a human. */
  autonomous: boolean;
  reason: string;
}

export function checkPermission(agentId: AgentId | "user" | "system", actionType: string): PermissionDecision {
  const level = levelOf(actionType);
  if (agentId === "user") return { allowed: true, level, autonomous: true, reason: "User action" };
  if (agentId === "system") {
    return level === 1
      ? { allowed: true, level, autonomous: true, reason: "System internal action" }
      : { allowed: true, level, autonomous: false, reason: "System action requires approval" };
  }
  const def = getAgent(agentId);
  if (!def.allowedActions.includes(actionType)) {
    return { allowed: false, level, autonomous: false, reason: `Agent "${agentId}" is not permitted to perform "${actionType}".` };
  }
  return { allowed: true, level, autonomous: level === 1, reason: level === 1 ? "Level 1 — autonomous" : `Level ${level} — approval required` };
}
