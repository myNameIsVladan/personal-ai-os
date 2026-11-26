/**
 * Builds the minimal context an agent needs, restricted to the agent's declared memory scopes
 * (access control: an agent never sees tables outside its scopes).
 */
import { and, desc, eq, gt, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { AppContext } from "../context.js";
import {
  agentRuns,
  agents,
  approvals,
  dailyLogs,
  dailyPlans,
  goals,
  learningJournal,
  learningReviews,
  learningRoadmaps,
  lessons,
  memories,
  projects,
  skills,
  tasks,
  userProfile,
  type AgentId,
} from "../db/schema.js";
import { safeEvents } from "../integrations/google-calendar.js";
import { addDays, localDate, localTime, localWeekdayName } from "../lib/time.js";
import { wrapUntrusted } from "../security/untrusted.js";
import { getAgent, type ContextScope } from "./definitions.js";

export interface BuiltContext {
  text: string;
  scopes: ContextScope[];
}

export async function buildContext(ctx: AppContext, agentId: AgentId, only?: ContextScope[]): Promise<BuiltContext> {
  const allowed = getAgent(agentId).memoryScopes;
  const scopes = only ? only.filter((s) => allowed.includes(s)) : allowed;
  const tz = ctx.config.TIMEZONE;
  const today = localDate(tz);
  const parts: string[] = [`# Kontekst (${today}, ${localWeekdayName(tz)}, ${localTime(tz)} ${tz})`];
  const { db } = ctx;

  for (const scope of scopes) {
    switch (scope) {
      case "profile": {
        const p = (await db.select().from(userProfile).limit(1))[0];
        parts.push(`## Profil korisnika\n${p ? JSON.stringify(p.profile) : "Nema profila."}`);
        break;
      }
      case "goals": {
        const rows = await db.select().from(goals).where(eq(goals.status, "active")).orderBy(desc(goals.createdAt)).limit(15);
        parts.push(
          `## Aktivni ciljevi\n${rows.length ? rows.map((g) => `- [${g.horizon}/${g.category}] ${g.title}${g.metric ? ` — ${g.metric}: ${g.currentValue ?? 0}/${g.targetValue ?? "?"} ${g.unit ?? ""}` : ""}${g.dueDate ? ` (rok ${g.dueDate})` : ""}`).join("\n") : "Nema definisanih ciljeva."}`,
        );
        break;
      }
      case "skills": {
        const rows = await db.select().from(skills).orderBy(desc(skills.level)).limit(30);
        parts.push(`## Vještine (0–5)\n${rows.length ? rows.map((s) => `- ${s.name}: ${s.level}${s.targetLevel ? ` → ${s.targetLevel}` : ""}`).join("\n") : "Nema evidentiranih vještina."}`);
        break;
      }
      case "tasks": {
        const open = await db
          .select()
          .from(tasks)
          .where(and(notInArray(tasks.status, ["completed", "cancelled", "failed"]), eq(tasks.kind, "user")))
          .orderBy(desc(tasks.isUrgent), desc(tasks.createdAt))
          .limit(25);
        const done = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.status, "completed"), sql`${tasks.completedAt} > now() - interval '3 days'`))
          .orderBy(desc(tasks.completedAt))
          .limit(10);
        parts.push(
          `## Otvoreni zadaci\n${open.length ? open.map((t) => `- (${t.status}, ${t.priority}${t.isUrgent ? ", hitno" : ""}${t.scheduledFor ? `, ${t.scheduledFor}` : ""}) ${t.title}`).join("\n") : "Nema otvorenih zadataka."}\n\n## Završeno u posljednja 3 dana\n${done.length ? done.map((t) => `- ${t.title}`).join("\n") : "Ništa."}`,
        );
        break;
      }
      case "plans": {
        const rows = await db.select().from(dailyPlans).where(inArray(dailyPlans.date, [today, addDays(today, -1)]));
        parts.push(
          `## Planovi\n${rows.length ? rows.map((p) => `- ${p.date}: ${p.mainGoal}; top: ${p.topTasks.map((t) => t.title).join(" | ")}`).join("\n") : "Nema plana za danas ni juče."}`,
        );
        break;
      }
      case "daily_logs": {
        const rows = await db.select().from(dailyLogs).orderBy(desc(dailyLogs.date)).limit(5);
        parts.push(
          `## Posljednji check-in-ovi\n${rows.length ? rows.map((l) => (l.status === "no_data" ? `- ${l.date}: NEMA PODATAKA (korisnik nije odgovorio)` : `- ${l.date} [${l.status}]: završeno: ${l.completed ?? "-"}; naučeno: ${l.learned ?? "-"}; minuta: ${l.minutesWorked ?? "-"}; problemi: ${l.obstacles ?? "-"}; klijenti/poslovi: ${l.outreach ?? "-"}; sjutra: ${l.continueTomorrow ?? "-"}`)).join("\n") : "Još nema check-in-ova."}`,
        );
        break;
      }
      case "learning": {
        const maps = await db.select().from(learningRoadmaps).where(eq(learningRoadmaps.status, "active")).limit(5);
        const todayLesson = (await db.select().from(lessons).where(eq(lessons.date, today)).limit(1))[0];
        const [due] = await db.select({ n: sql<number>`count(*)` }).from(learningReviews).where(lte(learningReviews.dueAt, new Date()));
        const journal = await db.select().from(learningJournal).orderBy(desc(learningJournal.date)).limit(5);
        parts.push(
          `## Učenje\nAktivni roadmap-ovi:\n${maps.length ? maps.map((m) => `- ${m.title} — korak ${m.currentStep + 1}/${m.steps.length}: ${m.steps[m.currentStep]?.title ?? "završeno"}`).join("\n") : "- nema"}\nDanašnja lekcija: ${todayLesson ? `${todayLesson.title} (${todayLesson.status})` : "nije pripremljena"}\nKartice za ponavljanje danas: ${Number(due?.n ?? 0)}\nDnevnik učenja:\n${journal.length ? journal.map((j) => `- ${j.date}: ${j.topic}`).join("\n") : "- prazan"}`,
        );
        break;
      }
      case "projects": {
        const rows = await db.select().from(projects).where(inArray(projects.status, ["planned", "active"])).limit(10);
        parts.push(`## Projekti\n${rows.length ? rows.map((p) => `- [${p.type}/${p.status}] ${p.name}${p.description ? `: ${p.description.slice(0, 160)}` : ""}`).join("\n") : "Nema aktivnih projekata."}`);
        break;
      }
      case "memories": {
        const rows = await db
          .select()
          .from(memories)
          .where(
            and(
              or(eq(memories.scope, "global"), eq(memories.scope, `agent:${agentId}`)),
              or(isNull(memories.expiresAt), gt(memories.expiresAt, new Date())),
            ),
          )
          .orderBy(desc(memories.updatedAt))
          .limit(40);
        const group = (k: string) => rows.filter((m) => m.kind === k);
        const fmt = (label: string, k: string, withConf = false) => {
          const g = group(k);
          return g.length ? `### ${label}\n${g.map((m) => `- ${m.content}${withConf ? ` (pouzdanost ${m.confidence})` : ""}`).join("\n")}` : "";
        };
        parts.push(
          ["## Memorija", fmt("Preferencije", "preference"), fmt("Verifikovane činjenice", "verified_fact"), fmt("Pretpostavke i procjene", "assumption", true), fmt("Dugoročno", "long_term"), fmt("Kratkoročni kontekst", "short_term")]
            .filter(Boolean)
            .join("\n"),
        );
        break;
      }
      case "calendar": {
        const events = await safeEvents(ctx.calendar, today, tz);
        if (events === null) parts.push("## Kalendar\nKalendar nije povezan ili trenutno nije dostupan.");
        else
          parts.push(
            `## Kalendar (danas)\n${wrapUntrusted("google-calendar", events.length ? events.map((e) => `- ${e.allDay ? "cijeli dan" : `${e.start.slice(11, 16)}–${e.end.slice(11, 16)}`} ${e.title}${e.location ? ` @ ${e.location}` : ""}`).join("\n") : "Nema događaja.")}`,
          );
        break;
      }
      case "agents": {
        const ag = await db.select().from(agents);
        const runningTasks = await db.select().from(tasks).where(and(eq(tasks.kind, "agent"), inArray(tasks.status, ["assigned", "in_progress", "in_review", "awaiting_approval"]))).limit(15);
        const runs = await db.select().from(agentRuns).orderBy(desc(agentRuns.startedAt)).limit(8);
        parts.push(
          `## Agenti\n${ag.map((a) => `- ${a.id}: ${a.status}`).join("\n")}\nZadaci agenata u toku:\n${runningTasks.length ? runningTasks.map((t) => `- ${t.agentId} (${t.status}): ${t.title}`).join("\n") : "- nema"}\nPosljednja izvršavanja:\n${runs.length ? runs.map((r) => `- ${r.agentId} ${r.kind} → ${r.status}${r.outputSummary ? `: ${r.outputSummary.slice(0, 120)}` : ""}`).join("\n") : "- nema"}`,
        );
        break;
      }
      case "approvals": {
        const rows = await db.select().from(approvals).where(eq(approvals.status, "pending")).limit(10);
        parts.push(`## Čeka odobrenje\n${rows.length ? rows.map((a) => `- (L${a.level}) ${a.title}`).join("\n") : "Ništa."}`);
        break;
      }
      case "budget": {
        const b = await ctx.llm.budgetStatus();
        parts.push(`## AI budžet\n$${b.spentUsd.toFixed(2)} od $${b.limitUsd.toFixed(2)} (${b.percent}%) za ${b.month}${ctx.llm.isMock ? " — MOCK režim (bez API ključa)" : ""}`);
        break;
      }
      default:
        // Phase 2–3 scopes (research, leads, jobs, ideas) are added with their agents.
        break;
    }
  }
  return { text: parts.join("\n\n"), scopes };
}
