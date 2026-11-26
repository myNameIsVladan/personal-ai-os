import { z } from "zod";

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8787),
  HOST: z.string().default("127.0.0.1"),
  TIMEZONE: z.string().default("Europe/Podgorica"),
  /** `pglite:./data/pglite` (embedded, local dev) or `postgres://...` (Supabase / any Postgres). */
  DATABASE_URL: z.string().default("pglite:./data/pglite"),

  ANTHROPIC_API_KEY: optionalString,
  LLM_MODEL_FAST: z.string().default("claude-haiku-5-5"),
  LLM_MODEL_STANDARD: z.string().default("claude-sonnet-5-5"),
  LLM_MODEL_DEEP: z.string().default("claude-opus-5-5"),
  /** Force mock LLM even if a key exists (tests, demos). */
  LLM_MOCK: bool(false),

  MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(12),

  TELEGRAM_BOT_TOKEN: optionalString,
  /** Only this chat may talk to the bot. Get it by sending /start to the bot. */
  TELEGRAM_ALLOWED_CHAT_ID: optionalString,

  DASHBOARD_PASSWORD: optionalString,
  SESSION_SECRET: optionalString,

  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
  GOOGLE_REFRESH_TOKEN: optionalString,
  GOOGLE_CALENDAR_ID: z.string().default("primary"),

  /** Run scheduler + task runner in this process. */
  WORKER_ENABLED: bool(true),
  RUNNER_POLL_SECONDS: z.coerce.number().int().positive().default(15),
  RUNNER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  /** Serve the built dashboard (apps/web/dist) from this server. */
  SERVE_WEB: bool(true),
});

export type Config = z.infer<typeof EnvSchema> & {
  llmMode: "anthropic" | "mock";
  telegramEnabled: boolean;
  googleEnabled: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === "production") {
    if (!c.DASHBOARD_PASSWORD || c.DASHBOARD_PASSWORD.length < 12)
      throw new Error("DASHBOARD_PASSWORD (min 12 chars) is required in production");
    if (!c.SESSION_SECRET || c.SESSION_SECRET.length < 32)
      throw new Error("SESSION_SECRET (min 32 chars) is required in production");
  }
  return {
    ...c,
    llmMode: c.ANTHROPIC_API_KEY && !c.LLM_MOCK ? "anthropic" : "mock",
    telegramEnabled: Boolean(c.TELEGRAM_BOT_TOKEN),
    googleEnabled: Boolean(c.GOOGLE_CLIENT_ID && c.GOOGLE_CLIENT_SECRET && c.GOOGLE_REFRESH_TOKEN),
  };
}

/** Redacted view for logs / dashboard — never exposes secrets. */
export function describeConfig(c: Config) {
  return {
    env: c.NODE_ENV,
    timezone: c.TIMEZONE,
    database: c.DATABASE_URL.startsWith("pglite:") ? "pglite (embedded)" : "postgres",
    llmMode: c.llmMode,
    models: { fast: c.LLM_MODEL_FAST, standard: c.LLM_MODEL_STANDARD, deep: c.LLM_MODEL_DEEP },
    monthlyBudgetUsd: c.MONTHLY_BUDGET_USD,
    telegram: c.telegramEnabled
      ? c.TELEGRAM_ALLOWED_CHAT_ID
        ? "enabled"
        : "enabled (TELEGRAM_ALLOWED_CHAT_ID not set — bot only answers /start)"
      : "disabled",
    googleCalendar: c.googleEnabled ? "enabled" : "disabled",
    worker: c.WORKER_ENABLED,
  };
}
