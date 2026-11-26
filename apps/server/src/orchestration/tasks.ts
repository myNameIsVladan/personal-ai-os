import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getAgent } from "../agents/definitions.js";
import type { Db } from "../db/client.js";
import { AGENT_IDS, PRIORITIES, tasks, type Actor, type AgentId, type TaskStatus } from "../db/schema.js";
import { PermissionDeniedError, ValidationError } from "../lib/errors.js";
import { audit } from "../security/audit.js";
import { checkPermission } from "../security/permissions.js";

/** Hard limits that make agent ↔ agent loops impossible. */
export const LIMITS = {
  maxDepth: 3,
  maxAgentTasksPerAgentPerDay: 25,
  maxAttempts: 5,
} as const;

export const CreateTaskSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().max(5000).optional(),
  kind: z.enum(["user", "agent"]).default("user"),
  agentId: z.enum(AGENT_IDS).optional(),
  handler: z.string().regex(/^[a-z]+\.[a-z_]+$/).optional(),
  input: z.record(z.string(), z.unknown()).default({}),
  priority: z.enum(PRIORITIES).default("medium"),
  isUrgent: z.boolean().default(false),
  isImportant: z.boolean().default(true),
  status: z.enum(["backlog", "planned", "assigned"]).optional(),
  dueAt: z.coerce.date().optional(),
  scheduledFor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dependsOn: z.array(z.string().uuid()).max(10).default([]),
  expectedResult: z.string().max(2000).optional(),
  acceptanceCriteria: z.array(z.string().max(500)).max(10).default([]),
  estimatedMinutes: z.number().int().min(1).max(600).optional(),
  apiBudgetUsd: z.number().min(0).max(5).optional(),
  maxAttempts: z.number().int().min(1).max(LIMITS.maxAttempts).default(3),
  timeoutSeconds: z.number().int().min(10).max(1800).default(180),
  parentTaskId: z.string().uuid().optional(),
  dedupKey: z.string().max(200).optional(),
  projectId: z.string().uuid().optional(),
  goalId: z.string().uuid().optional(),
});
export type CreateTaskInput = z.input<typeof CreateTaskSchema>;
export type TaskRow = typeof tasks.$inferSelect;

