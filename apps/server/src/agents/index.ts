import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { AGENT_IDS, agents } from "../db/schema.js";
import { registerHandler } from "../orchestration/runner.js";
import { afternoonFocusHandler, middayCheckpointHandler, startCheckinHandler } from "./accountability.js";
import { morningBriefingHandler, reviewTaskHandler } from "./chief.js";
import { AGENT_DEFINITIONS } from "./definitions.js";
import { createRoadmapHandler, prepareLessonHandler } from "./learning.js";

let registered = false;

/** Registers every Phase 1 task handler with the runner. */
export function registerAgentHandlers() {
  if (registered) return;
  registered = true;
  registerHandler("chief.morning_briefing", morningBriefingHandler);
  registerHandler("chief.review_task", reviewTaskHandler);
  registerHandler("learning.create_roadmap", createRoadmapHandler);
  registerHandler("learning.prepare_lesson", prepareLessonHandler);
  registerHandler("accountability.start_checkin", startCheckinHandler);
  registerHandler("accountability.midday_checkpoint", (ctx) => middayCheckpointHandler(ctx));
  registerHandler("accountability.afternoon_focus", (ctx) => afternoonFocusHandler(ctx));
}

/** Ensures every agent has a row. Phase 1 agents start active, later phases disabled. Existing status is kept. */
export async function syncAgents(db: Db) {
  const existing = await db.select({ id: agents.id }).from(agents).where(inArray(agents.id, [...AGENT_IDS]));
  const have = new Set(existing.map((e) => e.id));
  const missing = AGENT_IDS.filter((id) => !have.has(id));
  if (missing.length === 0) return;
  await db.insert(agents).values(
    missing.map((id) => {
      const def = AGENT_DEFINITIONS[id];
      return { id, name: def.name, phase: def.phase, status: def.phase === 1 ? ("active" as const) : ("disabled" as const), dailyBudgetUsd: def.dailyBudgetUsd };
    }),
  );
}
