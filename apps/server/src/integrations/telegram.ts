/**
 * Telegram bot (long polling — works behind NAT, no webhook/domain needed).
 * Access control: only TELEGRAM_ALLOWED_CHAT_ID can use the bot. Everyone else only gets their chat id on /start.
 */
import { desc, eq } from "drizzle-orm";
import { Bot, GrammyError } from "grammy";
import { answerCheckin, isCheckinActive, productivityStats } from "../agents/accountability.js";
import { chatWithChief } from "../agents/chief.js";
import type { AppContext } from "../context.js";
import { agents, dailyPlans } from "../db/schema.js";
import { errorMessage } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { localDate } from "../lib/time.js";
import { audit } from "../security/audit.js";
import { isEmergencyStopped, setSetting } from "../services/settings.js";
import type { Scheduler } from "../scheduler/index.js";

const MAX_LEN = 4000;

export function splitMessage(text: string, max = MAX_LEN): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export class TelegramIntegration {
  private bot: Bot;
  private allowedChatId: string | undefined;
  /** Simple flood protection: max messages per minute handled from the allowed chat. */
  private recent: number[] = [];

  constructor(
    private readonly ctx: AppContext,
    private readonly scheduler: Scheduler | null,
  ) {
    this.bot = new Bot(ctx.config.TELEGRAM_BOT_TOKEN!);
    this.allowedChatId = ctx.config.TELEGRAM_ALLOWED_CHAT_ID;
    this.setup();
  }

  async send(text: string) {
    if (!this.allowedChatId) throw new Error("TELEGRAM_ALLOWED_CHAT_ID is not set");
    for (const part of splitMessage(text)) {
      try {
        await this.bot.api.sendMessage(this.allowedChatId, part, { parse_mode: "Markdown" });
      } catch (err) {
        // LLM text can contain characters that break Markdown — retry as plain text.
        if (err instanceof GrammyError && err.error_code === 400) await this.bot.api.sendMessage(this.allowedChatId, part);
        else throw err;
      }
    }
  }

  private async reply(chatCtx: { reply: (t: string) => Promise<unknown> }, text: string) {
    for (const part of splitMessage(text)) await chatCtx.reply(part);
  }

  private setup() {
    const { bot, ctx } = this;

    bot.command("start", async (c) => {
      const id = String(c.chat.id);
      if (this.allowedChatId && id === this.allowedChatId) {
        await c.reply("Personal AI OS je povezan. Komande: /today /plan /status /checkin /stop /resume. Možeš i slobodno pisati Chief Manageru.");
      } else {
        await c.reply(`Tvoj chat ID je: ${id}\nUpiši ga kao TELEGRAM_ALLOWED_CHAT_ID u .env i restartuj server.`);
      }
    });

    // Access control for everything below.
    bot.use(async (c, next) => {
      if (!this.allowedChatId || String(c.chat?.id) !== this.allowedChatId) {
        if (c.chat) logger.warn("telegram: rejected message from unknown chat", { chatId: c.chat.id });
        return;
      }
      const now = Date.now();
      this.recent = this.recent.filter((t) => now - t < 60_000);
      if (this.recent.length >= 20) {
        await c.reply("Previše poruka u minuti — sačekaj malo.");
        return;
      }
      this.recent.push(now);
      await next();
    });

    bot.command("help", (c) =>
      c.reply("/today — današnji plan\n/plan — generiši plan sada\n/status — agenti, budžet, napredak\n/checkin — pokreni večernji check-in\n/stop — emergency stop\n/resume — nastavi rad"),
    );

    bot.command("today", async (c) => {
      const plan = (await ctx.db.select().from(dailyPlans).where(eq(dailyPlans.date, localDate(ctx.config.TIMEZONE))).limit(1))[0];
      await this.reply(c, plan ? plan.content : "Za danas još nema plana. Pošalji /plan da ga generišem.");
    });

    bot.command("plan", async (c) => {
      if (!this.scheduler) return void (await c.reply("Scheduler nije aktivan."));
      const id = await this.scheduler.trigger("morning_briefing");
      await c.reply(id ? "Pripremam plan — stiže za minut." : "Plan nije pokrenut (emergency stop je aktivan?).");
    });

    bot.command("checkin", async (c) => {
      if (!this.scheduler) return void (await c.reply("Scheduler nije aktivan."));
      await this.scheduler.trigger("evening_checkin");
    });

    bot.command("status", async (c) => {
      const [b, s, ag, stopped] = await Promise.all([ctx.llm.budgetStatus(), productivityStats(ctx, 7), ctx.db.select().from(agents).orderBy(desc(agents.phase)), isEmergencyStopped(ctx.db)]);
      const active = ag.filter((a) => a.status === "active").map((a) => a.id).join(", ");
      await c.reply(
        [
          stopped ? "🛑 EMERGENCY STOP je aktivan" : "✅ Sistem radi",
          `Aktivni agenti: ${active || "nijedan"}`,
          `AI budžet: $${b.spentUsd.toFixed(2)} / $${b.limitUsd.toFixed(2)} (${b.percent}%)${ctx.llm.isMock ? " — MOCK režim" : ""}`,
          `Posljednjih 7 dana: ${Math.round(s.minutesWorked / 60)}h rada, ${s.tasksCompleted} završenih zadataka, ${s.lessonsCompleted} lekcija, niz ${s.streak} dana`,
        ].join("\n"),
      );
    });

    bot.command("stop", async (c) => {
      await setSetting(ctx.db, "emergency_stop", true);
      await audit(ctx.db, "user", "emergency_stop.on", { type: "system" }, { via: "telegram" });
      await c.reply("🛑 Emergency stop aktiviran. Agenti i zakazani poslovi su zaustavljeni. /resume za nastavak.");
    });

    bot.command("resume", async (c) => {
      await setSetting(ctx.db, "emergency_stop", false);
      await audit(ctx.db, "user", "emergency_stop.off", { type: "system" }, { via: "telegram" });
      ctx.kickRunner?.();
      await c.reply("✅ Sistem nastavlja sa radom.");
    });

    bot.on("message:text", async (c) => {
      const text = c.message.text;
      if (text.startsWith("/")) return void (await c.reply("Nepoznata komanda. /help"));
      try {
        if (await isCheckinActive(ctx)) {
          const answer = await answerCheckin(ctx, text, "telegram");
          if (answer) return void (await this.reply(c, answer));
        }
        await c.replyWithChatAction("typing");
        const res = await chatWithChief(ctx, text, "telegram");
        const extras = [
          res.createdTasks.length ? `\n\n📝 Dodato: ${res.createdTasks.map((t) => t.title).join("; ")}` : "",
          res.delegated.length ? `\n🤖 Delegirano: ${res.delegated.map((t) => `${t.title} → ${t.agentId}`).join("; ")}` : "",
          res.notes.length ? `\nℹ️ ${res.notes.join(" ")}` : "",
        ].join("");
        await this.reply(c, res.reply + extras);
      } catch (err) {
        logger.error("telegram handler failed", { err: errorMessage(err) });
        await c.reply(`Greška: ${errorMessage(err).slice(0, 300)}`);
      }
    });

    bot.catch((err) => logger.error("telegram bot error", { err: errorMessage(err.error) }));
  }

  start() {
    if (this.allowedChatId) this.ctx.notifier.setSender((text) => this.send(text));
    else logger.warn("TELEGRAM_ALLOWED_CHAT_ID not set — send /start to the bot to get your chat id");
    void this.bot.start({ onStart: (me) => logger.info("telegram bot started", { username: me.username }) }).catch((err) => logger.error("telegram polling stopped", { err: errorMessage(err) }));
  }

  async stop() {
    this.ctx.notifier.setSender(null);
    await this.bot.stop();
  }
}
