import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AppContext } from "../context.js";
import { agentMessages, agentRuns, agents, apiUsage, tasks } from "../db/schema.js";
import {
  AgentPausedError,
  BudgetExceededError,
  EmergencyStopError,
  NonRetryableError,
  errorMessage,
  isRetryable,
  withTimeout,
} from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { audit } from "../security/audit.js";
import { isEmergencyStopped } from "../services/settings.js";
import { createTask, type TaskRow } from "./tasks.js";

export interface HandlerResult {
  summary: string;
  result?: Record<string, unknown>;
  /** Skip the Chief's quality review (deterministic / internal handlers). */
  skipReview?: boolean;
  filesChanged?: string[];
  testsRun?: string[];
  unresolved?: string;
}

export interface RunInfo {
  id: string;
}

export type TaskHandler = (ctx: AppContext, task: TaskRow, run: RunInfo) => Promise<HandlerResult>;

const handlers = new Map<string, TaskHandler>();

export function registerHandler(name: string, fn: TaskHandler) {
  handlers.set(name, fn);
}

export function hasHandler(name: string) {
  return handlers.has(name);
}

export function listHandlers(): string[] {
  return [...handlers.keys()].sort();
}

/** Exponential backoff: 30s, 60s, 120s … capped at 30 min. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
}

export interface RunnerOptions {
  concurrency: number;
  pollSeconds: number;
  workerId?: string;
}

/**
 * Postgres-backed task queue runner.
 * Claims `assigned` agent tasks atomically, respects dependencies, emergency stop, paused agents,
 * per-task timeouts and a bounded number of retries with backoff. Results go through Chief review
 * when the task has acceptance criteria.
 */
export class TaskRunner {
  private timer: NodeJS.Timeout | null = null;
  private running = new Set<string>();
  private stopped = true;
  readonly workerId: string;

  constructor(
    private readonly ctx: AppContext,
    private readonly opts: RunnerOptions,
  ) {
    this.workerId = opts.workerId ?? `worker-${process.pid}`;
    ctx.kickRunner = () => this.kick();
  }

  start() {
    this.stopped = false;
    this.schedule(1000);
    logger.info("task runner started", { concurrency: this.opts.concurrency, pollSeconds: this.opts.pollSeconds });
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const deadline = Date.now() + 10_000;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }

  kick() {
    if (!this.stopped) this.schedule(50);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      let started = 0;
      this.runOnce()
        .then((n) => {
          started = n;
        })
        .catch((err) => logger.error("runner tick failed", { err: errorMessage(err) }))
        .finally(() => {
          // Work was done → follow-up tasks (e.g. Chief reviews) may be ready: check again soon.
          if (!this.stopped) this.schedule(started > 0 ? 500 : this.opts.pollSeconds * 1000);
        });
    }, ms);
  }

  /** One scheduling pass. Resolves when all tasks started in this pass have finished. Returns count started. */
  async runOnce(now: Date = new Date()): Promise<number> {
    const { db } = this.ctx;
    if (await isEmergencyStopped(db)) return 0;
    await this.recoverStale(now);

    const free = this.opts.concurrency - this.running.size;
    if (free <= 0) return 0;

    const candidates = await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "assigned"),
          eq(tasks.kind, "agent"),
          isNull(tasks.lockedAt),
          or(isNull(tasks.nextAttemptAt), lte(tasks.nextAttemptAt, now)),
        ),
      )
      .orderBy(
        sql`case ${tasks.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`,
        asc(tasks.createdAt),
      )
      .limit(free * 4);
    if (candidates.length === 0) return 0;

    const agentRows = await db.select().from(agents);
    const activeAgents = new Set(agentRows.filter((a) => a.status === "active").map((a) => a.id));

    const started: Promise<void>[] = [];
    for (const task of candidates) {
      if (started.length >= free) break;
      if (!task.agentId || !activeAgents.has(task.agentId)) continue;
      const depState = await this.dependencyState(task);
      if (depState === "waiting") continue;
      if (depState === "broken") {
        await db
          .update(tasks)
          .set({ status: "blocked", lastError: "A dependency failed or was cancelled.", updatedAt: now })
          .where(eq(tasks.id, task.id));
        continue;
      }
      const claimed = await this.claim(task.id, now);
      if (!claimed) continue;
      const p = this.execute(claimed).finally(() => this.running.delete(claimed.id));
      this.running.add(claimed.id);
      started.push(p);
    }
    await Promise.all(started);
    return started.length;
  }

  /** Run passes until nothing is runnable (tests / manual "run now"). */
  async runUntilIdle(maxPasses = 20, now?: Date): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxPasses; i++) {
      const n = await this.runOnce(now ?? new Date());
      total += n;
      if (n === 0) break;
    }
    return total;
  }

  private async dependencyState(task: TaskRow): Promise<"ready" | "waiting" | "broken"> {
    if (task.dependsOn.length === 0) return "ready";
    const deps = await this.ctx.db.select({ id: tasks.id, status: tasks.status }).from(tasks).where(inArray(tasks.id, task.dependsOn));
    if (deps.length < task.dependsOn.length) return "broken";
    if (deps.some((d) => d.status === "failed" || d.status === "cancelled")) return "broken";
    return deps.every((d) => d.status === "completed") ? "ready" : "waiting";
  }

  private async claim(id: string, now: Date): Promise<TaskRow | null> {
    const rows = await this.ctx.db
      .update(tasks)
      .set({
        status: "in_progress",
        lockedAt: now,
        lockedBy: this.workerId,
        attempts: sql`${tasks.attempts} + 1`,
        startedAt: sql`coalesce(${tasks.startedAt}, ${now})`,
        updatedAt: now,
      })
      .where(and(eq(tasks.id, id), eq(tasks.status, "assigned"), isNull(tasks.lockedAt)))
      .returning();
    return rows[0] ?? null;
  }

  /** Tasks stuck `in_progress` (crashed worker) go back to the queue. */
  private async recoverStale(now: Date) {
    const rows = await this.ctx.db
      .update(tasks)
      .set({ status: "assigned", lockedAt: null, lockedBy: null, lastError: "Recovered after worker interruption.", updatedAt: now })
      .where(
        and(
          eq(tasks.status, "in_progress"),
          eq(tasks.kind, "agent"),
          sql`${tasks.lockedAt} < ${now}::timestamptz - make_interval(secs => ${tasks.timeoutSeconds} + 120)`,
        ),
      )
      .returning({ id: tasks.id });
    if (rows.length) logger.warn("recovered stale tasks", { count: rows.length });
  }

  private async execute(task: TaskRow): Promise<void> {
    const { db } = this.ctx;
    const [run] = await db
      .insert(agentRuns)
      .values({ agentId: task.agentId!, taskId: task.id, kind: task.handler ?? "unknown", inputSummary: task.title })
      .returning();
    const runId = run!.id;
    const handler = task.handler ? handlers.get(task.handler) : undefined;

    try {
      if (!handler) throw new NonRetryableError(`No handler registered for "${task.handler}".`);
      const result = await withTimeout(handler(this.ctx, task, { id: runId }), task.timeoutSeconds * 1000);
      await this.finishRun(runId, "succeeded", { outputSummary: result.summary, filesChanged: result.filesChanged, testsRun: result.testsRun, unresolved: result.unresolved });

      const needsReview = !result.skipReview && task.agentId !== "chief" && task.acceptanceCriteria.length > 0;
      await db
        .update(tasks)
        .set({
          status: needsReview ? "in_review" : "completed",
          reviewStatus: needsReview ? "pending" : task.reviewStatus,
          result: result.result ?? {},
          resultSummary: result.summary,
          lastError: null,
          lockedAt: null,
          lockedBy: null,
          completedAt: needsReview ? null : new Date(),
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, task.id));
      await db.insert(agentMessages).values({ fromAgent: task.agentId!, toAgent: "chief", taskId: task.id, type: "report", content: result.summary });
      if (needsReview) {
        await createTask(
          db,
          {
            kind: "agent",
            agentId: "chief",
            handler: "chief.review_task",
            title: `Review: ${task.title}`.slice(0, 200),
            input: { taskId: task.id },
            priority: task.priority,
            parentTaskId: task.id,
            dedupKey: `review:${task.id}:${task.attempts}`,
            maxAttempts: 2,
            timeoutSeconds: 120,
          },
          "system",
        );
      }
      await audit(db, task.agentId!, "task.executed", { type: "task", id: task.id }, { needsReview, runId });
    } catch (err) {
      await this.handleFailure(task, runId, err);
    }
  }

  private async handleFailure(task: TaskRow, runId: string, err: unknown) {
    const { db } = this.ctx;
    const msg = errorMessage(err);
    const isTimeout = msg.startsWith("Timed out");
    await this.finishRun(runId, isTimeout ? "timeout" : "failed", { error: msg });

    // Not the task's fault: put it back without consuming an attempt.
    if (err instanceof EmergencyStopError || err instanceof AgentPausedError) {
      await db
        .update(tasks)
        .set({ status: "assigned", attempts: sql`greatest(${tasks.attempts} - 1, 0)`, lockedAt: null, lockedBy: null, lastError: msg, updatedAt: new Date() })
        .where(eq(tasks.id, task.id));
      return;
    }
    if (err instanceof BudgetExceededError) {
      await db
        .update(tasks)
        .set({ status: "blocked", lockedAt: null, lockedBy: null, lastError: `budget: ${msg}`, attempts: sql`greatest(${tasks.attempts} - 1, 0)`, updatedAt: new Date() })
        .where(eq(tasks.id, task.id));
      return;
    }

    const canRetry = isRetryable(err) && task.attempts < task.maxAttempts;
    await db
      .update(tasks)
      .set({
        status: canRetry ? "assigned" : "failed",
        lastError: msg,
        nextAttemptAt: canRetry ? new Date(Date.now() + backoffMs(task.attempts)) : null,
        lockedAt: null,
        lockedBy: null,
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));
    await audit(db, task.agentId ?? "system", canRetry ? "task.retry_scheduled" : "task.failed", { type: "task", id: task.id }, { error: msg, attempt: task.attempts });
    if (!canRetry) {
      await this.ctx.notifier.notify({
        title: "Zadatak agenta nije uspio",
        body: `${task.title}\nGreška: ${msg.slice(0, 300)}`,
        level: "warning",
        push: task.priority === "urgent",
        relatedType: "task",
        relatedId: task.id,
      });
    }
  }

  private async finishRun(
    runId: string,
    status: "succeeded" | "failed" | "timeout",
    patch: { outputSummary?: string; error?: string; filesChanged?: string[]; testsRun?: string[]; unresolved?: string },
  ) {
    const { db } = this.ctx;
    const [usage] = await db
      .select({
        cost: sql<number>`coalesce(sum(${apiUsage.costUsd}), 0)`,
        input: sql<number>`coalesce(sum(${apiUsage.inputTokens}), 0)`,
        output: sql<number>`coalesce(sum(${apiUsage.outputTokens}), 0)`,
        model: sql<string | null>`max(${apiUsage.model})`,
      })
      .from(apiUsage)
      .where(eq(apiUsage.runId, runId));
    await db
      .update(agentRuns)
      .set({
        status,
        finishedAt: new Date(),
        outputSummary: patch.outputSummary?.slice(0, 2000),
        error: patch.error?.slice(0, 2000),
        filesChanged: patch.filesChanged ?? [],
        testsRun: patch.testsRun ?? [],
        unresolved: patch.unresolved,
        costUsd: Number(usage?.cost ?? 0),
        inputTokens: Number(usage?.input ?? 0),
        outputTokens: Number(usage?.output ?? 0),
        model: usage?.model ?? null,
      })
      .where(eq(agentRuns.id, runId));
  }
}
