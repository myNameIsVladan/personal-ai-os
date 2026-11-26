/** AGENT 00 — Chief Manager: daily briefing, chat, delegation, quality review, decision log. */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { agents, chatMessages, dailyPlans, decisions, lessons, memories, tasks } from "../db/schema.js";
import { ValidationError, errorMessage } from "../lib/errors.js";
import { localDate } from "../lib/time.js";
import { hasHandler, type HandlerResult, type RunInfo } from "../orchestration/runner.js";
import { createTask, getTask, type TaskRow } from "../orchestration/tasks.js";
import { audit } from "../security/audit.js";
import { sanitizeText } from "../security/untrusted.js";
import { buildContext } from "./context-builder.js";
import { getAgent } from "./definitions.js";

// ---------------------------------------------------------------------------
// Morning briefing
// ---------------------------------------------------------------------------
export const BriefingOutput = z.object({
  mainGoal: z.string().describe("The single most valuable outcome for today"),
  topTasks: z
    .array(
      z.object({
        title: z.string(),
        why: z.string().describe("One sentence: why this matters for income / employability / learning"),
        estimatedMinutes: z.number(),
        block: z.enum(["morning", "evening"]).describe("morning = 11:00–14:30, evening = 17:00–21:30"),
        priority: z.enum(["urgent", "high", "medium"]),
      }),
    )
    .describe("Exactly three tasks"),
  learningPlan: z.string(),
  projectPlan: z.string(),
  opportunities: z.string().describe("Relevant clients / jobs / business opportunities, or that none are known yet"),
  marketHighlights: z.string().describe("Important market info, or that the Research agent is not active yet"),
  estimatedMinutes: z.number(),
  delegatable: z.array(z.object({ title: z.string(), agentId: z.enum(["learning", "accountability", "research", "client", "career", "project", "business", "execution"]) })),
  decisionNeeded: z.string().describe("A decision the user must make today, or empty string"),
  adjustmentNote: z.string().describe("How the plan was adapted to yesterday's check-in (no criticism), or empty string"),
});
export type Briefing = z.infer<typeof BriefingOutput>;

