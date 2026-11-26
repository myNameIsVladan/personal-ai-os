/** AGENT 01 — Learning & Mentor: roadmaps, daily lessons, quizzes, spaced repetition, learning journal. */
import { and, asc, eq, lte } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { learningJournal, learningReviews, learningRoadmaps, lessons, skills, type RoadmapStep } from "../db/schema.js";
import { ValidationError } from "../lib/errors.js";
import { localDate } from "../lib/time.js";
import type { HandlerResult, RunInfo } from "../orchestration/runner.js";
import type { TaskRow } from "../orchestration/tasks.js";
import { audit } from "../security/audit.js";
import { buildContext } from "./context-builder.js";
import { getAgent } from "./definitions.js";

// ---------------------------------------------------------------------------
// Spaced repetition (SM-2)
// ---------------------------------------------------------------------------
export interface CardState {
  easiness: number;
  intervalDays: number;
  repetitions: number;
}

/** quality: 0 (blackout) … 5 (perfect). Returns the next state and due date. */
export function sm2(card: CardState, quality: number, now: Date = new Date()): CardState & { dueAt: Date } {
  const q = Math.max(0, Math.min(5, Math.round(quality)));
  let { easiness, intervalDays, repetitions } = card;
  if (q < 3) {
    repetitions = 0;
    intervalDays = 1;
  } else {
    repetitions += 1;
    intervalDays = repetitions === 1 ? 1 : repetitions === 2 ? 6 : Math.round(intervalDays * easiness);
  }
  easiness = Math.max(1.3, easiness + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  const dueAt = new Date(now.getTime() + intervalDays * 86_400_000);
  return { easiness: Math.round(easiness * 100) / 100, intervalDays, repetitions, dueAt };
}

export async function reviewCard(ctx: AppContext, id: string, quality: number) {
  const card = (await ctx.db.select().from(learningReviews).where(eq(learningReviews.id, id)).limit(1))[0];
  if (!card) throw new ValidationError("Card not found.");
  const next = sm2(card, quality);
  const [row] = await ctx.db
    .update(learningReviews)
    .set({ ...next, lastReviewedAt: new Date() })
    .where(eq(learningReviews.id, id))
    .returning();
  return row!;
}

export async function dueCards(ctx: AppContext, limit = 20) {
  return ctx.db.select().from(learningReviews).where(lte(learningReviews.dueAt, new Date())).orderBy(asc(learningReviews.dueAt)).limit(limit);
}

// ---------------------------------------------------------------------------
// Roadmap
// ---------------------------------------------------------------------------
export const RoadmapOutput = z.object({
  title: z.string(),
  goal: z.string(),
  justification: z.string().describe("Practical / market justification for learning this skill now"),
  currentLevelAssessment: z.string(),
  steps: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      resources: z.array(z.object({ title: z.string(), url: z.string().describe("Exact URL or empty string if unsure") })),
      estimatedHours: z.number(),
      practicalProject: z.string().describe("Concrete portfolio-worthy output of this step"),
    }),
  ),
});

export const RoadmapInput = z.object({
  skill: z.string().min(2).max(120),
  goal: z.string().max(500).optional(),
  hoursPerWeek: z.number().min(1).max(60).optional(),
  reviewFeedback: z.string().optional(),
});

