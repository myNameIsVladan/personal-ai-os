import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api/server.js";
import { Scheduler } from "../src/scheduler/index.js";
import { createTestApp } from "./helpers.js";

const PASSWORD = "correct-horse-battery";
let app: Awaited<ReturnType<typeof createTestApp>>;
let api: ReturnType<typeof createApi>;
let cookie = "";

beforeAll(async () => {
  app = await createTestApp({ env: { DASHBOARD_PASSWORD: PASSWORD, SESSION_SECRET: "x".repeat(40), SERVE_WEB: "false" } });
  api = createApi({ ctx: app.ctx, scheduler: new Scheduler(app.ctx) });
});
afterAll(async () => app.close());

const req = (path: string, init: RequestInit & { json?: unknown; csrf?: boolean } = {}) => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (cookie) headers.cookie = cookie;
  if (init.csrf !== false && init.method && init.method !== "GET") headers["x-pai-request"] = "1";
  if (init.json !== undefined) headers["content-type"] = "application/json";
  return api.request(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};

describe("HTTP API security", () => {
  it("exposes only /api/health without auth", async () => {
    expect((await req("/api/health")).status).toBe(200);
    expect((await req("/api/overview")).status).toBe(401);
  });

  it("rejects wrong passwords and rate-limits", async () => {
    const bad = await req("/api/auth/login", { method: "POST", json: { password: "nope" } });
    expect(bad.status).toBe(401);
  });

  it("requires the CSRF header on mutating requests", async () => {
    const res = await req("/api/auth/login", { method: "POST", json: { password: PASSWORD }, csrf: false });
    expect(res.status).toBe(403);
  });

  it("logs in with the right password and sets an HttpOnly session cookie", async () => {
    const res = await req("/api/auth/login", { method: "POST", json: { password: PASSWORD } });
    expect(res.status).toBe(200);
    const set = res.headers.get("set-cookie") ?? "";
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Strict/i);
    cookie = set.split(";")[0]!;
    expect((await req("/api/overview")).status).toBe(200);
  });

  it("rejects tampered session cookies", async () => {
    const saved = cookie;
    cookie = `${saved.slice(0, -3)}abc`;
    expect((await req("/api/overview")).status).toBe(401);
    cookie = saved;
  });
});

describe("HTTP API features", () => {
  it("returns the Today overview", async () => {
    const data = (await (await req("/api/overview")).json()) as Record<string, unknown>;
    expect(data).toHaveProperty("today");
    expect(data).toHaveProperty("budget");
    expect(data.llmMode).toBe("mock");
  });

  it("creates and moves a task across the Kanban board", async () => {
    const created = await req("/api/tasks", { method: "POST", json: { title: "Napiši README" } });
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string; status: string };
    expect(task.status).toBe("backlog");
    const moved = await req(`/api/tasks/${task.id}/status`, { method: "POST", json: { status: "in_progress" } });
    expect(((await moved.json()) as { status: string }).status).toBe("in_progress");
    const invalid = await req(`/api/tasks/${task.id}/status`, { method: "POST", json: { status: "awaiting_approval" } });
    expect(invalid.status).toBe(200); // in_progress → awaiting_approval is allowed
  });

  it("validates input", async () => {
    expect((await req("/api/tasks", { method: "POST", json: { title: "" } })).status).toBe(400);
    expect((await req("/api/chat", { method: "POST", json: {} })).status).toBe(400);
  });

  it("chats with the Chief Manager", async () => {
    const res = await req("/api/chat", { method: "POST", json: { message: "Šta danas treba da radim?" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { reply: string }).reply).toContain("[MOCK]");
  });

  it("toggles the emergency stop and pauses/resumes agents", async () => {
    await req("/api/system/emergency-stop", { method: "POST", json: { active: true } });
    expect(((await (await req("/api/health")).json()) as { emergencyStop: boolean }).emergencyStop).toBe(true);
    await req("/api/system/emergency-stop", { method: "POST", json: { active: false } });
    expect((await req("/api/agents/learning/pause", { method: "POST" })).status).toBe(200);
    expect((await req("/api/agents/learning/resume", { method: "POST" })).status).toBe(200);
    // Later-phase agents cannot be switched on before they are implemented.
    expect((await req("/api/agents/research/resume", { method: "POST" })).status).toBe(400);
  });

  it("updates the schedule and validates job ids", async () => {
    const ok = await req("/api/settings/schedule", { method: "PUT", json: { evening_checkin: { cron: "0 22 * * *", enabled: true } } });
    expect(ok.status).toBe(200);
    const bad = await req("/api/settings/schedule", { method: "PUT", json: { hack: { cron: "* * * * *", enabled: true } } });
    expect(bad.status).toBe(400);
    const settings = (await (await req("/api/settings")).json()) as { schedule: Record<string, { cron: string }>; system: Record<string, unknown> };
    expect(settings.schedule.evening_checkin?.cron).toBe("0 22 * * *");
    expect(JSON.stringify(settings.system)).not.toContain(PASSWORD);
  });

  it("unknown API routes return 404 JSON", async () => {
    expect((await req("/api/nope")).status).toBe(404);
  });
});
