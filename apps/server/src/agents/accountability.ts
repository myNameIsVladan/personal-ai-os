/**
 * AGENT 06 — Accountability & Productivity.
 * Check-in and nudges are deterministic (no LLM spend). Results are never invented: a missing answer is "no data".
 */
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { CHECKIN_QUESTIONS, conversationState, dailyLogs, dailyPlans, learningJournal, lessons, tasks } from "../db/schema.js";
import { ValidationError } from "../lib/errors.js";
import { addDays, localDate, parseDuration } from "../lib/time.js";
import type { HandlerResult } from "../orchestration/runner.js";
import type { TaskRow } from "../orchestration/tasks.js";
import { audit } from "../security/audit.js";
import { sanitizeText } from "../security/untrusted.js";

const CHECKIN_KEY = "checkin";
interface CheckinState {
  date: string;
  index: number;
  answers: string[];
}

async function getState(ctx: AppContext): Promise<CheckinState | null> {
  const row = (await ctx.db.select().from(conversationState).where(eq(conversationState.key, CHECKIN_KEY)).limit(1))[0];
  return row ? (row.value as unknown as CheckinState) : null;
}

async function setState(ctx: AppContext, state: CheckinState | null) {
  if (!state) {
    await ctx.db.delete(conversationState).where(eq(conversationState.key, CHECKIN_KEY));
    return;
  }
  await ctx.db
    .insert(conversationState)
    .values({ key: CHECKIN_KEY, value: state as unknown as Record<string, unknown> })
    .onConflictDoUpdate({ target: conversationState.key, set: { value: state as unknown as Record<string, unknown>, updatedAt: new Date() } });
}

export async function isCheckinActive(ctx: AppContext): Promise<boolean> {
  return (await getState(ctx)) !== null;
}

function questionText(i: number): string {
  return `(${i + 1}/${CHECKIN_QUESTIONS.length}) ${CHECKIN_QUESTIONS[i]}`;
}

/** Starts the evening check-in conversation (Telegram). Idempotent per day. */
export async function startCheckinHandler(ctx: AppContext, task: TaskRow): Promise<HandlerResult> {
  const date = typeof task.input.date === "string" ? task.input.date : localDate(ctx.config.TIMEZONE);
  const log = (await ctx.db.select().from(dailyLogs).where(eq(dailyLogs.date, date)).limit(1))[0];
  if (log?.status === "completed") return { summary: `Check-in za ${date} je već završen.`, skipReview: true };
  await ctx.db
    .insert(dailyLogs)
    .values({ date, status: "in_progress", source: "telegram" })
    .onConflictDoUpdate({ target: dailyLogs.date, set: { status: "in_progress", updatedAt: new Date() } });
  await setState(ctx, { date, index: 0, answers: log?.answers ?? [] });
  await ctx.notifier.notify({
    title: "Večernji check-in",
    body: `Kratko, 6 pitanja. Odgovaraj slobodno, a "preskoči" ako nemaš odgovor.\n\n${questionText(0)}`,
    level: "action",
    push: true,
    dedupKey: `checkin:${date}`,
  });
  return { summary: `Check-in za ${date} pokrenut${ctx.notifier.canPush ? " (poslat na Telegram)" : " (Telegram nije povezan — odgovori u dashboardu)"}.`, skipReview: true };
}

/** Handles one answer in an active check-in. Returns the bot reply, or null if no check-in is active. */
export async function answerCheckin(ctx: AppContext, text: string, source: "telegram" | "dashboard" = "telegram"): Promise<string | null> {
  const state = await getState(ctx);
  if (!state) return null;
  const clean = sanitizeText(text.trim(), 2000);
  const answer = /^(preskoči|preskoci|skip|-)$/i.test(clean) ? "" : clean;
  state.answers[state.index] = answer;
  state.index += 1;

  if (state.index < CHECKIN_QUESTIONS.length) {
    await setState(ctx, state);
    await ctx.db.update(dailyLogs).set({ answers: state.answers, updatedAt: new Date() }).where(eq(dailyLogs.date, state.date));
    return questionText(state.index);
  }
  await setState(ctx, null);
  const log = await recordCheckin(ctx, state.date, state.answers, source);
  return checkinSummary(log.minutesWorked, state.answers);
}

