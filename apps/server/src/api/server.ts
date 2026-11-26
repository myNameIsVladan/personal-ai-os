import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, gte, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { CheckinFormSchema, productivityStats, submitCheckinForm } from "../agents/accountability.js";
import { chatWithChief } from "../agents/chief.js";
import { AGENT_DEFINITIONS } from "../agents/definitions.js";
import { advanceRoadmap, completeLesson, dueCards, reviewCard } from "../agents/learning.js";
import { describeConfig } from "../config.js";
import type { AppContext } from "../context.js";
import {
  AGENT_IDS,
  agentRuns,
  agents,
  apiUsage,
  approvals,
  auditLog,
  chatMessages,
  CHECKIN_QUESTIONS,
  dailyLogs,
  dailyPlans,
  decisions,
  goals,
  learningJournal,
  learningRoadmaps,
  lessons,
  memories,
  notifications,
  TASK_STATUSES,
  tasks,
  userProfile,
} from "../db/schema.js";
import { NonRetryableError, PermissionDeniedError, ValidationError, errorMessage } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { addDays, localDate } from "../lib/time.js";
import { approve, reject } from "../orchestration/approvals.js";
import { listHandlers } from "../orchestration/runner.js";
import { createTask, setTaskStatus, updateTask } from "../orchestration/tasks.js";
import type { Scheduler } from "../scheduler/index.js";
import { audit } from "../security/audit.js";
import { LEVEL3_CONFIRMATION } from "../security/permissions.js";
import { BudgetSettingsSchema, getBudgetSettings, getSchedule, isEmergencyStopped, JOB_IDS, ScheduleSchema, setSetting, type JobId } from "../services/settings.js";
import { Auth } from "./auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(here, "../../../web/dist");

export interface ServerDeps {
  ctx: AppContext;
  scheduler: Scheduler | null;
}

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown = {};
  try {
    raw = await c.req.json();
  } catch {
    raw = {};
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return parsed.data;
}

const Uuid = z.string().uuid();