export async function createRoadmapHandler(ctx: AppContext, task: TaskRow, run: RunInfo): Promise<HandlerResult> {
  const input = RoadmapInput.parse(task.input);
  const context = await buildContext(ctx, "learning", ["profile", "skills", "goals", "learning", "projects"]);
  const { output, isMock } = await ctx.llm.call({
    agentId: "learning",
    tier: "standard",
    runId: run.id,
    system: getAgent("learning").systemPrompt,
    schema: RoadmapOutput,
    messages: [
      {
        role: "user",
        content: `${context.text}\n\n# Zadatak\nNapravi learning roadmap za vještinu: "${input.skill}".\nCilj: ${input.goal ?? "tržišno relevantna primjena (posao, freelance, sopstveni proizvod)"}.\nRaspoloživo vrijeme za ovu vještinu: ${input.hoursPerWeek ?? 8}h sedmično.\n4–8 koraka, svaki sa praktičnim rezultatom za portfolio.${input.reviewFeedback ? `\n\nPrethodna verzija je odbijena na reviewu. Ispravi: ${input.reviewFeedback}` : ""}\n\nAcceptance criteria:\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
      },
    ],
    mock: () => mockRoadmap(input.skill),
  });

  const steps: RoadmapStep[] = output.steps.slice(0, 10).map((s, i) => ({
    order: i,
    title: s.title,
    description: s.description,
    resources: s.resources.map((r) => ({ title: r.title, url: r.url || undefined })),
    estimatedHours: s.estimatedHours,
    practicalProject: s.practicalProject,
    status: "todo",
  }));
  if (steps.length === 0) throw new Error("Roadmap has no steps.");

  const skillRow = (
    await ctx.db
      .insert(skills)
      .values({ name: input.skill, marketJustification: output.justification })
      .onConflictDoUpdate({ target: skills.name, set: { marketJustification: output.justification, updatedAt: new Date() } })
      .returning()
  )[0]!;

  const existingId = typeof task.result?.roadmapId === "string" ? task.result.roadmapId : null;
  const values = { skillId: skillRow.id, title: `${isMock ? "[MOCK] " : ""}${output.title}`, goal: output.goal, justification: output.justification, steps, currentStep: 0, createdBy: "learning" as const };
  const roadmap = existingId
    ? (await ctx.db.update(learningRoadmaps).set({ ...values, updatedAt: new Date() }).where(eq(learningRoadmaps.id, existingId)).returning())[0]!
    : (await ctx.db.insert(learningRoadmaps).values(values).returning())[0]!;
  await audit(ctx.db, "learning", "roadmap.create", { type: "roadmap", id: roadmap.id }, { skill: input.skill, steps: steps.length });

  return {
    summary: `Roadmap "${roadmap.title}" (${steps.length} koraka, ~${steps.reduce((a, s) => a + s.estimatedHours, 0)}h). Procjena nivoa: ${output.currentLevelAssessment}`,
    result: { roadmapId: roadmap.id, steps: steps.map((s) => s.title), justification: output.justification },
  };
}

// ---------------------------------------------------------------------------
// Daily lesson
// ---------------------------------------------------------------------------
export const LessonOutput = z.object({
  title: z.string(),
  content: z.string().describe("Markdown: short explanation + worked example, fits in ≤ 60 min with the exercise"),
  exercise: z.string().describe("One practical exercise with clear done-criteria"),
  quiz: z.array(z.object({ question: z.string(), options: z.array(z.string()), answer: z.string(), explanation: z.string() })),
  reviewCards: z.array(z.object({ prompt: z.string(), answer: z.string() })),
});

export async function prepareLessonHandler(ctx: AppContext, task: TaskRow, run: RunInfo): Promise<HandlerResult> {
  const date = typeof task.input.date === "string" ? task.input.date : localDate(ctx.config.TIMEZONE);
  const feedback = typeof task.input.reviewFeedback === "string" ? task.input.reviewFeedback : undefined;
  const roadmap = (await ctx.db.select().from(learningRoadmaps).where(eq(learningRoadmaps.status, "active")).orderBy(asc(learningRoadmaps.createdAt)).limit(1))[0];
  if (!roadmap) {
    return { summary: "Nema aktivnog learning roadmap-a — lekcija nije pripremljena (bez trošenja API-ja).", skipReview: true, result: { skipped: "no_roadmap" } };
  }
  const existing = (await ctx.db.select().from(lessons).where(eq(lessons.date, date)).limit(1))[0];
  if (existing && !feedback) return { summary: `Lekcija za ${date} već postoji: ${existing.title}`, skipReview: true, result: { lessonId: existing.id } };

  const step = roadmap.steps[roadmap.currentStep];
  if (!step) return { summary: `Roadmap "${roadmap.title}" je završen.`, skipReview: true };
  const previous = await ctx.db.select({ title: lessons.title }).from(lessons).where(eq(lessons.roadmapId, roadmap.id)).limit(20);
  const context = await buildContext(ctx, "learning", ["profile", "skills", "learning"]);

  const { output, isMock } = await ctx.llm.call({
    agentId: "learning",
    tier: "standard",
    runId: run.id,
    system: getAgent("learning").systemPrompt,
    schema: LessonOutput,
    messages: [
      {
        role: "user",
        content: `${context.text}\n\n# Zadatak\nPripremi današnju lekciju (${date}).\nRoadmap: ${roadmap.title}\nTrenutni korak ${roadmap.currentStep + 1}/${roadmap.steps.length}: ${step.title} — ${step.description}\nPraktični rezultat koraka: ${step.practicalProject ?? "-"}\nVeć pređene lekcije u ovom roadmap-u: ${previous.map((p) => p.title).join("; ") || "nijedna"}\nNapravi: objašnjenje + primjer, jednu vježbu, 3–5 pitanja za kviz i 2–4 kartice za ponavljanje.${feedback ? `\n\nPrethodna verzija je odbijena na reviewu. Ispravi: ${feedback}` : ""}`,
      },
    ],
    mock: () => mockLesson(step.title),
  });

  const values = {
    date,
    roadmapId: roadmap.id,
    stepOrder: roadmap.currentStep,
    title: `${isMock ? "[MOCK] " : ""}${output.title}`,
    content: output.content,
    exercise: output.exercise,
    quiz: output.quiz.slice(0, 6).map((q) => ({ question: q.question, options: q.options, answer: q.answer, explanation: q.explanation })),
    status: "planned" as const,
    isMock,
  };
  const lesson = existing
    ? (await ctx.db.update(lessons).set(values).where(eq(lessons.id, existing.id)).returning())[0]!
    : (await ctx.db.insert(lessons).values(values).returning())[0]!;
  if (existing) await ctx.db.delete(learningReviews).where(eq(learningReviews.lessonId, lesson.id));
  const cards = output.reviewCards.slice(0, 5);
  if (cards.length) {
    await ctx.db.insert(learningReviews).values(cards.map((c) => ({ skillId: roadmap.skillId, lessonId: lesson.id, prompt: c.prompt, answer: c.answer, dueAt: new Date(Date.now() + 86_400_000) })));
  }
  return { summary: `Lekcija "${lesson.title}" spremna (${values.quiz.length} pitanja, ${cards.length} kartica).`, result: { lessonId: lesson.id } };
}

