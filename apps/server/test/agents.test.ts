import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerCheckin, finalizeMissingCheckins, isCheckinActive, productivityStats, submitCheckinForm } from "../src/agents/accountability.js";
import { chatWithChief } from "../src/agents/chief.js";
import { reviewCard } from "../src/agents/learning.js";
import { approvals, dailyLogs, dailyPlans, goals, learningJournal, learningReviews, learningRoadmaps, lessons, tasks, userProfile } from "../src/db/schema.js";
import { addDays, localDate } from "../src/lib/time.js";
import { approve, reject, requestAction } from "../src/orchestration/approvals.js";
import { getTask } from "../src/orchestration/tasks.js";
import { Scheduler } from "../src/scheduler/index.js";
import { LEVEL3_CONFIRMATION } from "../src/security/permissions.js";
import { createTestApp } from "./helpers.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
let scheduler: Scheduler;
let today: string;

beforeAll(async () => {
  app = await createTestApp();
  scheduler = new Scheduler(app.ctx);
  today = localDate(app.ctx.config.TIMEZONE);
});
afterAll(async () => app.close());

describe("onboarding seed", () => {
  it("stores the onboarding profile and stated goals (no invented skill levels)", async () => {
    const profile = (await app.ctx.db.select().from(userProfile))[0];
    expect(profile?.profile).toMatchObject({ primaryArea: "Full-stack development", financialGoal: "Prvi prihod (što prije)" });
    const g = await app.ctx.db.select().from(goals);
    expect(g.length).toBeGreaterThanOrEqual(4);
  });
});

describe("Chief: morning briefing", () => {
  it("creates the daily plan, three planned tasks, a decision and a Telegram push", async () => {
    const taskId = await scheduler.trigger("morning_briefing");
    expect(taskId).toBeTruthy();
    await app.runner.runUntilIdle();
    const plan = (await app.ctx.db.select().from(dailyPlans).where(eq(dailyPlans.date, today)))[0];
    expect(plan?.isMock).toBe(true);
    expect(plan?.topTasks).toHaveLength(3);
    const planned = await app.ctx.db.select().from(tasks).where(eq(tasks.scheduledFor, today));
    expect(planned.filter((t) => t.createdBy === "chief")).toHaveLength(3);
    expect(app.pushed.some((p) => p.includes("Glavni cilj"))).toBe(true);
  });

  it("is idempotent per day (scheduler dedup + plan check)", async () => {
    const again = await scheduler.trigger("morning_briefing");
    await app.runner.runUntilIdle();
    const plans = await app.ctx.db.select().from(dailyPlans);
    expect(plans).toHaveLength(1);
    const t = await getTask(app.ctx.db, again!);
    expect(t?.status).toBe("completed");
  });
});

describe("Learning: roadmap → lesson → spaced repetition", () => {
  it("skips lesson preparation without a roadmap (no API spend)", async () => {
    await scheduler.trigger("prepare_learning");
    await app.runner.runUntilIdle();
    expect(await app.ctx.db.select().from(lessons)).toHaveLength(0);
  });

  it("creates a reviewed roadmap, then a lesson with review cards", async () => {
    const res = await chatWithChief(app.ctx, "Napravi roadmap za Next.js", "dashboard");
    expect(res.delegated).toHaveLength(1);
    await app.runner.runUntilIdle();
    const maps = await app.ctx.db.select().from(learningRoadmaps);
    expect(maps).toHaveLength(1);
    expect(maps[0]?.steps.length).toBeGreaterThanOrEqual(4);
    const roadmapTask = await getTask(app.ctx.db, res.delegated[0]!.id);
    expect(roadmapTask?.reviewStatus).toBe("approved");

    // New date so the scheduler dedup key differs from the skipped run above.
    const { task } = await (await import("../src/orchestration/tasks.js")).createTask(
      app.ctx.db,
      { kind: "agent", agentId: "learning", handler: "learning.prepare_lesson", title: "Lekcija", input: { date: today }, acceptanceCriteria: ["ok"] },
      "user",
    );
    await app.runner.runUntilIdle();
    expect((await getTask(app.ctx.db, task.id))?.status).toBe("completed");
    const l = await app.ctx.db.select().from(lessons);
    expect(l).toHaveLength(1);
    expect(l[0]?.title).toContain("[MOCK]");
    const cards = await app.ctx.db.select().from(learningReviews);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    const reviewed = await reviewCard(app.ctx, cards[0]!.id, 5);
    expect(reviewed.repetitions).toBe(1);
  });
});