export async function morningBriefingHandler(ctx: AppContext, task: TaskRow, run: RunInfo): Promise<HandlerResult> {
  const date = typeof task.input.date === "string" ? task.input.date : localDate(ctx.config.TIMEZONE);
  const force = task.input.force === true;
  const existing = (await ctx.db.select().from(dailyPlans).where(eq(dailyPlans.date, date)).limit(1))[0];
  if (existing && !force) return { summary: `Plan za ${date} već postoji.`, skipReview: true, result: { planId: existing.id } };

  const context = await buildContext(ctx, "chief");
  const { output, isMock, model } = await ctx.llm.call({
    agentId: "chief",
    tier: "deep",
    priority: "critical",
    runId: run.id,
    system: getAgent("chief").systemPrompt,
    schema: BriefingOutput,
    messages: [
      {
        role: "user",
        content: `${context.text}\n\n# Zadatak\nPripremi jutarnji briefing za ${date}.\nRadni blokovi: 11:00–14:30 i 17:00–21:30 (ukupno ~7h; planiraj najviše ~5,5h fokusiranog rada, ostavi rezervu).\nTačno 3 najvažnija zadatka, svaki sa razlogom u jednoj rečenici. Ako nema dovoljno podataka (npr. nema ciljeva), prvi zadatak neka bude da se to riješi.\nAgenti koji su trenutno aktivni: chief, learning, accountability. Ostali agenti dolaze u kasnijim fazama — za njih ne predlaži delegiranje.`,
      },
    ],
    mock: () => mockBriefing(context.text),
  });

  const top = output.topTasks.slice(0, 3);
  const content = renderBriefing(date, output, isMock);
  const values = {
    date,
    mainGoal: output.mainGoal,
    topTasks: top.map((t) => ({ title: t.title, why: t.why, estimatedMinutes: t.estimatedMinutes, block: t.block })),
    learningPlan: output.learningPlan,
    projectPlan: output.projectPlan,
    opportunities: output.opportunities,
    marketHighlights: output.marketHighlights,
    estimatedMinutes: output.estimatedMinutes,
    delegatable: output.delegatable.filter((d) => d.agentId === "learning" || d.agentId === "accountability"),
    content,
    model,
    isMock,
  };
  const plan = existing
    ? (await ctx.db.update(dailyPlans).set(values).where(eq(dailyPlans.id, existing.id)).returning())[0]!
    : (await ctx.db.insert(dailyPlans).values(values).returning())[0]!;

  for (const [i, t] of top.entries()) {
    await createTask(
      ctx.db,
      {
        kind: "user",
        title: t.title,
        description: t.why,
        priority: t.priority,
        isUrgent: t.priority === "urgent",
        isImportant: true,
        status: "planned",
        scheduledFor: date,
        estimatedMinutes: Math.max(1, Math.min(600, Math.round(t.estimatedMinutes))),
        dedupKey: `plan:${date}:${i}`,
      },
      "chief",
    );
  }
  await ctx.db.insert(decisions).values({
    decidedBy: "chief",
    title: `Glavni cilj za ${date}`,
    decision: output.mainGoal,
    reasoning: top.map((t) => `${t.title}: ${t.why}`).join(" | "),
    relatedType: "daily_plan",
    relatedId: plan.id,
  });
  await ctx.db.update(lessons).set({ status: "delivered" }).where(and(eq(lessons.date, date), eq(lessons.status, "planned")));
  await ctx.notifier.notify({ title: `Plan za danas (${date})`, body: content, push: true, level: "info", relatedType: "daily_plan", relatedId: plan.id, dedupKey: force ? undefined : `briefing:${date}` });
  await audit(ctx.db, "chief", "briefing.create", { type: "daily_plan", id: plan.id }, { date, isMock });
  return { summary: `Briefing za ${date}: ${output.mainGoal}`, skipReview: true, result: { planId: plan.id } };
}

export function renderBriefing(date: string, b: Briefing, isMock: boolean): string {
  const h = Math.floor(b.estimatedMinutes / 60);
  const m = b.estimatedMinutes % 60;
  const lines = [
    isMock ? "⚠️ [MOCK] Simulirani plan — dodaj ANTHROPIC_API_KEY za stvarni plan.\n" : "",
    `🎯 Glavni cilj: ${b.mainGoal}`,
    "",
    "✅ Tri najvažnija zadatka:",
    ...b.topTasks.slice(0, 3).map((t, i) => `${i + 1}. ${t.title} (${t.estimatedMinutes} min, ${t.block === "morning" ? "1. blok" : "2. blok"})\n   ↳ ${t.why}`),
    "",
    `📚 Učenje: ${b.learningPlan}`,
    `🛠 Projekat: ${b.projectPlan}`,
    `💼 Prilike: ${b.opportunities}`,
    `📈 Tržište: ${b.marketHighlights}`,
    `⏱ Procijenjeno: ${h}h ${m}min`,
    b.delegatable.length ? `🤖 Agenti mogu preuzeti: ${b.delegatable.map((d) => `${d.title} (${d.agentId})`).join("; ")}` : "",
    b.adjustmentNote ? `🔄 ${b.adjustmentNote}` : "",
    b.decisionNeeded ? `❓ Tvoja odluka: ${b.decisionNeeded}` : "",
  ];
  return lines.filter((l, i) => l !== "" || (i > 0 && lines[i - 1] !== "")).join("\n").trim();
}

