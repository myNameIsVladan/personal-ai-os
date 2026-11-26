/** Local calendar date (YYYY-MM-DD) in the given IANA timezone. */
export function localDate(tz: string, d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Local time HH:MM in timezone. */
export function localTime(tz: string, d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS_ME = ["nedjelja", "ponedjeljak", "utorak", "srijeda", "četvrtak", "petak", "subota"];

/** 0 = Sunday … 6 = Saturday, in timezone. */
export function localWeekdayIndex(tz: string, d: Date = new Date()): number {
  return WEEKDAYS_EN.indexOf(new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(d));
}

export function localWeekdayName(tz: string, d: Date = new Date()): string {
  return WEEKDAYS_ME[localWeekdayIndex(tz, d)] ?? "";
}

/** Start of the current month (YYYY-MM-01) in timezone. */
export function monthStart(tz: string, d: Date = new Date()): string {
  return `${localDate(tz, d).slice(0, 7)}-01`;
}

/**
 * Parse a free-text duration into minutes.
 * Accepts "5h", "4.5h", "2h30m", "300min", "3 sata", "90" (bare number: ≤16 → hours, otherwise minutes).
 * Returns null when nothing recognisable is found.
 */
export function parseDuration(text: string): number | null {
  const s = text.toLowerCase().replace(",", ".").replace(/\s+/g, "");
  const hm = s.match(/(\d+(?:\.\d+)?)h(?:(\d+)m(?:in)?)?/);
  if (hm) return Math.round(Number(hm[1]) * 60 + (hm[2] ? Number(hm[2]) : 0));
  const sat = s.match(/(\d+(?:\.\d+)?)(?:sata|sati|sat)/);
  if (sat) return Math.round(Number(sat[1]) * 60);
  const m = s.match(/(\d+)(?:minuta|min|m)(?![a-z])/);
  if (m) return Number(m[1]);
  const bare = s.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) {
    const n = Number(bare[1]);
    return n <= 16 ? Math.round(n * 60) : Math.round(n);
  }
  return null;
}
