/**
 * Personal AI OS — single backend process:
 *   HTTP API + dashboard (Hono) · task runner · scheduler · Telegram bot · notification retries.
 * Runs independently of any Claude conversation as long as this process is up (systemd/Docker on the VPS).
 */
import { serve } from "@hono/node-server";
import { createApi } from "./api/server.js";
import { bootstrap } from "./bootstrap.js";
import { describeConfig, loadConfig } from "./config.js";
import { TelegramIntegration } from "./integrations/telegram.js";
import { errorMessage } from "./lib/errors.js";
import { logger } from "./lib/logger.js";
import { TaskRunner } from "./orchestration/runner.js";
import { Scheduler } from "./scheduler/index.js";

async function main() {
  const config = loadConfig();
  const isLocalHost = ["127.0.0.1", "localhost", "::1"].includes(config.HOST);
  if (!config.DASHBOARD_PASSWORD && !isLocalHost) {
    throw new Error("Refusing to expose the dashboard without DASHBOARD_PASSWORD. Set it or bind HOST=127.0.0.1.");
  }

  const { ctx, handle } = await bootstrap(config);
  logger.info("Personal AI OS starting", describeConfig(config));
  if (config.llmMode === "mock") logger.warn("LLM MOCK MODE — no ANTHROPIC_API_KEY. All agent output is simulated and labelled [MOCK].");
  if (!config.DASHBOARD_PASSWORD) logger.warn("Dashboard auth disabled (no DASHBOARD_PASSWORD) — only acceptable on localhost.");

  let runner: TaskRunner | null = null;
  let scheduler: Scheduler | null = null;
  let telegram: TelegramIntegration | null = null;
  let flushTimer: NodeJS.Timeout | null = null;

  if (config.WORKER_ENABLED) {
    runner = new TaskRunner(ctx, { concurrency: config.RUNNER_CONCURRENCY, pollSeconds: config.RUNNER_POLL_SECONDS });
    scheduler = new Scheduler(ctx);
    await scheduler.start();
    runner.start();
    if (config.telegramEnabled) {
      telegram = new TelegramIntegration(ctx, scheduler);
      telegram.start();
    }
    flushTimer = setInterval(() => ctx.notifier.flushPending().catch((e) => logger.warn("flush failed", { err: errorMessage(e) })), 60_000);
  }

  const app = createApi({ ctx, scheduler });
  const server = serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
    logger.info(`Dashboard & API: http://${config.HOST}:${info.port}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });
    if (flushTimer) clearInterval(flushTimer);
    scheduler?.stop();
    await telegram?.stop().catch(() => {});
    await runner?.stop();
    server.close();
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error("fatal startup error", { err: errorMessage(err) });
  process.exit(1);
});