export function createApi({ ctx, scheduler }: ServerDeps) {
  const { db, config } = ctx;
  const auth = new Auth(config);
  const app = new Hono();
  const tz = config.TIMEZONE;

  app.onError((err, c) => {
    if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
    if (err instanceof PermissionDeniedError) return c.json({ error: err.message }, 403);
    if (err instanceof NonRetryableError) return c.json({ error: err.message }, 409);
    logger.error("api error", { path: c.req.path, err: errorMessage(err) });
    return c.json({ error: "Internal error" }, 500);
  });

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "same-origin");
  });
  app.use("/api/*", auth.middleware());

  // ---------------------------------------------------------------- auth / health
  app.get("/api/health", async (c) => c.json({ ok: true, emergencyStop: await isEmergencyStopped(db), time: new Date().toISOString() }));
  app.get("/api/auth/status", (c) => c.json({ authenticated: auth.isAuthenticated(c), authEnabled: auth.enabled }));
  app.post("/api/auth/login", async (c) => {
    if (c.req.header("x-pai-request") !== "1") return c.json({ error: "Missing X-PAI-Request header" }, 403);
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
    if (auth.isRateLimited(ip)) return c.json({ error: "Previše pokušaja. Pokušaj za 15 minuta." }, 429);
    const { password } = await body(c, z.object({ password: z.string().max(200) }));
    if (!auth.enabled) return c.json({ ok: true });
    if (!auth.checkPassword(password)) {
      auth.recordFailure(ip);
      await audit(db, "user", "auth.login_failed", { type: "auth" }, { ip });
      return c.json({ error: "Pogrešna lozinka" }, 401);
    }
    auth.setSession(c);
    await audit(db, "user", "auth.login", { type: "auth" }, { ip });
    return c.json({ ok: true });
  });
  app.post("/api/auth/logout", (c) => {
    auth.clearSession(c);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- overview
  app.get("/api/overview", async (c) => {
    const today = localDate(tz);
    const [plan, todayTasks, agentTasks, pendingApprovals, budget, stats, activeGoals, recentRuns, unread, stopped, lesson, checkin] = await Promise.all([
      db.select().from(dailyPlans).where(eq(dailyPlans.date, today)).limit(1),
      db.select().from(tasks).where(and(eq(tasks.kind, "user"), eq(tasks.scheduledFor, today))).orderBy(asc(tasks.createdAt)),
      db.select().from(tasks).where(and(eq(tasks.kind, "agent"), inArray(tasks.status, ["assigned", "in_progress", "in_review", "awaiting_approval", "blocked"]))).orderBy(desc(tasks.updatedAt)).limit(10),
      db.select().from(approvals).where(eq(approvals.status, "pending")).orderBy(desc(approvals.createdAt)),
      ctx.llm.budgetStatus(),
      productivityStats(ctx, 7),
      db.select().from(goals).where(eq(goals.status, "active")).orderBy(asc(goals.createdAt)),
      db.select().from(agentRuns).orderBy(desc(agentRuns.startedAt)).limit(8),
      db.select().from(notifications).where(isNull(notifications.readAt)).orderBy(desc(notifications.createdAt)).limit(10),
      isEmergencyStopped(db),
      db.select().from(lessons).where(eq(lessons.date, today)).limit(1),
      db.select().from(dailyLogs).where(eq(dailyLogs.date, today)).limit(1),
    ]);
    return c.json({
      today,
      plan: plan[0] ?? null,
      todayTasks,
      agentTasks,
      pendingApprovals,
      budget,
      stats,
      goals: activeGoals,
      recentRuns,
      notifications: unread,
      emergencyStop: stopped,
      lesson: lesson[0] ?? null,
      checkin: checkin[0] ?? null,
      llmMode: ctx.llm.isMock ? "mock" : "anthropic",
    });
  });

  // ---------------------------------------------------------------- tasks
  app.get("/api/tasks", async (c) => {
    const kind = c.req.query("kind");
    const rows = await db
      .select()
      .from(tasks)
      .where(and(kind === "agent" || kind === "user" ? eq(tasks.kind, kind) : undefined, notInArray(tasks.status, ["cancelled"]), gte(tasks.updatedAt, new Date(Date.now() - 30 * 86_400_000))))
      .orderBy(desc(tasks.updatedAt))
      .limit(300);
    return c.json(rows);
  });
  app.post("/api/tasks", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // The dashboard creates user tasks only; agent work is delegated through the Chief or "Run now".
    const { task } = await createTask(db, { ...raw, kind: "user" } as never, "user");
    return c.json(task, 201);
  });
  app.patch("/api/tasks/:id", async (c) => {
    const id = Uuid.parse(c.req.param("id"));
    return c.json(await updateTask(db, id, await c.req.json().catch(() => ({})), "user"));
  });
  app.post("/api/tasks/:id/status", async (c) => {
    const id = Uuid.parse(c.req.param("id"));
    const { status } = await body(c, z.object({ status: z.enum(TASK_STATUSES) }));
    const task = await setTaskStatus(db, id, status, "user");
    if (status === "assigned") ctx.kickRunner?.();
    return c.json(task);
  });

  // ---------------------------------------------------------------- plan / briefing
  app.get("/api/plans", async (c) => c.json(await db.select().from(dailyPlans).orderBy(desc(dailyPlans.date)).limit(14)));
  app.post("/api/plans/generate", async (c) => {
    const today = localDate(tz);
    const { task } = await createTask(
      db,
      { kind: "agent", agentId: "chief", handler: "chief.morning_briefing", title: `Briefing (ručno) ${today}`, input: { date: today, force: true }, priority: "urgent", acceptanceCriteria: ["Plan staje u raspoloživo vrijeme"], timeoutSeconds: 300 },
      "user",
    );
    ctx.kickRunner?.();
    return c.json({ taskId: task.id }, 202);
  });

  // ---------------------------------------------------------------- chat
  app.get("/api/chat", async (c) => c.json((await db.select().from(chatMessages).orderBy(desc(chatMessages.createdAt)).limit(60)).reverse()));
  app.post("/api/chat", async (c) => {
    const { message } = await body(c, z.object({ message: z.string().min(1).max(4000) }));
    return c.json(await chatWithChief(ctx, message, "dashboard"));
  });

  // ---------------------------------------------------------------- learning
  app.get("/api/learning", async (c) => {
    const today = localDate(tz);
    const [roadmaps, todayLesson, recentLessons, cards, journal] = await Promise.all([
      db.select().from(learningRoadmaps).where(ne(learningRoadmaps.status, "archived")).orderBy(desc(learningRoadmaps.createdAt)),
      db.select().from(lessons).where(eq(lessons.date, today)).limit(1),
      db.select().from(lessons).orderBy(desc(lessons.date)).limit(10),
      dueCards(ctx, 20),
      db.select().from(learningJournal).orderBy(desc(learningJournal.date), desc(learningJournal.createdAt)).limit(30),
    ]);
    return c.json({ roadmaps, lesson: todayLesson[0] ?? null, recentLessons, dueCards: cards, journal });
  });
  app.post("/api/learning/roadmaps", async (c) => {
    const input = await body(c, z.object({ skill: z.string().min(2).max(120), goal: z.string().max(500).optional(), hoursPerWeek: z.number().min(1).max(60).optional() }));
    const { task } = await createTask(
      db,
      {
        kind: "agent",
        agentId: "learning",
        handler: "learning.create_roadmap",
        title: `Roadmap: ${input.skill}`,
        input,
        priority: "high",
        expectedResult: "Learning roadmap sa praktičnim koracima",
        acceptanceCriteria: ["4–8 koraka", "Svaki korak ima praktičan rezultat za portfolio", "Postoji tržišno opravdanje"],
        timeoutSeconds: 300,
      },
      "user",
    );
    ctx.kickRunner?.();
    return c.json({ taskId: task.id }, 202);
  });
  app.post("/api/learning/roadmaps/:id/advance", async (c) => c.json(await advanceRoadmap(ctx, Uuid.parse(c.req.param("id")))));
  app.post("/api/learning/lessons/:id/complete", async (c) => {
    const { minutes } = await body(c, z.object({ minutes: z.number().int().min(1).max(600).optional() }));
    return c.json(await completeLesson(ctx, Uuid.parse(c.req.param("id")), minutes));
  });
  app.post("/api/learning/reviews/:id", async (c) => {
    const { quality } = await body(c, z.object({ quality: z.number().int().min(0).max(5) }));
    return c.json(await reviewCard(ctx, Uuid.parse(c.req.param("id")), quality));
  });
  app.post("/api/learning/journal", async (c) => {
    const input = await body(c, z.object({ topic: z.string().min(2).max(200), summary: z.string().max(4000).optional(), minutes: z.number().int().min(1).max(600).optional() }));
    const [row] = await db.insert(learningJournal).values({ ...input, date: localDate(tz), source: "self" }).returning();
    return c.json(row, 201);
  });

  // ---------------------------------------------------------------- check-in
  app.get("/api/checkin", async (c) => {
    const date = c.req.query("date") ?? localDate(tz);
    const log = (await db.select().from(dailyLogs).where(eq(dailyLogs.date, date)).limit(1))[0] ?? null;
    const history = await db.select().from(dailyLogs).where(gte(dailyLogs.date, addDays(localDate(tz), -13))).orderBy(desc(dailyLogs.date));
    return c.json({ date, questions: CHECKIN_QUESTIONS, log, history });
  });
  app.post("/api/checkin", async (c) => c.json(await submitCheckinForm(ctx, await body(c, CheckinFormSchema))));

  // ---------------------------------------------------------------- goals
  const GoalSchema = z.object({
    title: z.string().min(2).max(200),
    description: z.string().max(2000).optional(),
    horizon: z.enum(["day", "week", "month", "quarter", "year", "long_term"]),
    category: z.enum(["employment", "freelance", "product", "learning", "income", "habit", "other"]).default("other"),
    metric: z.string().max(100).optional(),
    targetValue: z.number().optional(),
    currentValue: z.number().optional(),
    unit: z.string().max(40).optional(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    status: z.enum(["active", "achieved", "paused", "dropped"]).optional(),
  });
  app.get("/api/goals", async (c) => c.json(await db.select().from(goals).orderBy(asc(goals.createdAt))));
  app.post("/api/goals", async (c) => {
    const [row] = await db.insert(goals).values(await body(c, GoalSchema)).returning();
    await audit(db, "user", "goal.create", { type: "goal", id: row!.id });
    return c.json(row, 201);
  });
  app.patch("/api/goals/:id", async (c) => {
    const id = Uuid.parse(c.req.param("id"));
    const [row] = await db.update(goals).set({ ...(await body(c, GoalSchema.partial())), updatedAt: new Date() }).where(eq(goals.id, id)).returning();
    if (!row) throw new ValidationError("Goal not found.");
    await audit(db, "user", "goal.update", { type: "goal", id });
    return c.json(row);
  });

  // ---------------------------------------------------------------- approvals
  app.get("/api/approvals", async (c) => c.json(await db.select().from(approvals).orderBy(desc(approvals.createdAt)).limit(100)));
  app.post("/api/approvals/:id/approve", async (c) => {
    const opts = await body(c, z.object({ note: z.string().max(1000).optional(), confirmation: z.string().max(40).optional() }));
    return c.json(await approve(ctx, Uuid.parse(c.req.param("id")), opts));
  });
  app.post("/api/approvals/:id/reject", async (c) => {
    const { note } = await body(c, z.object({ note: z.string().max(1000).optional() }));
    return c.json(await reject(ctx, Uuid.parse(c.req.param("id")), note));
  });

  // ---------------------------------------------------------------- agents & system
  app.get("/api/agents", async (c) => {
    const rows = await db.select().from(agents);
    const runs = await db.select().from(agentRuns).orderBy(desc(agentRuns.startedAt)).limit(50);
    const budget = await ctx.llm.budgetStatus();
    return c.json({
      agents: AGENT_IDS.map((id) => {
        const def = AGENT_DEFINITIONS[id];
        const row = rows.find((r) => r.id === id);
        return {
          id,
          code: def.code,
          name: def.name,
          role: def.role,
          phase: def.phase,
          status: row?.status ?? "disabled",
          dailyBudgetUsd: row?.dailyBudgetUsd ?? def.dailyBudgetUsd,
          spentTodayUsd: budget.todayByAgent[id] ?? 0,
          allowedActions: def.allowedActions,
          memoryScopes: def.memoryScopes,
          responsibilities: def.responsibilities,
          successCriteria: def.successCriteria,
        };
      }),
      runs,
      handlers: listHandlers(),
    });
  });
  app.post("/api/agents/:id/:action{pause|resume}", async (c) => {
    const id = z.enum(AGENT_IDS).parse(c.req.param("id"));
    const action = c.req.param("action");
    const def = AGENT_DEFINITIONS[id];
    if (action === "resume" && def.phase > 1) throw new ValidationError(`${def.name} je planiran za fazu ${def.phase} i još nije implementiran.`);
    await db.update(agents).set({ status: action === "pause" ? "paused" : "active", updatedAt: new Date() }).where(eq(agents.id, id));
    await audit(db, "user", `agent.${action}`, { type: "agent", id });
    if (action === "resume") ctx.kickRunner?.();
    return c.json({ ok: true });
  });
  app.post("/api/system/emergency-stop", async (c) => {
    const { active } = await body(c, z.object({ active: z.boolean() }));
    await setSetting(db, "emergency_stop", active);
    await audit(db, "user", active ? "emergency_stop.on" : "emergency_stop.off", { type: "system" }, { via: "dashboard" });
    if (!active) ctx.kickRunner?.();
    return c.json({ emergencyStop: active });
  });
  app.post("/api/system/jobs/:id/run", async (c) => {
    const id = z.enum(JOB_IDS as [JobId, ...JobId[]]).parse(c.req.param("id"));
    if (!scheduler) throw new NonRetryableError("Scheduler nije aktivan (WORKER_ENABLED=false).");
    return c.json({ taskId: await scheduler.trigger(id) }, 202);
  });

  // ---------------------------------------------------------------- settings
  app.get("/api/settings", async (c) => {
    const [schedule, budget, profile] = await Promise.all([getSchedule(db), getBudgetSettings(db, config.MONTHLY_BUDGET_USD), db.select().from(userProfile).limit(1)]);
    return c.json({ schedule, nextRuns: scheduler?.nextRuns() ?? {}, budget, profile: profile[0] ?? null, system: describeConfig(config), level3Confirmation: LEVEL3_CONFIRMATION });
  });
  app.put("/api/settings/schedule", async (c) => {
    const schedule = await body(c, ScheduleSchema);
    for (const key of Object.keys(schedule)) if (!JOB_IDS.includes(key as JobId)) throw new ValidationError(`Unknown job: ${key}`);
    await setSetting(db, "schedule", schedule);
    await scheduler?.reload();
    await audit(db, "user", "settings.schedule", { type: "settings" }, schedule);
    return c.json({ ok: true, nextRuns: scheduler?.nextRuns() ?? {} });
  });
  app.put("/api/settings/budget", async (c) => {
    const budget = await body(c, BudgetSettingsSchema);
    await setSetting(db, "budget", budget);
    await audit(db, "user", "settings.budget", { type: "settings" }, budget);
    return c.json({ ok: true });
  });
  app.put("/api/settings/agents/:id/budget", async (c) => {
    const id = z.enum(AGENT_IDS).parse(c.req.param("id"));
    const { dailyBudgetUsd } = await body(c, z.object({ dailyBudgetUsd: z.number().min(0).max(10) }));
    await db.update(agents).set({ dailyBudgetUsd, updatedAt: new Date() }).where(eq(agents.id, id));
    await audit(db, "user", "settings.agent_budget", { type: "agent", id }, { dailyBudgetUsd });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- notifications, memory, decisions, audit
  app.get("/api/notifications", async (c) => c.json(await db.select().from(notifications).orderBy(desc(notifications.createdAt)).limit(100)));
  app.post("/api/notifications/read-all", async (c) => {
    await db.update(notifications).set({ readAt: new Date() }).where(isNull(notifications.readAt));
    return c.json({ ok: true });
  });
  app.get("/api/memories", async (c) => c.json(await db.select().from(memories).orderBy(desc(memories.updatedAt)).limit(200)));
  app.post("/api/memories", async (c) => {
    const input = await body(c, z.object({ kind: z.enum(["long_term", "short_term", "preference", "verified_fact", "assumption"]), content: z.string().min(2).max(1000), confidence: z.number().min(0).max(1).optional() }));
    const [row] = await db.insert(memories).values({ ...input, source: "dashboard", createdBy: "user" }).returning();
    return c.json(row, 201);
  });
  app.get("/api/decisions", async (c) => c.json(await db.select().from(decisions).orderBy(desc(decisions.createdAt)).limit(100)));
  app.get("/api/audit", async (c) => c.json(await db.select().from(auditLog).orderBy(desc(auditLog.createdAt)).limit(200)));
  app.get("/api/analytics", async (c) => {
    const days = Math.min(90, Math.max(7, Number(c.req.query("days") ?? 30)));
    const from = addDays(localDate(tz), -(days - 1));
    const [logs, spend, stats] = await Promise.all([
      db.select().from(dailyLogs).where(gte(dailyLogs.date, from)).orderBy(asc(dailyLogs.date)),
      db
        .select({ day: sql<string>`to_char(${apiUsage.createdAt} at time zone ${tz}, 'YYYY-MM-DD')`, costUsd: sql<number>`sum(${apiUsage.costUsd})` })
        .from(apiUsage)
        .where(and(gte(apiUsage.createdAt, new Date(`${from}T00:00:00Z`)), eq(apiUsage.isMock, false)))
        .groupBy(sql`1`)
        .orderBy(sql`1`),
      productivityStats(ctx, days),
    ]);
    return c.json({ days, logs, spend: spend.map((s) => ({ day: s.day, costUsd: Number(s.costUsd) })), stats });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  // ---------------------------------------------------------------- static dashboard (SPA)
  if (config.SERVE_WEB && existsSync(path.join(WEB_DIST, "index.html"))) {
    const indexHtml = readFileSync(path.join(WEB_DIST, "index.html"), "utf8");
    app.get("*", async (c) => {
      const rel = decodeURIComponent(c.req.path).replace(/^\/+/, "");
      const file = path.resolve(WEB_DIST, rel);
      if (rel && file.startsWith(WEB_DIST) && existsSync(file) && !file.endsWith(path.sep)) {
        try {
          const data = readFileSync(file);
          return c.body(data, 200, { "content-type": contentType(file), "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache" });
        } catch {
          /* directory or unreadable → SPA fallback */
        }
      }
      // Never cache the shell: asset names change on every build.
      return c.html(indexHtml, 200, { "cache-control": "no-cache" });
    });
  }

  return app;
}

function contentType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return (
    { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2" }[ext] ??
    "application/octet-stream"
  );
}
