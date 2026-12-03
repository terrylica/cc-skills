// PROCESS-STORM-OK
/**
 * Telegram Bot Factory (grammY)
 *
 * Creates and configures Telegram bot with HTML formatting and rate limiting.
 * Pattern from claude-telegram-sync/src/telegram/bot.ts.
 */

import { Bot } from "grammy";
import { withBotFooter } from "./bot-footer.js";
import { limit } from "@grammyjs/ratelimiter";

export interface BotConfig {
  token: string;
  chatId: number;
  rateLimit?: {
    timeFrame?: number;
    limit?: number;
  };
}

export function createTelegramBot(config: BotConfig): Bot {
  const bot = new Bot(config.token);
  // Every sendMessage / editMessageText ends with the one italic footer line, the bot in it (bot-footer.ts). The line is HTML
  // (or MarkdownV2), so a plain-text message is escaped and sent in parse mode HTML.
  bot.api.config.use(async (prev, method, payload, signal) => {
    if ((method === "sendMessage" || method === "editMessageText") && typeof (payload as any).text === "string") {
      const mode = (payload as any).parse_mode as string | undefined;
      const plain = mode === undefined && (payload as any).entities === undefined;
      const body = plain
        ? (payload as any).text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        : (payload as any).text;
      const text = await withBotFooter(body, {
        token: config.token,
        name: Bun.env.ORCA_BOT_NAME ?? "Gmail Commander",
        html: plain || mode === "HTML",
        markdownV2: mode === "MarkdownV2",
      });
      return prev(method, { ...payload, text, ...(plain ? { parse_mode: "HTML" } : {}) } as typeof payload, signal);
    }
    return prev(method, payload, signal);
  });

  const rateLimitConfig = config.rateLimit ?? {
    timeFrame: 1000,
    limit: 30, // Telegram's per-second limit
  };

  bot.use(
    limit({
      timeFrame: rateLimitConfig.timeFrame,
      limit: rateLimitConfig.limit,
      onLimitExceeded: async (ctx) => {
        console.error("Rate limit exceeded", {
          chatId: ctx.chat?.id,
          updateId: ctx.update.update_id,
        });
      },
    })
  );

  return bot;
}

export function loadBotCredentials(): BotConfig {
  const token = Bun.env.TELEGRAM_BOT_TOKEN || "";
  const chatId = parseInt(Bun.env.TELEGRAM_CHAT_ID || "0", 10);

  if (!token) throw new Error("Missing TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("Missing TELEGRAM_CHAT_ID");

  return { token, chatId };
}
