import { registerAgentHandlers, syncAgents } from "./agents/index.js";
import type { Config } from "./config.js";
import type { AppContext } from "./context.js";
import { createDb, type DbHandle } from "./db/client.js";
import { seedIfEmpty } from "./db/seed.js";
import { GoogleCalendarClient } from "./integrations/google-calendar.js";
import { AnthropicProvider, MockProvider, type LlmProvider } from "./llm/provider.js";
import { LlmService } from "./llm/service.js";
import { Notifier } from "./services/notifications.js";

export interface Bootstrapped {
  ctx: AppContext;
  handle: DbHandle;
  provider: LlmProvider;
}

/** Creates DB (+ migrations + seed), LLM gateway, notifier and integrations. */
export async function bootstrap(config: Config, opts: { provider?: LlmProvider; seed?: boolean } = {}): Promise<Bootstrapped> {
  const handle = await createDb(config.DATABASE_URL);
  await handle.migrate();
  await syncAgents(handle.db);
  if (opts.seed !== false) await seedIfEmpty(handle.db);
  registerAgentHandlers();

  const provider = opts.provider ?? (config.llmMode === "anthropic" ? new AnthropicProvider(config.ANTHROPIC_API_KEY!) : new MockProvider());
  const notifier = new Notifier(handle.db);
  const llm = new LlmService(handle.db, config, provider, notifier);
  const calendar = config.googleEnabled
    ? new GoogleCalendarClient({
        clientId: config.GOOGLE_CLIENT_ID!,
        clientSecret: config.GOOGLE_CLIENT_SECRET!,
        refreshToken: config.GOOGLE_REFRESH_TOKEN!,
        calendarId: config.GOOGLE_CALENDAR_ID,
      })
    : null;

  return { ctx: { db: handle.db, config, llm, notifier, calendar }, handle, provider };
}
