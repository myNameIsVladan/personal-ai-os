import { and, eq, lt } from "drizzle-orm";
import type { AppContext } from "../context.js";
import { approvals, tasks, type AgentId } from "../db/schema.js";
import { PermissionDeniedError, ValidationError, errorMessage } from "../lib/errors.js";
import { audit } from "../security/audit.js";
import { LEVEL3_CONFIRMATION, checkPermission } from "../security/permissions.js";

export type ActionExecutor = (ctx: AppContext, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Executors for actions. Level 2/3 executors only ever run after a human approval. */
const executors = new Map<string, ActionExecutor>();

export function registerExecutor(actionType: string, fn: ActionExecutor) {
  executors.set(actionType, fn);
}

export interface ActionRequest {
  agentId: AgentId;
  actionType: string;
  title: string;
  description?: string;
  payload: Record<string, unknown>;
  taskId?: string;
  /** Hours until the approval request expires (default 72). */
  expiresInHours?: number;
}

export type ActionOutcome =
  | { status: "executed"; result: Record<string, unknown> }
  | { status: "awaiting_approval"; approvalId: string };

/**
 * The only way an agent can cause a side effect. Level 1 runs immediately; Level 2/3 become an approval request
 * and the related task moves to `awaiting_approval`. Unknown or forbidden actions throw.
 */
export async function requestAction(ctx: AppContext, req: ActionRequest): Promise<ActionOutcome> {
  const perm = checkPermission(req.agentId, req.actionType);
  if (!perm.allowed) {
    await audit(ctx.db, req.agentId, "action.denied", { type: "action", id: req.actionType }, { reason: perm.reason });
    throw new PermissionDeniedError(perm.reason);
  }

  if (perm.autonomous) {
    const exec = executors.get(req.actionType);
    const result = exec ? await exec(ctx, req.payload) : { note: "No executor registered; recorded only." };
    await audit(ctx.db, req.agentId, "action.executed", { type: "action", id: req.actionType }, { title: req.title, level: perm.level });
    return { status: "executed", result };
  }

  const [row] = await ctx.db
    .insert(approvals)
    .values({
      agentId: req.agentId,
      taskId: req.taskId,
      actionType: req.actionType,
      level: perm.level as 2 | 3,
      title: req.title,
      description: req.description,
      payload: req.payload,
      expiresAt: new Date(Date.now() + (req.expiresInHours ?? 72) * 3600_000),
    })
    .returning();
  if (req.taskId) {
    await ctx.db.update(tasks).set({ status: "awaiting_approval", updatedAt: new Date() }).where(eq(tasks.id, req.taskId));
  }
  await audit(ctx.db, req.agentId, "approval.requested", { type: "approval", id: row!.id }, { actionType: req.actionType, level: perm.level });
  await ctx.notifier.notify({
    title: perm.level === 3 ? "⚠️ Potrebno posebno odobrenje (Level 3)" : "Potrebno tvoje odobrenje",
    body: `${req.title}\n\nOtvori Approval Center u dashboardu.${perm.level === 3 ? ` Za odobrenje je potrebno upisati "${LEVEL3_CONFIRMATION}".` : ""}`,
    level: "action",
    push: true,
    relatedType: "approval",
    relatedId: row!.id,
  });
  return { status: "awaiting_approval", approvalId: row!.id };
}

export async function approve(ctx: AppContext, id: string, opts: { note?: string; confirmation?: string } = {}) {
  const approval = (await ctx.db.select().from(approvals).where(eq(approvals.id, id)).limit(1))[0];
  if (!approval) throw new ValidationError("Approval not found.");
  if (approval.status !== "pending") throw new ValidationError(`Approval is already ${approval.status}.`);
  if (approval.expiresAt && approval.expiresAt < new Date()) {
    await ctx.db.update(approvals).set({ status: "expired" }).where(eq(approvals.id, id));
    throw new ValidationError("Approval request has expired.");
  }
  if (approval.level === 3 && opts.confirmation?.trim() !== LEVEL3_CONFIRMATION) {
    throw new PermissionDeniedError(`Level 3 action: type "${LEVEL3_CONFIRMATION}" to approve.`);
  }

  await ctx.db.update(approvals).set({ status: "approved", decidedAt: new Date(), decisionNote: opts.note }).where(eq(approvals.id, id));
  await audit(ctx.db, "user", "approval.approved", { type: "approval", id }, { actionType: approval.actionType, level: approval.level });

  const exec = executors.get(approval.actionType);
  let status: "executed" | "failed" | "approved" = "approved";
  let executionResult: Record<string, unknown>;
  if (!exec) {
    executionResult = { note: "Odobreno. Automatsko izvršavanje za ovu akciju još nije implementirano — izvrši je ručno." };
  } else {
    try {
      executionResult = await exec(ctx, approval.payload);
      status = "executed";
    } catch (err) {
      executionResult = { error: errorMessage(err) };
      status = "failed";
    }
  }
  await ctx.db.update(approvals).set({ status, executionResult }).where(eq(approvals.id, id));
  if (approval.taskId) {
    await ctx.db
      .update(tasks)
      .set({ status: status === "failed" ? "failed" : "completed", completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(tasks.id, approval.taskId), eq(tasks.status, "awaiting_approval")));
  }
  await audit(ctx.db, "system", `approval.${status}`, { type: "approval", id }, executionResult);
  return { status, executionResult };
}

export async function reject(ctx: AppContext, id: string, note?: string) {
  const approval = (await ctx.db.select().from(approvals).where(eq(approvals.id, id)).limit(1))[0];
  if (!approval) throw new ValidationError("Approval not found.");
  if (approval.status !== "pending") throw new ValidationError(`Approval is already ${approval.status}.`);
  await ctx.db.update(approvals).set({ status: "rejected", decidedAt: new Date(), decisionNote: note }).where(eq(approvals.id, id));
  if (approval.taskId) {
    await ctx.db
      .update(tasks)
      .set({ status: "cancelled", resultSummary: `Odbijeno: ${note ?? "bez komentara"}`, updatedAt: new Date() })
      .where(and(eq(tasks.id, approval.taskId), eq(tasks.status, "awaiting_approval")));
  }
  await audit(ctx.db, "user", "approval.rejected", { type: "approval", id }, { note });
  return { status: "rejected" as const };
}

export async function expireApprovals(ctx: AppContext): Promise<number> {
  const rows = await ctx.db
    .update(approvals)
    .set({ status: "expired" })
    .where(and(eq(approvals.status, "pending"), lt(approvals.expiresAt, new Date())))
    .returning({ id: approvals.id });
  return rows.length;
}