export const CheckinFormSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  answers: z.array(z.string().max(2000)).length(CHECKIN_QUESTIONS.length),
});

/** Dashboard form submission (all six answers at once). */
export async function submitCheckinForm(ctx: AppContext, raw: unknown) {
  const parsed = CheckinFormSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError("Neispravan check-in.");
  const state = await getState(ctx);
  if (state?.date === parsed.data.date) await setState(ctx, null);
  return recordCheckin(ctx, parsed.data.date, parsed.data.answers.map((a) => sanitizeText(a.trim(), 2000)), "dashboard");
}

async function recordCheckin(ctx: AppContext, date: string, answers: string[], source: "telegram" | "dashboard") {
  const val = (i: number) => (answers[i] && answers[i]!.length > 0 ? answers[i]! : null);
  const minutes = val(2) ? parseDuration(val(2)!) : null;
  const allEmpty = answers.every((a) => !a);
  const values = {
    date,
    status: allEmpty ? ("no_data" as const) : ("completed" as const),
    completed: val(0),
    learned: val(1),
    minutesWorked: minutes,
    obstacles: val(3),
    outreach: val(4),
    continueTomorrow: val(5),
    answers,
    source,
  };
  const [log] = await ctx.db
    .insert(dailyLogs)
    .values(values)
    .onConflictDoUpdate({ target: dailyLogs.date, set: { ...values, updatedAt: new Date() } })
    .returning();
  if (values.learned && !/^(ništa|nista|nisam)/i.test(values.learned)) {
    await ctx.db.insert(learningJournal).values({ date, topic: values.learned.slice(0, 200), summary: values.learned, source: "checkin" });
  }
  await audit(ctx.db, "accountability", "checkin.record", { type: "daily_log", id: date }, { status: values.status, minutes, source });
  return log!;
}

function checkinSummary(minutes: number | null, answers: string[]): string {
  const answered = answers.filter(Boolean).length;
  const time = minutes != null ? `${Math.floor(minutes / 60)}h ${minutes % 60}min rada` : "vrijeme rada nije navedeno";
  return `Hvala! Zabilježio sam ${answered}/${CHECKIN_QUESTIONS.length} odgovora (${time}). Chief Manager će ih iskoristiti za sjutrašnji plan. Laku noć! 🌙`;
}

// ---------------------------------------------------------------------------
// Nudges (deterministic templates — no LLM cost)
// ---------------------------------------------------------------------------
export async function middayCheckpointHandler(ctx: AppContext): Promise<HandlerResult> {
  const today = localDate(ctx.config.TIMEZONE);
  const open = await ctx.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.scheduledFor, today), eq(tasks.kind, "user"), inArray(tasks.status, ["planned", "backlog", "in_progress"])))
    .limit(5);
  const done = await ctx.db.select({ n: sql<number>`count(*)` }).from(tasks).where(and(eq(tasks.scheduledFor, today), eq(tasks.status, "completed")));
  const body = open.length
    ? `Prvi blok je pri kraju. Završeno danas: ${Number(done[0]?.n ?? 0)}.\nJoš otvoreno:\n${open.map((t) => `• ${t.title}`).join("\n")}\n\nOznači završeno u dashboardu ili napiši /done. Uživaj u treningu! 💪`
    : `Prvi blok je pri kraju. Nema otvorenih zadataka za danas — odlično. Uživaj u treningu! 💪`;
  await ctx.notifier.notify({ title: "Presjek prvog bloka", body, push: true, dedupKey: `midday:${today}` });
  return { summary: "Poslat presjek prvog bloka.", skipReview: true };
}