function mockBriefing(contextText: string): z.input<typeof BriefingOutput> {
  const hasGoals = !contextText.includes("Nema definisanih ciljeva.");
  return {
    mainGoal: hasGoals ? "[MOCK] Napredak na najvažnijem aktivnom cilju" : "[MOCK] Definisati ciljeve za naredni mjesec",
    topTasks: [
      { title: hasGoals ? "[MOCK] Rad na glavnom projektu (90 min)" : "[MOCK] Upisati 3 cilja u dashboard (posao, freelance, proizvod)", why: "Simulirani razlog.", estimatedMinutes: 60, block: "morning", priority: "high" },
      { title: "[MOCK] Današnja lekcija i vježba", why: "Simulirani razlog.", estimatedMinutes: 60, block: "morning", priority: "medium" },
      { title: "[MOCK] Ažurirati portfolio / GitHub README", why: "Simulirani razlog.", estimatedMinutes: 90, block: "evening", priority: "medium" },
    ],
    learningPlan: "[MOCK] Lekcija iz aktivnog roadmap-a.",
    projectPlan: "[MOCK] Jedan konkretan korak na projektu.",
    opportunities: "Agenti za klijente i poslove dolaze u fazi 2.",
    marketHighlights: "Research agent dolazi u fazi 2.",
    estimatedMinutes: 210,
    delegatable: [],
    decisionNeeded: "",
    adjustmentNote: "",
  };
}

// ---------------------------------------------------------------------------
// Quality review of agent output
// ---------------------------------------------------------------------------
export const ReviewOutput = z.object({
  approved: z.boolean(),
  score: z.number().describe("1–5"),
  feedback: z.string().describe("If not approved: precise, actionable corrections"),
});

export async function reviewTaskHandler(ctx: AppContext, task: TaskRow, run: RunInfo): Promise<HandlerResult> {
  const targetId = typeof task.input.taskId === "string" ? task.input.taskId : null;
  if (!targetId) throw new ValidationError("review_task needs input.taskId");
  const target = await getTask(ctx.db, targetId);
  if (!target) throw new ValidationError("Reviewed task not found.");
  if (target.status !== "in_review") return { summary: `Zadatak više nije u reviewu (${target.status}).`, skipReview: true };

  const { output } = await ctx.llm.call({
    agentId: "chief",
    tier: "fast",
    runId: run.id,
    system: `${getAgent("chief").systemPrompt}\n\nYou are now reviewing a specialist agent's output. Approve when all acceptance criteria are reasonably met; reject only for real problems.`,
    schema: ReviewOutput,
    messages: [
      {
        role: "user",
        content: `Zadatak: ${target.title}\nOčekivani rezultat: ${target.expectedResult ?? "-"}\nAcceptance criteria:\n${target.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}\n\nSažetak rezultata: ${target.resultSummary ?? "-"}\nRezultat (JSON): ${JSON.stringify(target.result ?? {}).slice(0, 6000)}`,
      },
    ],
    mock: () => ({ approved: true, score: 4, feedback: "[MOCK] Automatski odobreno u simulaciji." }),
  });

  if (output.approved) {
    await ctx.db
      .update(tasks)
      .set({ status: "completed", reviewStatus: "approved", completedAt: new Date(), updatedAt: new Date() })
      .where(eq(tasks.id, target.id));
    await audit(ctx.db, "chief", "review.approved", { type: "task", id: target.id }, { score: output.score });
    return { summary: `Odobreno (${output.score}/5): ${target.title}`, skipReview: true, result: output };
  }
  const retry = target.attempts < target.maxAttempts;
  await ctx.db
    .update(tasks)
    .set({
      status: retry ? "assigned" : "failed",
      reviewStatus: "rejected",
      lastError: `review: ${output.feedback}`.slice(0, 2000),
      input: { ...target.input, reviewFeedback: output.feedback },
      updatedAt: new Date(),
    })
    .where(eq(tasks.id, target.id));
  await audit(ctx.db, "chief", "review.rejected", { type: "task", id: target.id }, { score: output.score, retry });
  if (!retry) {
    await ctx.notifier.notify({ title: "Agent nije ispunio kriterijume", body: `${target.title}\n${output.feedback}`, level: "warning", relatedType: "task", relatedId: target.id });
  }
  return { summary: `Vraćeno na doradu (${output.score}/5): ${output.feedback}`, skipReview: true, result: output };
}

