import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentMessages, agentRuns, agents, tasks } from "../src/db/schema.js";
import { NonRetryableError } from "../src/lib/errors.js";
import { registerHandler } from "../src/orchestration/runner.js";
import { createTask, getTask, setTaskStatus } from "../src/orchestration/tasks.js";
import { setSetting } from "../src/services/settings.js";
import { createTestApp } from "./helpers.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
const calls: Record<string, number> = {};
const count = (k: string) => (calls[k] = (calls[k] ?? 0) + 1);

beforeAll(async () => {
  app = await createTestApp();
  registerHandler("learning.test_ok", async () => {
    count("ok");
    return { summary: "done", result: { value: 42 } };
  });
  registerHandler("learning.test_flaky", async () => {
    if (count("flaky") < 2) throw new Error("transient");
    return { summary: "recovered", skipReview: true };
  });
  registerHandler("learning.test_fatal", async () => {
    count("fatal");
    throw new NonRetryableError("bad input");
  });
  registerHandler("learning.test_slow", async () => {
    await new Promise((r) => setTimeout(r, 3000));
    return { summary: "late" };
  });
});
afterAll(async () => app.close());

const agentTask = (handler: string, extra: Record<string, unknown> = {}) => ({
  kind: "agent" as const,
  agentId: "learning" as const,
  handler,
  title: `Test ${handler}`,
  acceptanceCriteria: ["Rezultat postoji"],
  ...extra,
});

describe("task creation", () => {
  it("deduplicates by dedupKey", async () => {
    const a = await createTask(app.ctx.db, { title: "Dedup", dedupKey: "dedup-1" }, "user");
    const b = await createTask(app.ctx.db, { title: "Dedup again", dedupKey: "dedup-1" }, "user");
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.task.id).toBe(a.task.id);
  });

  it("validates agent tasks (handler must belong to the agent)", async () => {
    await expect(createTask(app.ctx.db, { kind: "agent", agentId: "learning", title: "x y", handler: "chief.morning_briefing" }, "user")).rejects.toThrow(/does not belong/);
    await expect(createTask(app.ctx.db, { kind: "agent", agentId: "learning", title: "x y" }, "user")).rejects.toThrow(/need agentId and handler/);
  });

  it("refuses delegation deeper than the depth limit (no infinite agent loops)", async () => {
    let parent = (await createTask(app.ctx.db, { title: "root task" }, "user")).task;
    for (let i = 0; i < 3; i++) parent = (await createTask(app.ctx.db, { title: `child ${i}`, parentTaskId: parent.id }, "user")).task;
    expect(parent.depth).toBe(3);
    await expect(createTask(app.ctx.db, { title: "too deep", parentTaskId: parent.id }, "user")).rejects.toThrow(/depth limit/);
  });

  it("denies agents creating actions they are not allowed to", async () => {
    // accountability may not delegate work to other agents
    await expect(createTask(app.ctx.db, agentTask("learning.test_ok"), "accountability")).rejects.toThrow(/not permitted/);
  });

  it("rejects invalid status transitions", async () => {
    const { task } = await createTask(app.ctx.db, { title: "transition" }, "user");
    await expect(setTaskStatus(app.ctx.db, task.id, "in_review", "user")).rejects.toThrow(/Invalid status transition/);
  });
});

describe("task runner", () => {
  it("executes → Chief review → completed, and reports to the Chief", async () => {
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_ok"), "user");
    await app.runner.runUntilIdle();
    const done = await getTask(app.ctx.db, task.id);
    expect(done?.status).toBe("completed");
    expect(done?.reviewStatus).toBe("approved");
    expect(done?.result).toEqual({ value: 42 });
    const runs = await app.ctx.db.select().from(agentRuns).where(eq(agentRuns.taskId, task.id));
    expect(runs[0]?.status).toBe("succeeded");
    const msgs = await app.ctx.db.select().from(agentMessages).where(eq(agentMessages.taskId, task.id));
    expect(msgs[0]?.toAgent).toBe("chief");
  });

  it("retries transient failures with backoff, then succeeds", async () => {
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_flaky", { maxAttempts: 3 }), "user");
    await app.runner.runOnce();
    let t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("assigned");
    expect(t?.attempts).toBe(1);
    expect(t?.nextAttemptAt).not.toBeNull();
    // Not due yet → not picked up.
    expect(await app.runner.runOnce()).toBe(0);
    await app.runner.runOnce(new Date(Date.now() + 60 * 60_000));
    t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("completed");
    expect(t?.attempts).toBe(2);
  });

  it("fails immediately on non-retryable errors and notifies", async () => {
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_fatal", { maxAttempts: 3 }), "user");
    await app.runner.runUntilIdle();
    const t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("failed");
    expect(t?.attempts).toBe(1);
    expect(t?.lastError).toBe("bad input");
  });

  it("enforces per-task timeouts", async () => {
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_slow", { timeoutSeconds: 10, maxAttempts: 1 }), "user");
    // Shorten the timeout below the validated minimum directly in the DB for a fast test.
    await app.ctx.db.update(tasks).set({ timeoutSeconds: 1 }).where(eq(tasks.id, task.id));
    await app.runner.runUntilIdle();
    const t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("failed");
    expect(t?.lastError).toMatch(/Timed out/);
    const runs = await app.ctx.db.select().from(agentRuns).where(eq(agentRuns.taskId, task.id));
    expect(runs[0]?.status).toBe("timeout");
  });

  it("waits for dependencies and blocks when a dependency fails", async () => {
    const dep = (await createTask(app.ctx.db, { title: "user prerequisite" }, "user")).task;
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_ok", { dependsOn: [dep.id], skipReview: true }), "user");
    expect(await app.runner.runUntilIdle()).toBe(0);
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("assigned");
    await setTaskStatus(app.ctx.db, dep.id, "cancelled", "user");
    await app.runner.runUntilIdle();
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("blocked");
  });

  it("does nothing while the emergency stop is active", async () => {
    await setSetting(app.ctx.db, "emergency_stop", true);
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_ok"), "user");
    expect(await app.runner.runUntilIdle()).toBe(0);
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("assigned");
    await setSetting(app.ctx.db, "emergency_stop", false);
    await app.runner.runUntilIdle();
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("completed");
  });

  it("skips tasks of paused agents until resumed", async () => {
    await app.ctx.db.update(agents).set({ status: "paused" }).where(eq(agents.id, "learning"));
    const { task } = await createTask(app.ctx.db, agentTask("learning.test_ok"), "user");
    expect(await app.runner.runUntilIdle()).toBe(0);
    await app.ctx.db.update(agents).set({ status: "active" }).where(eq(agents.id, "learning"));
    await app.runner.runUntilIdle();
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("completed");
  });

  it("fails tasks whose handler does not exist", async () => {
    const { task } = await createTask(app.ctx.db, agentTask("learning.does_not_exist"), "user");
    await app.runner.runUntilIdle();
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("failed");
  });

  it("never runs disabled (later-phase) agents", async () => {
    const { task } = await createTask(app.ctx.db, { kind: "agent", agentId: "research", handler: "research.scan", title: "Research scan" }, "user");
    expect(await app.runner.runUntilIdle()).toBe(0);
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("assigned");
  });
});
