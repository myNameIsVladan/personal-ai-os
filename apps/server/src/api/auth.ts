/**
 * Single-user dashboard auth: password → HMAC-signed session cookie (HttpOnly, SameSite=Strict).
 * Mutating requests must also carry `X-PAI-Request: 1` (CSRF defence; browsers cannot add it cross-site
 * without a CORS preflight, which we never allow).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.js";

const COOKIE = "pai_session";
const TTL_MS = 14 * 86_400_000;

export class Auth {
  private readonly secret: Buffer;
  private failures = new Map<string, number[]>();

  constructor(private readonly config: Config) {
    this.secret = config.SESSION_SECRET ? Buffer.from(config.SESSION_SECRET) : randomBytes(32);
  }

  /** Auth is disabled only in local development without a password (server bound to localhost). */
  get enabled(): boolean {
    return Boolean(this.config.DASHBOARD_PASSWORD);
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }

  issue(): string {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + TTL_MS, n: randomBytes(8).toString("hex") })).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  verify(token: string | undefined): boolean {
    if (!token) return false;
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return false;
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
    try {
      const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp: number };
      return typeof exp === "number" && exp > Date.now();
    } catch {
      return false;
    }
  }

  checkPassword(password: string): boolean {
    const expected = Buffer.from(this.config.DASHBOARD_PASSWORD ?? "");
    const given = Buffer.from(password);
    return expected.length > 0 && expected.length === given.length && timingSafeEqual(expected, given);
  }

  /** Max 5 failed logins per IP per 15 minutes. */
  isRateLimited(ip: string): boolean {
    const now = Date.now();
    const list = (this.failures.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    this.failures.set(ip, list);
    return list.length >= 5;
  }

  recordFailure(ip: string) {
    this.failures.set(ip, [...(this.failures.get(ip) ?? []), Date.now()]);
  }

  setSession(c: Context) {
    setCookie(c, COOKIE, this.issue(), {
      httpOnly: true,
      sameSite: "Strict",
      secure: this.config.NODE_ENV === "production",
      path: "/",
      maxAge: TTL_MS / 1000,
    });
  }

  clearSession(c: Context) {
    deleteCookie(c, COOKIE, { path: "/" });
  }

  isAuthenticated(c: Context): boolean {
    return !this.enabled || this.verify(getCookie(c, COOKIE));
  }

  middleware(): MiddlewareHandler {
    return async (c, next) => {
      const path = c.req.path;
      if (path === "/api/health" || path === "/api/auth/login" || path === "/api/auth/status") return next();
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-pai-request") !== "1") {
        return c.json({ error: "Missing X-PAI-Request header" }, 403);
      }
      if (!this.isAuthenticated(c)) return c.json({ error: "Unauthorized" }, 401);
      return next();
    };
  }
}
