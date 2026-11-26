import { and, eq, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { notifications } from "../db/schema.js";
import { errorMessage } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

export type NotificationLevel = "info" | "action" | "warning" | "critical";

export interface NotifyInput {
  title: string;
  body: string;
  level?: NotificationLevel;
  /** Also push to Telegram (always stored for the dashboard). */
  push?: boolean;
  relatedType?: string;
  relatedId?: string;
  /** Prevents duplicates (e.g. `budget:2026-11:80`). */
  dedupKey?: string;
}

export type PushSender = (text: string) => Promise<void>;

/**
 * Stores notifications (dashboard) and pushes them to Telegram when a sender is registered.
 * Failed pushes stay `pending` and are retried by `flushPending`.
 */
export class Notifier {
  private sender: PushSender | null = null;

  constructor(private readonly db: Db) {}

  setSender(sender: PushSender | null) {
    this.sender = sender;
  }

  get canPush() {
    return this.sender !== null;
  }

  async notify(input: NotifyInput): Promise<string | null> {
    const rows = await this.db
      .insert(notifications)
      .values({
        channel: input.push ? "telegram" : "dashboard",
        level: input.level ?? "info",
        title: input.title,
        body: input.body,
        status: input.push ? "pending" : "sent",
        sentAt: input.push ? null : new Date(),
        relatedType: input.relatedType,
        relatedId: input.relatedId,
        dedupKey: input.dedupKey,
      })
      .onConflictDoNothing()
      .returning({ id: notifications.id });
    const id = rows[0]?.id ?? null;
    if (id && input.push) await this.trySend(id, formatPush(input.title, input.body));
    return id;
  }

  private async trySend(id: string, text: string): Promise<void> {
    if (!this.sender) return;
    try {
      await this.sender(text);
      await this.db.update(notifications).set({ status: "sent", sentAt: new Date(), error: null }).where(eq(notifications.id, id));
    } catch (err) {
      logger.warn("push failed", { id, err: errorMessage(err) });
      await this.db.update(notifications).set({ error: errorMessage(err) }).where(eq(notifications.id, id));
    }
  }

  /** Retry pending pushes created more than 30s ago. */
  async flushPending(): Promise<void> {
    if (!this.sender) return;
    const pending = await this.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.status, "pending"), lt(notifications.createdAt, new Date(Date.now() - 30_000))))
      .limit(20);
    for (const n of pending) await this.trySend(n.id, formatPush(n.title, n.body));
  }
}

function formatPush(title: string, body: string): string {
  return `*${escapeMd(title)}*\n\n${body}`;
}

/** Minimal escaping for Telegram legacy Markdown in titles. */
function escapeMd(s: string): string {
  return s.replace(/([_*`\[])/g, "\\$1");
}
