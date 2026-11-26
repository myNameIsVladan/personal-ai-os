import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import type { CalendarClient } from "./integrations/google-calendar.js";
import type { LlmService } from "./llm/service.js";
import type { Notifier } from "./services/notifications.js";

/** Everything a handler/service needs. Created once in `bootstrap()` and passed explicitly (no globals). */
export interface AppContext {
  db: Db;
  config: Config;
  llm: LlmService;
  notifier: Notifier;
  calendar: CalendarClient | null;
  /** Wakes the task runner immediately (set by the runner). */
  kickRunner?: () => void;
}