// ---------------------------------------------------------------------------
// Chat with the Chief Manager (dashboard + Telegram)
// ---------------------------------------------------------------------------
const DELEGATIONS = {
  "learning.create_roadmap": { agentId: "learning" as const, description: "Napravi learning roadmap (input: skill, goal)" },
  "learning.prepare_lesson": { agentId: "learning" as const, description: "Pripremi današnju lekciju odmah" },
  "chief.morning_briefing": { agentId: "chief" as const, description: "Ponovo generiši današnji plan (force)" },
};

export const ChatOutput = z.object({
  reply: z.string(),
  intent: z.enum(["question", "plan_request", "status", "create_task", "delegate", "change_plan", "project_idea", "progress_analysis", "other"]),
  escalate: z.boolean().describe("true when a thorough plan, analysis or strategy is needed (a stronger model will answer)"),
  tasks: z.array(z.object({ title: z.string(), description: z.string(), priority: z.enum(["urgent", "high", "medium", "low"]), scheduledFor: z.string().describe("YYYY-MM-DD or empty") })),
  delegations: z.array(z.object({ handler: z.enum(Object.keys(DELEGATIONS) as [keyof typeof DELEGATIONS, ...(keyof typeof DELEGATIONS)[]]), skill: z.string(), goal: z.string() })),
  memories: z.array(z.object({ kind: z.enum(["preference", "long_term", "short_term", "assumption"]), content: z.string() })),
});

export interface ChatResponse {
  reply: string;
  createdTasks: { id: string; title: string }[];
  delegated: { id: string; title: string; agentId: string }[];
  notes: string[];
  isMock: boolean;
}

