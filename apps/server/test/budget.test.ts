import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, apiUsage, notifications } from "../src/db/schema.js";
import { BudgetExceededError, EmergencyStopError } from "../src/lib/errors.js";
import { createTask, getTask } from "../src/orchestration/tasks.js";
import { runMaintenance } from "../src/scheduler/index.js";
import { setSetting } from "../src/services/settings.js";
import { createTestApp, FakePaidProvider } from "./helpers.js";

// Each call: 100k input + 20k output on Haiku 5.5 = $0.01 + $0.01 = $0.02
let app: Awaited<ReturnType<typeof createTestApp>>;
const provider = new FakePaidProvider();

beforeAll(async () => {
  app = await createTestApp({ provider, env: { MONTHLY_BUDGET_USD: "0.05" } });
  await app.ctx.db.update(agents).set({ dailyBudgetUsd: 1 }).where(eq(agents.id, "chief"));
});
afterAll(async () => app.close());

const call = (priority: "critical" | "normal" = "normal") =>
  app.ctx.llm.call({ agentId: "chief", tier: "fast", system: "s", messages: [{ role: "user", content: "hi" }], priority });

describe("budget enforcement", () => {
  it("records usage and cost per call", async () => {
    const r = await call();
    expect(r.costUsd).toBeCloseTo(0.02);
    const rows = await app.ctx.db.select().from(apiUsage);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.isMock).toBe(false);
  });

  it("sends a threshold alert to Telegram (once per threshold)", async () => {
    await call(); // $0.04 → 80%
    const alerts = await app.ctx.db.select().from(notifications);
    const keys = alerts.map((a) => a.dedupKey);
    expect(keys).toContain("budget:" + (await app.ctx.llm.budgetStatus()).month + ":80");
    expect(app.pushed.some((p) => p.includes("AI budžet"))).toBe(true);
  });

  it("blocks normal calls at 100% but lets critical jobs use the 10% reserve", async () => {
    await call(); // $0.06 ≥ $0.05
    await expect(call()).rejects.toBeInstanceOf(BudgetExceededError);
    // critical hard limit is 0.055 — already exceeded too
    await expect(call("critical")).rejects.toBeInstanceOf(BudgetExceededError);
    await setSetting(app.ctx.db, "budget", { monthlyUsd: 0.058, criticalOverrunFactor: 1.1 });
    await expect(call()).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(call("critical")).resolves.toBeDefined(); // 0.06 < 0.0638
  });

  it("puts budget-blocked tasks into `blocked` and re-queues them when budget allows", async () => {
    await setSetting(app.ctx.db, "budget", { monthlyUsd: 0.01, criticalOverrunFactor: 1 });
    const { task } = await createTask(
      app.ctx.db,
      { kind: "agent", agentId: "learning", handler: "learning.create_roadmap", title: "Roadmap TS", input: { skill: "TypeScript" }, acceptanceCriteria: ["ok"] },
      "user",
    );
    await app.runner.runUntilIdle();
    let t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("blocked");
    expect(t?.lastError).toMatch(/^budget:/);

    await setSetting(app.ctx.db, "budget", { monthlyUsd: 100, criticalOverrunFactor: 1.1 });
    await runMaintenance(app.ctx);
    t = await getTask(app.ctx.db, task.id);
    expect(t?.status).toBe("assigned");
  });

  it("enforces per-agent daily budgets for non-critical work", async () => {
    await app.ctx.db.update(agents).set({ dailyBudgetUsd: 0.01 }).where(eq(agents.id, "accountability"));
    await app.ctx.llm.call({ agentId: "accountability", tier: "fast", system: "s", messages: [{ role: "user", content: "x" }] });
    await expect(app.ctx.llm.call({ agentId: "accountability", tier: "fast", system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/Dnevni budžet/);
  });

  it("refuses every call during an emergency stop", async () => {
    await setSetting(app.ctx.db, "emergency_stop", true);
    await expect(call("critical")).rejects.toBeInstanceOf(EmergencyStopError);
    await setSetting(app.ctx.db, "emergency_stop", false);
  });
});
