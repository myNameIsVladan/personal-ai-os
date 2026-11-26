import { auditLog, type Actor } from "../db/schema.js";
import type { Db } from "../db/client.js";
import { logger } from "../lib/logger.js";

/** Keys whose values must never be written to the audit log. */
const SECRET_KEYS = /(password|secret|token|api[_-]?key|authorization|cookie)/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "[redacted]" : redact(v, depth + 1)]),
    );
  }
  if (typeof value === "string" && value.length > 2000) return `${value.slice(0, 2000)}…`;
  return value;
}

/** Append-only audit trail of every state change and action. Never throws. */
export async function audit(
  db: Db,
  actor: Actor,
  action: string,
  entity?: { type: string; id?: string | null },
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      actor,
      action,
      entityType: entity?.type ?? null,
      entityId: entity?.id ?? null,
      details: redact(details) as Record<string, unknown>,
    });
  } catch (err) {
    logger.error("audit write failed", { action, err: String(err) });
  }
}