export async function completeLesson(ctx: AppContext, id: string, minutes?: number) {
  const [lesson] = await ctx.db.update(lessons).set({ status: "completed" }).where(eq(lessons.id, id)).returning();
  if (!lesson) throw new ValidationError("Lesson not found.");
  await ctx.db.insert(learningJournal).values({ date: lesson.date, topic: lesson.title, summary: lesson.exercise, source: "lesson", minutes });
  await audit(ctx.db, "user", "lesson.complete", { type: "lesson", id });
  return lesson;
}

/** Marks the current roadmap step done and moves to the next one. */
export async function advanceRoadmap(ctx: AppContext, id: string) {
  const roadmap = (await ctx.db.select().from(learningRoadmaps).where(eq(learningRoadmaps.id, id)).limit(1))[0];
  if (!roadmap) throw new ValidationError("Roadmap not found.");
  const steps = roadmap.steps.map((s, i) => (i === roadmap.currentStep ? { ...s, status: "done" as const } : i === roadmap.currentStep + 1 ? { ...s, status: "in_progress" as const } : s));
  const next = Math.min(roadmap.currentStep + 1, steps.length);
  const [row] = await ctx.db
    .update(learningRoadmaps)
    .set({ steps, currentStep: next, status: next >= steps.length ? "completed" : roadmap.status, updatedAt: new Date() })
    .where(and(eq(learningRoadmaps.id, id)))
    .returning();
  if (roadmap.skillId) await ctx.db.update(skills).set({ lastPracticedAt: new Date(), updatedAt: new Date() }).where(eq(skills.id, roadmap.skillId));
  return row!;
}

// ---------------------------------------------------------------------------
// Mock generators (used only without an API key; clearly labelled)
// ---------------------------------------------------------------------------
function mockRoadmap(skill: string): z.input<typeof RoadmapOutput> {
  return {
    title: `Roadmap: ${skill}`,
    goal: `[MOCK] Praktična primjena vještine "${skill}" na portfolio projektu.`,
    justification: "[MOCK] Simulirana procjena — poveži ANTHROPIC_API_KEY za stvarnu analizu tržišta.",
    currentLevelAssessment: "[MOCK] Nivo nije procijenjen (simulacija).",
    steps: [1, 2, 3, 4].map((n) => ({
      title: `Korak ${n}: ${skill} — dio ${n}`,
      description: "[MOCK] Opis koraka.",
      resources: [{ title: "Zvanična dokumentacija", url: "" }],
      estimatedHours: 4,
      practicalProject: `[MOCK] Mini projekat ${n}`,
    })),
  };
}

function mockLesson(topic: string): z.input<typeof LessonOutput> {
  return {
    title: `Lekcija: ${topic}`,
    content: `> **[MOCK]** Simulirana lekcija — poveži ANTHROPIC_API_KEY za stvaran sadržaj.\n\n## ${topic}\nKratko objašnjenje i primjer.`,
    exercise: "[MOCK] Implementiraj mali primjer i napiši jedan test.",
    quiz: [
      { question: "[MOCK] Pitanje 1?", options: ["A", "B"], answer: "A", explanation: "Simulirano." },
      { question: "[MOCK] Pitanje 2?", options: [], answer: "Odgovor", explanation: "Simulirano." },
      { question: "[MOCK] Pitanje 3?", options: [], answer: "Odgovor", explanation: "Simulirano." },
    ],
    reviewCards: [
      { prompt: `[MOCK] Šta je ključna ideja: ${topic}?`, answer: "Simulirani odgovor." },
      { prompt: "[MOCK] Navedi jedan primjer primjene.", answer: "Simulirani odgovor." },
    ],
  };
}
