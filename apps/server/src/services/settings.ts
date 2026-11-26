import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { systemSettings } from "../db/schema.js";

/** Default schedule, tuned to the user's routine (work 11:00–14:30 and 17:00–21:30, Europe/Podgorica). */
export const DEFAULT_SCHEDULE = {
  prepare_learning: { cron: "0 7 * * *", enabled: true, label: "Priprema lekcije za danas" },
  morning_briefing: { cron: "30 10 * * *", enabled: true, label: "Jutarnji briefing" },
  midday_checkpoint: { cron: "15 14 * * *", enabled: true, label: "Presjek prvog bloka" },
  afternoon_focus: { cron: "45 16 * * *", enabled: true, label: "Fokus za drugi blok" },
  evening_checkin: { cron: "45 21 * * *", enabled: true, label: "Večernji check-in" },
  maintenance: { cron: "0 3 * * *", enabled: true, label: "Održavanje (no-data, čišćenje)" },
} as const;

export type JobId = keyof typeof DEFAULT_SCHEDULE;
export const JOB_IDS = Object.keys(DEFAULT_SCHEDULE) as JobId[];

const ScheduleEntry = z.object({ cron: z.string().min(9).max(64), enabled: z.boolean(), label: z.string().optional() });
export const ScheduleSchema = z.record(z.string(), ScheduleEntry);
export type Schedule = Record<JobId, z.infer<typeof ScheduleEntry>>;

export const BudgetSettingsSchema = z.object({
  monthlyUsd: z.number().nonnegative().max(1000),
  /** Critical jobs (briefing, check-in) may continue up to this multiple of the monthly limit. */
  criticalOverrunFactor: z.number().min(1).max(1.5).default(1.1),
});
export type BudgetSettings = z.infer<typeof BudgetSettingsSchema>;

export async function getSetting<T>(db: Db, key: string, fallback: T): Promise<T> {
  const rows = await db.select().from(systemSettings).where(eq(systemSettings.key, key)).limit(1);
  return rows[0] ? (rows[0].value as T) : fallback;
}

export async function setSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db
    .insert(systemSettings)
    .values({ key, value })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value, updatedAt: new Date() } });
}

export async function isEmergencyStopped(db: Db): Promise<boolean> {
  return (await getSetting<boolean>(db, "emergency_stop", false)) === true;
}

export async function getSchedule(db: Db): Promise<Schedule> {
  const stored = await getSetting<Partial<Schedule>>(db, "schedule", {});
  const merged = { ...DEFAULT_SCHEDULE } as Schedule;
  for (const id of JOB_IDS) {
    const s = stored[id];
    if (s) merged[id] = { ...merged[id], cron: s.cron, enabled: s.enabled };
  }
  return merged;
}

export async function getBudgetSettings(db: Db, defaultMonthlyUsd: number): Promise<BudgetSettings> {
  const stored = await getSetting<Partial<BudgetSettings>>(db, "budget", {});
  return BudgetSettingsSchema.parse({ monthlyUsd: defaultMonthlyUsd, criticalOverrunFactor: 1.1, ...stored });
}
