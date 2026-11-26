import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import type { UsageTokens } from "./pricing.js";

export type Tier = "fast" | "standard" | "deep";
export type Effort = "low" | "medium" | "high";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ProviderRequest<S extends z.ZodType | undefined> {
  model: string;
  system: string;
  messages: ChatTurn[];
  maxTokens: number;
  effort: Effort;
  schema?: S;
}

export interface ProviderResponse<T> {
  text: string;
  /** Parsed structured output (or the text when no schema was given). Providers throw instead of returning null. */
  parsed: T;
  model: string;
  usage: UsageTokens;
  stopReason: string | null;
}

export interface LlmProvider {
  readonly name: "anthropic" | "mock";
  complete<S extends z.ZodType | undefined>(
    req: ProviderRequest<S>,
    mock?: () => unknown,
  ): Promise<ProviderResponse<S extends z.ZodType ? z.infer<S> : string>>;
}

/** Models that support the server-side refusal fallback (`fallbacks: "default"`). */
const SUPPORTS_SERVER_FALLBACK = (model: string) => /^claude-(opus|sonnet)-5-5/.test(model);

export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  private readonly client: Anthropic;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
  }

  async complete<S extends z.ZodType | undefined>(req: ProviderRequest<S>) {
    const fallback = SUPPORTS_SERVER_FALLBACK(req.model);
    const params = {
      model: req.model,
      max_tokens: req.maxTokens,
      // Stable system prompt first → cacheable prefix.
      system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }],
      messages: req.messages,
      output_config: {
        effort: req.effort,
        ...(req.schema ? { format: betaZodOutputFormat(req.schema as z.ZodType) } : {}),
      },
      ...(fallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    };
    const response = await this.client.beta.messages.parse(params);

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    if (response.stop_reason === "refusal") {
      throw new Error(`Model refused the request (${response.stop_details?.category ?? "unknown"}).`);
    }
    if (req.schema && response.parsed_output == null) {
      throw new Error(`Structured output could not be parsed (stop_reason=${response.stop_reason}).`);
    }

    const u = response.usage;
    return {
      text,
      parsed: (req.schema ? response.parsed_output : text) as S extends z.ZodType ? z.infer<S> : string,
      model: response.model,
      stopReason: response.stop_reason,
      usage: {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
        webSearches: u.server_tool_use?.web_search_requests ?? 0,
      },
    };
  }
}

/**
 * Deterministic offline provider. Used when no ANTHROPIC_API_KEY is configured and in tests.
 * Every output is produced by the caller's `mock()` generator and is clearly marked as [MOCK].
 */
export class MockProvider implements LlmProvider {
  readonly name = "mock" as const;
  public calls: ProviderRequest<z.ZodType | undefined>[] = [];

  async complete<S extends z.ZodType | undefined>(req: ProviderRequest<S>, mock?: () => unknown) {
    this.calls.push(req as ProviderRequest<z.ZodType | undefined>);
    const raw = mock ? mock() : "[MOCK] Nema konfigurisanog ANTHROPIC_API_KEY — ovo je simulirani odgovor.";
    let parsed: unknown = raw;
    if (req.schema) {
      const result = (req.schema as z.ZodType).safeParse(raw);
      if (!result.success) throw new Error(`Mock output does not match schema: ${result.error.message}`);
      parsed = result.data;
    }
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    return {
      text,
      parsed: parsed as S extends z.ZodType ? z.infer<S> : string,
      model: `mock:${req.model}`,
      stopReason: "end_turn",
      usage: { inputTokens: Math.ceil((req.system.length + JSON.stringify(req.messages).length) / 4), outputTokens: Math.ceil(text.length / 4) },
    };
  }
}