/** Allowed status transitions (anything else is rejected). */
const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  backlog: ["planned", "assigned", "in_progress", "cancelled", "completed"],
  planned: ["backlog", "assigned", "in_progress", "cancelled", "completed", "blocked"],
  assigned: ["in_progress", "blocked", "cancelled", "planned", "awaiting_approval"],
  in_progress: ["completed", "failed", "blocked", "in_review", "awaiting_approval", "assigned", "cancelled", "planned"],
  blocked: ["assigned", "planned", "cancelled", "backlog", "in_progress"],
  awaiting_approval: ["assigned", "completed", "cancelled", "failed", "in_progress"],
  in_review: ["completed", "assigned", "failed", "cancelled"],
  completed: ["planned", "in_progress"],
  failed: ["assigned", "cancelled", "planned"],
  cancelled: ["backlog", "planned"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export interface CreateResult {
  task: TaskRow;
  created: boolean;
}

/**
 * Create a task with validation, permission check, de-duplication (dedupKey) and loop protection (depth limit,
 * per-agent daily cap). Returns the existing task when the dedupKey already exists.
 */
export async function createTask(db: Db, raw: CreateTaskInput, actor: Actor): Promise<CreateResult> {
  const parsed = CreateTaskSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const input = parsed.data;

  if (actor !== "user" && actor !== "system" && actor !== "scheduler") {
    const perm = checkPermission(actor, input.agentId && input.agentId !== actor ? "task.delegate" : "task.create");
    if (!perm.allowed) throw new PermissionDeniedError(perm.reason);
  }

  if (input.kind === "agent") {
    if (!input.agentId || !input.handler) throw new ValidationError("Agent tasks need agentId and handler.");
    if (!input.handler.startsWith(`${input.agentId}.`)) throw new ValidationError(`Handler "${input.handler}" does not belong to agent "${input.agentId}".`);
    if (input.acceptanceCriteria.length === 0 && !input.handler.startsWith("chief.review")) {
      // Every delegated task must have acceptance criteria (spec §3 / AGENT 08).
      input.acceptanceCriteria = [input.expectedResult ?? "Rezultat odgovara opisu zadatka."];
    }
  }

  if (input.dedupKey) {
    const existing = await db.select().from(tasks).where(eq(tasks.dedupKey, input.dedupKey)).limit(1);
    if (existing[0]) return { task: existing[0], created: false };
  }

  let depth = 0;
  if (input.parentTaskId) {
    const parent = (await db.select().from(tasks).where(eq(tasks.id, input.parentTaskId)).limit(1))[0];
    if (!parent) throw new ValidationError("Parent task not found.");
    depth = parent.depth + 1;
    if (depth > LIMITS.maxDepth) throw new PermissionDeniedError(`Delegation depth limit (${LIMITS.maxDepth}) reached — refusing to create a deeper sub-task.`);
  }

  if (input.kind === "agent" && input.agentId) {
    const since = new Date(Date.now() - 24 * 3600_000);
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(tasks)
      .where(and(eq(tasks.agentId, input.agentId), eq(tasks.kind, "agent"), gte(tasks.createdAt, since)));
    if (Number(row?.n ?? 0) >= LIMITS.maxAgentTasksPerAgentPerDay) {
      throw new PermissionDeniedError(`Agent "${input.agentId}" reached ${LIMITS.maxAgentTasksPerAgentPerDay} tasks in 24h.`);
    }
    if (getAgent(input.agentId).phase > 1 && actor !== "user") {
      // Later-phase agents may exist in the DB as disabled; the runner will skip them. Allowed but noted.
    }
  }

  const status: TaskStatus = input.status ?? (input.kind === "agent" ? "assigned" : "backlog");
  const rows = await db
    .insert(tasks)
    .values({ ...input, status, depth, createdBy: actor })
    .onConflictDoNothing({ target: tasks.dedupKey })
    .returning();
  if (!rows[0]) {
    // Lost a race on dedupKey — return the winner.
    const existing = await db.select().from(tasks).where(eq(tasks.dedupKey, input.dedupKey!)).limit(1);
    return { task: existing[0]!, created: false };
  }
  await audit(db, actor, "task.create", { type: "task", id: rows[0].id }, { title: input.title, agentId: input.agentId, handler: input.handler });
  return { task: rows[0], created: true };
}

export async function getTask(db: Db, id: string): Promise<TaskRow | undefined> {
  return (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
}

export async function setTaskStatus(
  db: Db,
  id: string,
  to: TaskStatus,
  actor: Actor,
  patch: Partial<typeof tasks.$inferInsert> = {},
): Promise<TaskRow> {
  const task = await getTask(db, id);
  if (!task) throw new ValidationError("Task not found.");
  if (!canTransition(task.status, to)) throw new ValidationError(`Invalid status transition ${task.status} → ${to}.`);
  const extra: Partial<typeof tasks.$inferInsert> = {};
  if (to === "completed") extra.completedAt = new Date();
  if (to === "in_progress" && !task.startedAt) extra.startedAt = new Date();
  if (to === "assigned" && (task.status === "failed" || task.status === "blocked")) {
    // Manual retry / unblock: give the task a fresh set of attempts.
    extra.attempts = 0;
    extra.nextAttemptAt = null;
  }
  const [row] = await db
    .update(tasks)
    .set({ ...patch, ...extra, status: to, updatedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  await audit(db, actor, "task.status", { type: "task", id }, { from: task.status, to });
  return row!;
}

export const UpdateTaskSchema = CreateTaskSchema.pick({
  title: true,
  description: true,
  priority: true,
  isUrgent: true,
  isImportant: true,
  dueAt: true,
  scheduledFor: true,
  estimatedMinutes: true,
  expectedResult: true,
  acceptanceCriteria: true,
})
  .partial()
  .extend({ scheduledFor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() });

export async function updateTask(db: Db, id: string, raw: unknown, actor: Actor): Promise<TaskRow> {
  const parsed = UpdateTaskSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(parsed.error.issues.map((i) => i.message).join("; "));
  const [row] = await db.update(tasks).set({ ...parsed.data, updatedAt: new Date() }).where(eq(tasks.id, id)).returning();
  if (!row) throw new ValidationError("Task not found.");
  await audit(db, actor, "task.update", { type: "task", id }, parsed.data as Record<string, unknown>);
  return row;
}

export async function tasksByIds(db: Db, ids: string[]): Promise<TaskRow[]> {
  if (ids.length === 0) return [];
  return db.select().from(tasks).where(inArray(tasks.id, ids));
}

export type { AgentId };
