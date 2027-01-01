// PROCESS-STORM-OK
/**
 * Inline Keyboard Callback Handlers
 *
 * Handles the Read buttons of an email list.
 * Pattern from claude-telegram-sync/src/telegram/commands.ts.
 */

import { Bot } from "grammy";
import { getCallbackData } from "./commands.js";
import { readEmail } from "./gmail-client.js";
import { READ_ONLY_MESSAGE } from "./read-only.js";
import { escapeHtml, formatEmailReadView } from "./telegram-format.js";
import { chunkTelegramHtml } from "./telegram-chunk.js";
import { auditLog } from "./audit.js";
import { InlineKeyboard } from "grammy";

/**
 * Register callback query handlers.
 */
export function registerCallbacks(bot: Bot) {
  // Handle read:<index> — read an email from the list
  bot.callbackQuery(/^read:(\d+)$/, async (ctx) => {
    const index = ctx.match![1]!;
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    const data = getCallbackData(chatId, index);
    if (!data) {
      await ctx.answerCallbackQuery({ text: "Session expired. Use /inbox again." });
      return;
    }

    await ctx.answerCallbackQuery({ text: `Reading email...` });

    try {
      const content = await readEmail(data.messageId);

      const keyboard = new InlineKeyboard()
        .url("Open in Gmail", `https://mail.google.com/mail/u/0/#inbox/${data.messageId}`);

      const formatted = formatEmailReadView(content);
      const chunks = chunkTelegramHtml(formatted, 4096);

      // First chunk with buttons
      await ctx.reply(chunks[0]!, {
        parse_mode: "HTML",
        reply_markup: keyboard,
      });

      // Additional chunks without buttons
      for (let i = 1; i < chunks.length; i++) {
        await ctx.reply(chunks[i]!, { parse_mode: "HTML" });
      }

      auditLog("bot.callback_read", { messageId: data.messageId });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await ctx.reply(`<b>Error reading email</b>: ${escapeHtml(msg)}`, { parse_mode: "HTML" });
      auditLog("bot.callback_read_error", { error: msg });
    }
  });

  // A Reply button that an earlier version left in the chat: it answers, and nothing else happens.
  bot.callbackQuery(/^reply/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {}); // Telegram refuses this for an old press; the answer below still comes
    await ctx.reply(READ_ONLY_MESSAGE);
  });
}