export async function chatWithChief(ctx: AppContext, message: string, channel: "dashboard" | "telegram"): Promise<ChatResponse> {
  const text = sanitizeText(message.trim(), 4000);
  if (!text) throw new ValidationError("Poruka je prazna.");
  await ctx.db.insert(chatMessages).values({ channel, role: "user", content: text });

  const history = (await ctx.db.select().from(chatMessages).orderBy(desc(chatMessages.createdAt)).limit(13)).reverse().slice(0, -1);
  const context = await buildContext(ctx, "chief", ["profile", "goals", "tasks", "plans", "daily_logs", "learning", "agents", "approvals", "budget", "memories"]);
  const today = localDate(ctx.config.TIMEZONE);
  const system = `${getAgent("chief").systemPrompt}

You are chatting with the user. Answer briefly (max ~8 sentences unless a plan is requested).
Available delegations (the ONLY agent work you can start now):
${Object.entries(DELEGATIONS).map(([k, v]) => `- ${k}: ${v.description}`).join("\n")}
Agents research, client, career, project, business and execution are not active yet (later phases) — say so if the user asks for their work, and offer what you can do now.
Create tasks only when the user asks for it or clearly agrees. Store a memory only for durable preferences/facts the user states.
Today is ${today}.

${context.text}`;

  const messages = [...history.map((m) => ({ role: m.role, content: m.content })), { role: "user" as const, content: text }];
  const first = await ctx.llm.call({ agentId: "chief", tier: "fast", system, schema: ChatOutput, messages, maxTokens: 4000, mock: () => mockChat(text) });
  let reply = first.output.reply;
  let model = first.model;
  if (first.output.escalate && !first.isMock) {
    try {
      const deep = await ctx.llm.call({ agentId: "chief", tier: "standard", system, messages, maxTokens: 6000, effort: "medium" });
      reply = deep.output;
      model = deep.model;
    } catch (err) {
      reply = `${reply}\n\n(Detaljniji odgovor nije dostupan: ${errorMessage(err)})`;
    }
  }

  const createdTasks: ChatResponse["createdTasks"] = [];
  const delegated: ChatResponse["delegated"] = [];
  const notes: string[] = [];
  for (const t of first.output.tasks.slice(0, 5)) {
    const { task } = await createTask(
      ctx.db,
      { kind: "user", title: t.title, description: t.description || undefined, priority: t.priority, status: t.scheduledFor ? "planned" : "backlog", scheduledFor: /^\d{4}-\d{2}-\d{2}$/.test(t.scheduledFor) ? t.scheduledFor : undefined },
      "chief",
    );
    createdTasks.push({ id: task.id, title: task.title });
  }
  for (const d of first.output.delegations.slice(0, 3)) {
    const def = DELEGATIONS[d.handler];
    const agent = (await ctx.db.select().from(agents).where(eq(agents.id, def.agentId)).limit(1))[0];
    if (!hasHandler(d.handler) || agent?.status !== "active") {
      notes.push(`Delegiranje ${d.handler} nije moguće (agent nije aktivan).`);
      continue;
    }
    try {
      const input: Record<string, unknown> =
        d.handler === "learning.create_roadmap" ? { skill: d.skill, goal: d.goal || undefined } : d.handler === "chief.morning_briefing" ? { date: today, force: true } : { date: today };
      const { task } = await createTask(
        ctx.db,
        {
          kind: "agent",
          agentId: def.agentId,
          handler: d.handler,
          title: d.handler === "learning.create_roadmap" ? `Roadmap: ${d.skill}` : def.description,
          input,
          priority: "high",
          expectedResult: def.description,
          acceptanceCriteria:
            d.handler === "learning.create_roadmap"
              ? ["4–8 koraka", "Svaki korak ima praktičan rezultat za portfolio", "Postoji tržišno opravdanje"]
              : [def.description],
          dedupKey: d.handler === "chief.morning_briefing" ? undefined : `chat:${d.handler}:${d.skill || today}`.slice(0, 200),
        },
        "chief",
      );
      delegated.push({ id: task.id, title: task.title, agentId: def.agentId });
    } catch (err) {
      notes.push(errorMessage(err));
    }
  }
  for (const m of first.output.memories.slice(0, 3)) {
    await ctx.db.insert(memories).values({
      kind: m.kind,
      content: m.content.slice(0, 1000),
      source: `chat:${channel}`,
      confidence: m.kind === "assumption" ? 0.6 : 1,
      createdBy: "chief",
      expiresAt: m.kind === "short_term" ? new Date(Date.now() + 7 * 86_400_000) : null,
    });
  }
  if (delegated.length) ctx.kickRunner?.();

  await ctx.db.insert(chatMessages).values({
    channel,
    role: "assistant",
    content: reply,
    agentId: "chief",
    metadata: { intent: first.output.intent, model, createdTasks, delegated, notes, isMock: first.isMock },
  });
  return { reply, createdTasks, delegated, notes, isMock: first.isMock };
}

function mockChat(text: string): z.input<typeof ChatOutput> {
  const lower = text.toLowerCase();
  const wantsTask = /(dodaj|zapiši|zapisi|napravi) (zadatak|task)/.test(lower);
  const roadmap = text.match(/roadmap (?:za )?(.+)$/i);
  return {
    reply: `[MOCK] Primio sam poruku. Bez ANTHROPIC_API_KEY radim u simulaciji.${wantsTask ? " Dodao sam zadatak." : ""}${roadmap ? " Delegirao sam pravljenje roadmap-a Learning agentu." : ""}`,
    intent: wantsTask ? "create_task" : roadmap ? "delegate" : "other",
    escalate: false,
    tasks: wantsTask ? [{ title: text.replace(/^(dodaj|zapiši|zapisi|napravi) (zadatak|task):?\s*/i, "").slice(0, 120) || "Novi zadatak", description: "", priority: "medium", scheduledFor: "" }] : [],
    delegations: roadmap ? [{ handler: "learning.create_roadmap", skill: roadmap[1]!.trim().slice(0, 100), goal: "" }] : [],
    memories: [],
  };
}