export async function afternoonFocusHandler(ctx: AppContext): Promise<HandlerResult> {
  const today = localDate(ctx.config.TIMEZONE);
  const plan = (await ctx.db.select().from(dailyPlans).where(eq(dailyPlans.date, today)).limit(1))[0];
  const open = await ctx.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.scheduledFor, today), eq(tasks.kind, "user"), inArray(tasks.status, ["planned", "backlog", "in_progress"])))
    .limit(5);
  const lesson = (await ctx.db.select().from(lessons).where(eq(lessons.date, today)).limit(1))[0];
  const lines = [
    plan ? `Glavni cilj dana: ${plan.mainGoal}` : "Danas nema generisanog plana.",
    open.length ? `Fokus za drugi blok:\n${open.slice(0, 3).map((t) => `• ${t.title}`).join("\n")}` : "Svi planirani zadaci su završeni — iskoristi blok za projekat ili učenje.",
    lesson && lesson.status !== "completed" ? `📚 Lekcija čeka: ${lesson.title}` : "",
  ].filter(Boolean);
  await ctx.notifier.notify({ title: "Drugi radni blok počinje", body: lines.join("\n\n"), push: true, dedupKey: `afternoon:${today}` });
  return { summary: "Poslat fokus za drugi blok.", skipReview: true };
}

// ---------------------------------------------------------------------------
// Maintenance & stats
// ---------------------------------------------------------------------------
/** Marks past days without answers as `no_data` (never invents results). */
export async function finalizeMissingCheckins(ctx: AppContext): Promise<number> {
  const today = localDate(ctx.config.TIMEZONE);
  const yesterday = addDays(today, -1);
  await ctx.db.insert(dailyLogs).values({ date: yesterday, status: "no_data" }).onConflictDoNothing();
  const stale = await ctx.db.select().from(dailyLogs).where(and(lt(dailyLogs.date, today), inArray(dailyLogs.status, ["pending", "in_progress"])));
  for (const log of stale) {
    const hasAny = log.answers.some(Boolean);
    if (hasAny) await recordCheckin(ctx, log.date, [...log.answers, ...Array(CHECKIN_QUESTIONS.length).fill("")].slice(0, CHECKIN_QUESTIONS.length), log.source ?? "telegram");
    else await ctx.db.update(dailyLogs).set({ status: "no_data", updatedAt: new Date() }).where(eq(dailyLogs.id, log.id));
  }
  const state = await getState(ctx);
  if (state && state.date < today) await setState(ctx, null);
  return stale.length;
}

export interface ProductivityStats {
  days: number;
  checkins: number;
  noDataDays: number;
  minutesWorked: number;
  tasksCompleted: number;
  lessonsCompleted: number;
  outreachDays: number;
  /** Consecutive days (ending yesterday or today) with a completed check-in or a completed task. */
  streak: number;
}

export async function productivityStats(ctx: AppContext, days = 7): Promise<ProductivityStats> {
  const tz = ctx.config.TIMEZONE;
  const today = localDate(tz);
  const from = addDays(today, -(days - 1));
  const logs = await ctx.db.select().from(dailyLogs).where(gte(dailyLogs.date, from)).orderBy(desc(dailyLogs.date));
  const completedTasks = await ctx.db
    .select({ completedAt: tasks.completedAt })
    .from(tasks)
    .where(and(eq(tasks.status, "completed"), eq(tasks.kind, "user"), gte(tasks.completedAt, new Date(`${from}T00:00:00Z`))));
  const doneLessons = await ctx.db.select({ n: sql<number>`count(*)` }).from(lessons).where(and(eq(lessons.status, "completed"), gte(lessons.date, from)));

  const activeDays = new Set<string>();
  for (const l of logs) if (l.status === "completed") activeDays.add(l.date);
  for (const t of completedTasks) if (t.completedAt) activeDays.add(localDate(tz, t.completedAt));
  let streak = 0;
  let cursor = activeDays.has(today) ? today : addDays(today, -1);
  while (activeDays.has(cursor)) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }
  return {
    days,
    checkins: logs.filter((l) => l.status === "completed").length,
    noDataDays: logs.filter((l) => l.status === "no_data").length,
    minutesWorked: logs.reduce((a, l) => a + (l.minutesWorked ?? 0), 0),
    tasksCompleted: completedTasks.length,
    lessonsCompleted: Number(doneLessons[0]?.n ?? 0),
    outreachDays: logs.filter((l) => l.outreach && !/^(ne|nisam|nijesam|ništa|nista)\b/i.test(l.outreach)).length,
    streak,
  };
}
