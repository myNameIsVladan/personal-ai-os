import { and, eq, gte, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { agents, apiUsage, type Actor, type AgentId } from "../db/schema.js";
import { AgentPausedError, BudgetExceededError, EmergencyStopError } from "../lib/errors.js";
import { localDate, monthStart } from "../lib/time.js";
import { audit } from "../security/audit.js";
import { SECURITY_PREAMBLE } from "../security/untrusted.js";
import type { Notifier } from "../services/notifications.js";
import { getBudgetSettings, isEmergencyStopped } from "../services/settings.js";
import { computeCostUsd } from "./pricing.js";
import type { ChatTurn, Effort, LlmProvider, Tier } from "./provider.js";

export interface LlmCall<S extends z.ZodType | undefined> {
  agentId: AgentId;
  tier: Tier;
  system: string;
  messages: ChatTurn[];
  schema?: S;
  maxTokens?: number;
  effort?: Effort;
  /** Critical jobs (briefing, check-in) may run slightly over the monthly limit. */
  priority?: "critical" | "normal";
  runId?: string;
  /** Deterministic output used by the mock provider. Must satisfy `schema`. */
  mock?: () => S extends z.ZodType ? z.input<S> : string;
}

export interface LlmResult<T> {
  output: T;
  text: string;
  model: string;
  costUsd: number;
  isMock: boolean;
  inputTokens: number;
  outputTokens: number;
}

export interface BudgetStatus {
  month: string;
  spentUsd: number;
  limitUsd: number;
  percent: number;
  todayByAgent: Record<string, number>;
}

/**
 * Single gateway to the language models. Enforces (in this order): emergency stop, agent pause,
 * monthly budget, per-agent daily budget. Records every call in `api_usage` and raises budget alerts.
 */
export class LlmService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly provider: LlmProvider,
    private readonly notifier: Notifier,
  ) {}

  get isMock() {
    return this.provider.name === "mock";
  }

  modelFor(tier: Tier): string {
    return tier === "fast" ? this.config.LLM_MODEL_FAST : tier === "standard" ? this.config.LLM_MODEL_STANDARD : this.config.LLM_MODEL_DEEP;
  }

  async budgetStatus(): Promise<BudgetStatus> {
    const tz = this.config.TIMEZONE;
    const settings = await getBudgetSettings(this.db, this.config.MONTHLY_BUDGET_USD);
    const since = new Date(`${monthStart(tz)}T00:00:00Z`);
    since.setUTCDate(since.getUTCDate() - 1); // tolerate tz offset; filtered precisely below
    const rows = await this.db
      .select({ createdAt: apiUsage.createdAt, agentId: apiUsage.agentId, costUsd: apiUsage.costUsd })
      .from(apiUsage)
      .where(and(gte(apiUsage.createdAt, since), eq(apiUsage.isMock, false)));
    const month = monthStart(tz).slice(0, 7);
    const today = localDate(tz);
    let spent = 0;
    const todayByAgent: Record<string, number> = {};
    for (const r of rows) {
      const d = localDate(tz, r.createdAt);
      if (d.slice(0, 7) !== month) continue;
      spent += r.costUsd;
      if (d === today) todayByAgent[r.agentId] = (todayByAgent[r.agentId] ?? 0) + r.costUsd;
    }
    const limit = settings.monthlyUsd;
    return { month, spentUsd: round(spent), limitUsd: limit, percent: limit > 0 ? Math.round((spent / limit) * 100) : 100, todayByAgent };
  }

  async assertAllowed(agentId: AgentId, priority: "critical" | "normal"): Promise<void> {
    if (await isEmergencyStopped(this.db)) throw new EmergencyStopError();
    const agent = (await this.db.select().from(agents).where(eq(agents.id, agentId)).limit(1))[0];
    if (agent && agent.status !== "active") throw new AgentPausedError(agentId);
    if (this.isMock) return; // mock calls cost nothing

    const settings = await getBudgetSettings(this.db, this.config.MONTHLY_BUDGET_USD);
    const status = await this.budgetStatus();
    const hardLimit = priority === "critical" ? settings.monthlyUsd * settings.criticalOverrunFactor : settings.monthlyUsd;
    if (status.spentUsd >= hardLimit) {
      throw new BudgetExceededError(
        `Mjesečni AI budžet je potrošen ($${status.spentUsd.toFixed(2)} / $${settings.monthlyUsd.toFixed(2)}). ` +
          (priority === "critical" ? "Dostignut je i rezervni limit za kritične poslove." : "Rade samo briefing i check-in."),
      );
    }
    const agentDaily = agent?.dailyBudgetUsd ?? 0.5;
    if (priority !== "critical" && (status.todayByAgent[agentId] ?? 0) >= agentDaily) {
      throw new BudgetExceededError(`Dnevni budžet agenta "${agentId}" ($${agentDaily.toFixed(2)}) je potrošen.`);
    }
  }

  async call<S extends z.ZodType | undefined = undefined>(
    req: LlmCall<S>,
  ): Promise<LlmResult<S extends z.ZodType ? z.infer<S> : string>> {
    await this.assertAllowed(req.agentId, req.priority ?? "normal");
    const model = this.modelFor(req.tier);
    const response = await this.provider.complete(
      {
        model,
        system: `${req.system}\n\n${SECURITY_PREAMBLE}`,
        messages: req.messages,
        maxTokens: req.maxTokens ?? 8000,
        effort: req.effort ?? (req.tier === "deep" ? "medium" : "low"),
        schema: req.schema,
      },
      req.mock as (() => unknown) | undefined,
    );
    const isMock = this.provider.name === "mock";
    const costUsd = isMock ? 0 : computeCostUsd(response.model.replace(/^mock:/, ""), response.usage);
    await this.db.insert(apiUsage).values({
      agentId: req.agentId,
      runId: req.runId,
      provider: this.provider.name,
      model: response.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cacheReadTokens: response.usage.cacheReadTokens ?? 0,
      cacheWriteTokens: response.usage.cacheWriteTokens ?? 0,
      webSearches: response.usage.webSearches ?? 0,
      costUsd,
      isMock,
    });
    if (!isMock) await this.checkBudgetAlerts();
    return {
      output: response.parsed,
      text: response.text,
      model: response.model,
      costUsd,
      isMock,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
    };
  }

  /** Telegram alert at 50 / 80 / 100 % of the monthly budget (once per threshold per month). */
  private async checkBudgetAlerts(): Promise<void> {
    const s = await this.budgetStatus();
    for (const threshold of [100, 80, 50]) {
      if (s.percent >= threshold) {
        const id = await this.notifier.notify({
          title: `AI budžet: ${threshold}%`,
          body: `Potrošeno $${s.spentUsd.toFixed(2)} od $${s.limitUsd.toFixed(2)} za ${s.month}.${threshold >= 100 ? " Nekritični agenti su zaustavljeni do kraja mjeseca ili dok ne povećaš limit u Settings." : ""}`,
          level: threshold >= 100 ? "critical" : "warning",
          push: true,
          dedupKey: `budget:${s.month}:${threshold}`,
        });
        if (id) await audit(this.db, "system", "budget.alert", { type: "budget", id: s.month }, { threshold, spentUsd: s.spentUsd });
        break;
      }
    }
  }
}

/** Total non-mock spend for an actor — used by analytics. */
export async function spendByAgent(db: Db, since: Date): Promise<{ agentId: Actor; costUsd: number; calls: number }[]> {
  const rows = await db
    .select({ agentId: apiUsage.agentId, costUsd: sql<number>`coalesce(sum(${apiUsage.costUsd}), 0)`, calls: sql<number>`count(*)` })
    .from(apiUsage)
    .where(gte(apiUsage.createdAt, since))
    .groupBy(apiUsage.agentId);
  return rows.map((r) => ({ agentId: r.agentId, costUsd: Number(r.costUsd), calls: Number(r.calls) }));
}

const round = (n: number) => Math.round(n * 10000) / 10000;
