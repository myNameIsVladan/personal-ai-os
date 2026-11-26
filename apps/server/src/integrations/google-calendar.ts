/**
 * Google Calendar — READ-ONLY integration (scope: calendar.readonly).
 * Uses an OAuth refresh token stored in the environment (see docs/deployment.md → "Google Calendar").
 * Writing to the calendar is a Level 2 action and is not implemented.
 */
import { z } from "zod";
import { logger } from "../lib/logger.js";

export interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
}

export interface CalendarClient {
  eventsForDay(isoDate: string, timezone: string): Promise<CalendarEvent[]>;
}

const TokenResponse = z.object({ access_token: z.string(), expires_in: z.number() });
const EventsResponse = z.object({
  items: z
    .array(
      z.object({
        summary: z.string().optional(),
        location: z.string().optional(),
        description: z.string().optional(),
        status: z.string().optional(),
        start: z.object({ dateTime: z.string().optional(), date: z.string().optional() }),
        end: z.object({ dateTime: z.string().optional(), date: z.string().optional() }),
      }),
    )
    .default([]),
});

export class GoogleCalendarClient implements CalendarClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly opts: { clientId: string; clientSecret: string; refreshToken: string; calendarId: string },
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await this.fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        refresh_token: this.opts.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) throw new Error(`Google token refresh failed: HTTP ${res.status}`);
    const t = TokenResponse.parse(await res.json());
    this.token = { value: t.access_token, expiresAt: Date.now() + t.expires_in * 1000 };
    return t.access_token;
  }

  async eventsForDay(isoDate: string, timezone: string): Promise<CalendarEvent[]> {
    // Wide UTC window, then filter by local date — avoids tz arithmetic errors.
    const timeMin = new Date(`${isoDate}T00:00:00Z`);
    timeMin.setUTCHours(timeMin.getUTCHours() - 14);
    const timeMax = new Date(`${isoDate}T23:59:59Z`);
    timeMax.setUTCHours(timeMax.getUTCHours() + 14);
    const params = new URLSearchParams({
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "50",
      timeZone: timezone,
    });
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.opts.calendarId)}/events?${params}`;
    const res = await this.fetchFn(url, { headers: { authorization: `Bearer ${await this.accessToken()}` } });
    if (!res.ok) throw new Error(`Google Calendar request failed: HTTP ${res.status}`);
    const data = EventsResponse.parse(await res.json());
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    return data.items
      .filter((e) => e.status !== "cancelled")
      .map((e) => ({
        title: e.summary ?? "(bez naslova)",
        start: e.start.dateTime ?? e.start.date ?? "",
        end: e.end.dateTime ?? e.end.date ?? "",
        allDay: !e.start.dateTime,
        location: e.location,
        description: e.description?.slice(0, 500),
      }))
      .filter((e) => (e.allDay ? e.start === isoDate : fmt.format(new Date(e.start)) === isoDate));
  }
}

/** Never let a calendar outage break the briefing. */
export async function safeEvents(client: CalendarClient | null, isoDate: string, tz: string): Promise<CalendarEvent[] | null> {
  if (!client) return null;
  try {
    return await client.eventsForDay(isoDate, tz);
  } catch (err) {
    logger.warn("calendar fetch failed", { err: String(err) });
    return null;
  }
}
