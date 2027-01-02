// PROCESS-STORM-OK — Telegram bot daemon entry point (grammY long polling)
/**
 * Gmail Commander Bot — Telegram Bot Daemon
 *
 * Always-on daemon using grammY long polling.
 * Provides slash commands for reading email and AI-powered free-text routing. It writes no mail (lib/read-only.ts).
 */

import { createTelegramBot, loadBotCredentials } from "./lib/bot-factory.js";
import { registerCommands, setCommandMenu } from "./lib/commands.js";
import { registerCallbacks } from "./lib/callbacks.js";
import { loadBotState } from "./lib/state.js";
import { auditLog } from "./lib/audit.js";
import { setClaudeStart, type ClaudeStart } from "./lib/claude-start.js";
import { setMailFilter, type MailFilter } from "./lib/mail-filter.js";
import { handleAgentQuery } from "./lib/agent-router.js";
import { acquireLock, releaseLock } from "./lib/session-guard.js";

// --- Configuration ---

const PID_FILE = "/tmp/gmail-commander-bot.pid";

// The audit dir and state file resolve in lib/audit.ts and lib/state.ts: AUDIT_DIR and
// BOT_STATE_FILE when set (the mca tenant sets both), else ~/.local/state/gmail-commander/.

// --- Main ---

/**
 * Build the fully-wired bot WITHOUT starting a transport.
 *
 * Extracted so there is exactly ONE definition of "what this bot does" shared by two very different
 * runtimes: the standalone long-polling daemon below, and the Restate `GmailBot` tenant on the mca
 * mini, which owns its own durable poll chain and feeds updates in via `bot.handleUpdate()`.
 * Duplicating the wiring into the tenant was the obvious alternative and was rejected: two copies would
 * drift silently, with the divergence only ever showing up as a user-visible misbehaviour in one of them.
 *
 * Deliberately does NOT: acquire the PID lock, install signal handlers, start polling, or register
 * the periodic timers. Those belong to whoever owns the process lifecycle.
 *
 * `mailFilter` is a rule of the caller about the mail (lib/mail-filter.ts). It is given back, so that a caller can prove
 * that this version of the plugin knows it: an older one ignores the argument and gives nothing back. `claudeStart` says
 * in which folder and with which variables each Claude starts (lib/claude-start.ts), and is given back for the same reason.
 */
export async function buildBot({ mailFilter, claudeStart }: { mailFilter?: MailFilter; claudeStart?: ClaudeStart } = {}) {
  setMailFilter(mailFilter);
  setClaudeStart(claudeStart);
  const config = loadBotCredentials();
  const bot = createTelegramBot(config);
  const state = loadBotState();

  // Register commands and callbacks
  registerCommands(bot, state, config.chatId);
  registerCallbacks(bot);

  // Everything that is no command is a question for the model.
  bot.on("message:text", (ctx) => handleAgentQuery(ctx, ctx.message.text, state));

  // Register native menu commands.
  //
  // NON-FATAL BY DESIGN. This is a NETWORK call, and letting it throw out of startup is what made
  // the laptop daemon crash-loop: `Fatal: Network request for 'setMyCommands' failed!` → exit 1 →
  // KeepAlive relaunch → repeat, every time the lid closed or wifi flapped. The command MENU is a
  // cosmetic affordance in Telegram's UI; every command still works without it. Trading a working
  // bot for a pretty menu was never the right trade.
  try {
    await setCommandMenu(bot);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    auditLog("bot.command_menu_failed", { error: msg });
    console.error(`Command menu registration failed (non-fatal, commands still work): ${msg}`);
  }

  return { bot, state, config, mailFilter, claudeStart };
}

async function main() {
  if (!acquireLock(PID_FILE)) {
    console.error("Another gmail-commander-bot instance is running. Exiting.");
    process.exit(1);
  }

  // Graceful shutdown
  const cleanup = () => {
    releaseLock(PID_FILE);
    auditLog("bot.shutdown");
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  try {
    const { bot, state, config } = await buildBot();

    auditLog("bot.started", { chatId: config.chatId });
    console.error(`Gmail Commander Bot started (chat: ${config.chatId})`);

    // Start long polling
    bot.start({
      onStart: () => console.error("Bot is now polling..."),
    });

    // Periodic state save (every 5 min)
    setInterval(() => state.save(), 5 * 60_000);

  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    auditLog("bot.startup_error", { error: msg });
    console.error(`Fatal: ${msg}`);
    releaseLock(PID_FILE);
    process.exit(1);
  }
}

// Only take over the process when RUN as a script. Importing this module (the Restate GmailBot
// tenant does exactly that, to reuse buildBot) must never acquire the PID lock or start a second
// long-poll — Telegram permits only ONE getUpdates consumer per token, so an accidental import
// would silently fight the real poller and make both unreliable.
if (import.meta.main) {
  main();
}