describe("Accountability: evening check-in", () => {
  it("asks six questions, records answers, parses time and writes the learning journal", async () => {
    await scheduler.trigger("evening_checkin");
    await app.runner.runUntilIdle();
    expect(await isCheckinActive(app.ctx)).toBe(true);
    expect(app.pushed.some((p) => p.includes("(1/6)"))).toBe(true);

    const replies: (string | null)[] = [];
    for (const a of ["Završio API za taskove", "Drizzle migracije", "5h30m", "preskoči", "Nijesam", "Dashboard"]) {
      replies.push(await answerCheckin(app.ctx, a));
    }
    expect(replies[0]).toContain("(2/6)");
    expect(replies[5]).toContain("Hvala");
    expect(await isCheckinActive(app.ctx)).toBe(false);
    const log = (await app.ctx.db.select().from(dailyLogs).where(eq(dailyLogs.date, today)))[0];
    expect(log).toMatchObject({ status: "completed", minutesWorked: 330, obstacles: null, learned: "Drizzle migracije" });
    const journal = await app.ctx.db.select().from(learningJournal).where(eq(learningJournal.source, "checkin"));
    expect(journal).toHaveLength(1);
  });

  it("marks missing past days as no-data instead of inventing results", async () => {
    const past = addDays(today, -3);
    await app.ctx.db.insert(dailyLogs).values({ date: past, status: "pending" });
    await finalizeMissingCheckins(app.ctx);
    const rows = await app.ctx.db.select().from(dailyLogs);
    expect(rows.find((r) => r.date === past)?.status).toBe("no_data");
    expect(rows.find((r) => r.date === addDays(today, -1))?.status).toBe("no_data");
    expect(rows.find((r) => r.date === past)?.completed).toBeNull();
  });

  it("accepts the dashboard form and computes results-based stats", async () => {
    await submitCheckinForm(app.ctx, { date: addDays(today, -2), answers: ["A", "B", "2h", "", "Poslao 2 ponude", "C"] });
    const s = await productivityStats(app.ctx, 7);
    expect(s.checkins).toBe(2);
    expect(s.minutesWorked).toBe(330 + 120);
    expect(s.noDataDays).toBeGreaterThanOrEqual(2);
    expect(s.outreachDays).toBe(1);
  });
});

describe("Chief chat", () => {
  it("creates a task when asked (Level 1) and stores the conversation", async () => {
    const res = await chatWithChief(app.ctx, "Dodaj zadatak: pošalji CV u dvije firme", "telegram");
    expect(res.isMock).toBe(true);
    expect(res.createdTasks).toHaveLength(1);
    expect(res.createdTasks[0]?.title).toContain("CV");
  });
});

describe("approval queue (human-in-the-loop)", () => {
  it("Level 2 actions wait for approval and execute only after it", async () => {
    const out = await requestAction(app.ctx, { agentId: "client", actionType: "outreach.send", title: "Pošalji ponudu ACME", payload: { to: "x@example.com" } });
    expect(out.status).toBe("awaiting_approval");
    const id = out.status === "awaiting_approval" ? out.approvalId : "";
    const res = await approve(app.ctx, id);
    expect(res.status).toBe("approved"); // no executor yet → manual
    await expect(approve(app.ctx, id)).rejects.toThrow(/already/);
  });

  it("Level 3 actions require the explicit confirmation phrase", async () => {
    // Use the system actor's permission model via a fake agent that has no permission → denied
    await expect(requestAction(app.ctx, { agentId: "chief", actionType: "payment.execute", title: "Plati", payload: {} })).rejects.toThrow(/not permitted/);
    const [row] = await app.ctx.db.insert(approvals).values({ agentId: "chief", actionType: "data.delete", level: 3, title: "Obriši", payload: {} }).returning();
    await expect(approve(app.ctx, row!.id, { confirmation: "da" })).rejects.toThrow(LEVEL3_CONFIRMATION);
    await expect(approve(app.ctx, row!.id, { confirmation: LEVEL3_CONFIRMATION })).resolves.toMatchObject({ status: "approved" });
  });

  it("rejection cancels the linked task", async () => {
    const [t] = await app.ctx.db.insert(tasks).values({ title: "Prijava na posao", kind: "agent", agentId: "career", handler: "career.apply", status: "in_progress" }).returning();
    const out = await requestAction(app.ctx, { agentId: "career", actionType: "job.apply", title: "Prijava", payload: {}, taskId: t!.id });
    expect((await getTask(app.ctx.db, t!.id))?.status).toBe("awaiting_approval");
    await reject(app.ctx, out.status === "awaiting_approval" ? out.approvalId : "", "ne sada");
    expect((await getTask(app.ctx.db, t!.id))?.status).toBe("cancelled");
  });
});
