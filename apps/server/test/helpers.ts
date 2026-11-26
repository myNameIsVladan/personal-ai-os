import type { z } from "zod";
import { bootstrap } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { LlmProvider, ProviderRequest } from "../src/llm/provider.js";
import { TaskRunner } from "../src/orchestration/runner.js";

export async function createTestApp(opts: { env?: Record<string, string>; provider?: LlmProvider; seed?: boolean } = {}) {
  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: "pglite:memory", LLM_MOCK: "true", ...opts.env });
  const boot = await bootstrap(config, { provider: opts.provider, seed: opts.seed });
  const runner = new TaskRunner(boot.ctx, { concurrency: 2, pollSeconds: 3600 });
  const pushed: string[] = [];
  boot.ctx.notifier.setSender(async (text) => {
    pushed.push(text);
  });
  return { ...boot, runner, pushed, close: () => boot.handle.close() };
}

/**
 * Pretends to be the paid Anthropic provider (name "anthropic") so budget logic applies,
 * returning the mock output with a fixed token usage.
 */
export class FakePaidProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  calls = 0;
  constructor(private readonly usage = { inputTokens: 100_000, outputTokens: 20_000 }) {}

  async complete<S extends z.ZodType | undefined>(req: ProviderRequest<S>, mock?: () => unknown) {
    this.calls += 1;
    const raw = mock ? mock() : "ok";
    const parsed = req.schema ? (req.schema as z.ZodType).parse(raw) : raw;
    return {
      text: typeof raw === "string" ? raw : JSON.stringify(raw),
      parsed: parsed as S extends z.ZodType ? z.infer<S> : string,
      model: req.model,
      stopReason: "end_turn",
      usage: this.usage,
    };
  }
}
