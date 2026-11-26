/**
 * Persistent scheduler (croner, timezone-aware). Jobs only ENQUEUE tasks (visible in Agent Activity and
 * subject to the same budget/permission/emergency-stop rules); the task runner executes them.
 * Schedules live in `system_settings.schedule` and can be edited from the dashboard (reload() applies them).
 */
import { Cron } from "croner";
import { and, eq, like, lt, inArray } from "drizzle-orm";
import { finalizeMissingCheckins } from "../agents/accountability.js";
import type { AppContext } from "../context.js";
import { agentRuns, notifications, tasks } from "../db/schema.js";
import { errorMessage } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { localDate } from "../lib/time.js";
import { expireApprovals } from "../orchestration/approvals.js";
import { createTask, type CreateTaskInput } from "../orchestration/tasks.js";
import { audit } from "../security/audit.js";
import { getSchedule, isEmergencyStopped, JOB_IDS, type JobId } from "../services/settings.js";

type JobSpec = (date: string) => CreateTaskInput | null;

const JOBS: Record<Exclude<JobId, "maintenance">, JobSpec> = {
  prepare_learning: (date) => ({
    kind: "agent",
    agentId: "learning",
    handler: "learning.prepare_lesson",
    title: `Pripremi lekciju za ${date}`,
    input: { date },
    priority: "high",
    expectedResult: "Lekcija sa objašnjenjem, vježbom, kvizom i karticama za ponavljanje",
    acceptanceCriteria: ["Lekcija staje u ≤ 60 minuta", "Sadrži jednu praktičnu vježbu i 3–5 pitanja", "Vezana je za trenutni korak roadmap-a"],
    timeoutSeconds: 240,
  }),
  morning_briefing: (date) => ({
    kind: "agent",
    agentId: "chief",
    handler: "chief.morning_briefing",
    title: `Jutarnji briefing ${date}`,
    input: { date },
    priority: "urgent",
    expectedResult: "Dnevni plan sa glavnim ciljem i 3 zadatka",
    acceptanceCriteria: ["Plan staje u raspoloživo vrijeme"],
    timeoutSeconds: 300,
  }),
  midday_checkpoint: () => ({ kind: "agent", agentId: "accountability", handler: "accountability.midday_checkpoint", title: "Presjek prvog bloka", priority: "medium", maxAttempts: 2 }),
  afternoon_focus: () => ({ kind: "agent", agentId: "accountability", handler: "accountability.afternoon_focus", title: "Fokus za drugi blok", priority: "medium", maxAttempts: 2 }),
  evening_checkin: (date) => ({ kind: "agent", agentId: "accountability", handler: "accountability.start_checkin", title: `Večernji check-in ${date}`, input: { date }, priority: "high", maxAttempts: 3 }),
};

export class Scheduler {
  private crons: Cron[] = [];

  constructor(private readonly ctx: AppContext) {}

  async start() {
    await this.reload();
  }

  stop() {
    for (const c of this.crons) c.stop();
    this.crons = [];
  }

  async reload() {
    this.stop();
    const schedule = await getSchedule(this.ctx.db);
    for (const id of JOB_IDS) {
      const entry = schedule[id];
      if (!entry.enabled) continue;
      try {
        const cron = new Cron(entry.cron, { timezone: this.ctx.config.TIMEZONE, name: id, protect: true }, () => {
          this.trigger(id).catch((err) => logger.error("scheduled job failed", { id, err: errorMessage(err) }));
        });
        this.crons.push(cron);
      } catch (err) {
        logger.error("invalid cron expression", { id, cron: entry.cron, err: errorMessage(err) });
      }
    }
    logger.info("scheduler loaded", { jobs: this.crons.map((c) => `${c.name}@${c.nextRun()?.toISOString()}`) });
  }

  nextRuns(): Record<string, string | null> {
    return Object.fromEntries(this.crons.map((c) => [c.name ?? "?", c.nextRun()?.toISOString() ?? null]));
  }

  /** Runs a job now (also used by "Run now" in the dashboard). Returns the created task id, if any. */
  async trigger(id: JobId): Promise<string | null> {
    if (await isEmergencyStopped(this.ctx.db)) {
      logger.warn("job skipped: emergency stop", { id });
      return null;
    }
    const date = localDate(this.ctx.config.TIMEZONE);
    await audit(this.ctx.db, "scheduler", "job.trigger", { type: "job", id }, { date });
    if (id === "maintenance") {
      await runMaintenance(this.ctx);
      return null;
    }
    const spec = JOBS[id](date);
    if (!spec) return null;
    const { task } = await createTask(this.ctx.db, { ...spec, dedupKey: `job:${id}:${date}` }, "scheduler");
    this.ctx.kickRunner?.();
    return task.id;
  }
}

/** Nightly housekeeping: no-data check-ins, expired approvals, budget unblocking, retention. */
export async function runMaintenance(ctx: AppContext) {
  const finalized = await finalizeMissingCheckins(ctx);
  const expired = await expireApprovals(ctx);

  // Tasks blocked by the budget are re-queued once the budget allows (e.g. new month or raised limit).
  const status = await ctx.llm.budgetStatus();
  let unblocked = 0;
  if (status.percent < 100) {
    const rows = await ctx.db
      .update(tasks)
      .set({ status: "assigned", lastError: null, updatedAt: new Date() })
      .where(and(eq(tasks.status, "blocked"), like(tasks.lastError, "budget:%")))
      .returning({ id: tasks.id });
    unblocked = rows.length;
  }

  // Retention: execution history 90 days, read notifications 60 days.
  await ctx.db.delete(agentRuns).where(lt(agentRuns.startedAt, new Date(Date.now() - 90 * 86_400_000)));
  await ctx.db.delete(notifications).where(and(inArray(notifications.status, ["read", "sent"]), lt(notifications.createdAt, new Date(Date.now() - 60 * 86_400_000))));

  await audit(ctx.db, "scheduler", "maintenance.done", { type: "job", id: "maintenance" }, { finalized, expired, unblocked });
  return { finalized, expired, unblocked };
}
