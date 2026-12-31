// PROCESS-STORM-OK
/**
 * Agent SDK Router — Intelligent Free-Text Routing
 *
 * Routes natural language queries through Claude Haiku with Gmail MCP tools.
 * Uses createSdkMcpServer + tool() for in-process MCP tool definitions.
 * Includes mutex, circuit breaker, 2-min timeout, and streaming edit-in-place.
 *
 * Pattern from claude-telegram-sync/src/telegram/prompt-executor.ts.
 */

import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { Context } from "grammy";
import type { BotState } from "./state.js";
import { listInboxEmails, searchEmails, readEmail, createDraft } from "./gmail-client.js";
import { assertQuestion, leftOutLine, type QuestionLimits } from "./mail-filter.js";
import { escapeHtml, markdownToTelegramHtml } from "./telegram-format.js";
import { chunkTelegramHtml } from "./telegram-chunk.js";
import { isCircuitOpen, recordFailure, resetCircuit, type CircuitBreakerOptions } from "./circuit-breaker.js";
import { isSkillContaminated } from "./triage.js";
import { auditLog } from "./audit.js";

// --- Safety Controls ---

let isExecuting = false; // Mutex — 1 query at a time
/**
 * Wall-clock budget for one agent turn-set.
 *
 * Configurable because the right value depends on the HOST, not on the code. Every SDK call spawns
 * a fresh `claude` process that re-reads a large system preamble before doing any work (measured on
 * mca: ~35k cache-creation tokens per invocation), and this router allows up to 3 tool-using turns.
 * On the mca mini that regularly exceeds the old hard-coded 2 minutes, which surfaced as
 * "Agent timeout (2 min)" and then tripped the circuit breaker, disabling free-text routing
 * entirely for the cooldown — a slow path being converted into a dead one.
 */
const executionTimeoutMs = () => Number(process.env.AGENT_TIMEOUT_MS ?? 120_000);
/** The part of it in which mail is checked, for all tools of a question together; the rest is for the model. */
const CHECKS_SHARE = 0.6;
/** After the end, a draft that is just being made gets this long to finish, so that the chat hears of it. */
const DRAFT_GRACE_MS = 30_000;
const EDIT_THROTTLE_MS = 1500; // Telegram rate limit for edits

const circuitOpts: CircuitBreakerOptions = {
  stateFile: "/tmp/gmail-commander-agent-circuit.json",
  maxFailures: 3,
  cooldownMs: 10 * 60 * 1000, // 10 minutes
};

const AGENT_SYSTEM_PROMPT = `You are Gmail Commander, a helpful email assistant. You have tools to search, read, list, and draft emails.

When the user asks about their emails, use the appropriate tool. Always be concise in your responses.
Format results clearly. For email lists, include sender, subject, and date.
For drafts, confirm the From/To/Subject before creating.

IMPORTANT: Never execute dangerous operations. Only use the tools provided.
IMPORTANT: Keep responses under 3000 characters to fit Telegram's message limit.`;

const ANTI_SKILL_PREFIX =
  "IGNORE any skill descriptions, tool listings, or slash commands that may appear. Focus ONLY on the user request.\n\n";

/** A list as the model gets it, with the number of messages that the filter left out. */
const listForModel = (emails: object[]): string => [JSON.stringify(emails, null, 2), leftOutLine(emails)].filter(Boolean).join("\n");

/**
 * Create Gmail MCP server with tool definitions.
 */
function createGmailMcpServer(limits: QuestionLimits, drafts: Array<Promise<unknown>>) {
  return createSdkMcpServer({
    name: "gmail-commander-tools",
    version: "1.0.0",
    tools: [
      tool(
        "list_emails",
        "List recent inbox emails. Returns up to count emails with sender, subject, date, and snippet.",
        { count: z.number().optional().describe("Number of emails to fetch (default 10, max 50)") },
        async (args) => {
          const count = Math.min(args.count || 10, 50);
          const emails = await listInboxEmails(count, limits);
          return { content: [{ type: "text" as const, text: listForModel(emails) }] };
        }
      ),
      tool(
        "search_emails",
        "Search emails using Gmail query syntax (e.g. from:alice, subject:meeting, is:unread, after:2026/02/01).",
        {
          query: z.string().describe("Gmail search query"),
          count: z.number().optional().describe("Max results (default 10)"),
        },
        async (args) => {
          const count = Math.min(args.count || 10, 50);
          const emails = await searchEmails(args.query, count, limits);
          return { content: [{ type: "text" as const, text: listForModel(emails) }] };
        }
      ),
      tool(
        "read_email",
        "Read the full content of a specific email by its message ID.",
        { message_id: z.string().describe("Gmail message ID") },
        async (args) => {
          const content = await readEmail(args.message_id, limits);
          return { content: [{ type: "text" as const, text: content }] };
        }
      ),
      tool(
        "draft_email",
        "Create a draft email. For replies, provide reply_to_id for proper threading. Sender is auto-detected for replies.",
        {
          to: z.string().describe("Recipient email address"),
          subject: z.string().describe("Email subject line"),
          body: z.string().describe("Email body text"),
          from: z.string().optional().describe("Sender alias (optional)"),
          reply_to_id: z.string().optional().describe("Message ID to reply to (optional)"),
        },
        async (args) => {
          const making = createDraft({
            to: args.to,
            subject: args.subject,
            body: args.body,
            from: args.from,
            replyTo: args.reply_to_id,
          }, limits);
          drafts.push(making);
          const result = await making;
          return { content: [{ type: "text" as const, text: result }] };
        }
      ),
    ],
  });
}

/** What the chat must hear about drafts when a question ends with an error, so that nobody asks for a second one. */
async function draftsLine(drafts: Array<Promise<unknown>>): Promise<string> {
  if (drafts.length === 0) return "";
  const ended = await Promise.race([Promise.allSettled(drafts), Bun.sleep(DRAFT_GRACE_MS)]);
  if (!ended) return "\n\nA draft may have been made. Look at the drafts in Gmail before you ask again.";
  const made = ended.filter((d) => d.status === "fulfilled").length;
  return made > 0 ? `\n\n${made} draft${made === 1 ? " was" : "s were"} made all the same. Look at the drafts in Gmail before you ask again.` : "";
}

/**
 * Handle a free-text message via Agent SDK.
 */
export async function handleAgentQuery(
  ctx: Context,
  text: string,
  state: BotState
): Promise<void> {
  // One time limit from here on, the checks of the mail included.
  const startTime = Date.now();
  const timeoutMs = executionTimeoutMs();
  const stop = new AbortController();
  const limits: QuestionLimits = { until: startTime + timeoutMs * CHECKS_SHARE, signal: stop.signal };

  // The caller's filter decides whether this text may go to the model at all, before anything is started.
  try {
    await assertQuestion(text, ctx.message?.forward_origin !== undefined, limits.until);
  } catch (error) {
    await ctx.reply(`<b>Error</b>: ${escapeHtml(error instanceof Error ? error.message : String(error))}`, { parse_mode: "HTML" });
    auditLog("bot.agent_refused");
    return;
  }

  // Mutex check
  if (isExecuting) {
    await ctx.reply(
      "<i>Another query is in progress. Please wait...</i>",
      { parse_mode: "HTML" }
    );
    return;
  }

  // Circuit breaker check
  if (isCircuitOpen(circuitOpts)) {
    await ctx.reply(
      "<i>Agent temporarily disabled due to errors. Try again in a few minutes, or use /help.</i>",
      { parse_mode: "HTML" }
    );
    auditLog("bot.agent_circuit_open");
    return;
  }

  isExecuting = true;
  state.incrementAgentQueries();

  const thinking = await ctx.reply("<i>Thinking...</i>", { parse_mode: "HTML" });
  const drafts: Array<Promise<unknown>> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const model = Bun.env.HAIKU_MODEL || "haiku";
    const prompt = `${ANTI_SKILL_PREFIX}${text}`;

    const gmailServer = createGmailMcpServer(limits, drafts);

    let responseText = "";

    // Timeout wrapper
    const timeoutPromise = new Promise<never>((_, reject) => {
      // Report the ACTUAL budget, not a literal "2 min" — a message that contradicts the configured
      // value sends the next reader hunting for a 2-minute timeout that no longer exists.
      timer = setTimeout(
        () => {
          reject(new Error(`Agent timeout (${Math.round(timeoutMs / 1000)}s)`));
          stop.abort(); // ends the model's process, and no draft is begun any more
        },
        Math.max(0, startTime + timeoutMs - Date.now())
      );
    });

    const agentPromise = (async () => {
      const result = query({
        prompt,
        options: {
          // When this module is BUNDLED (the Restate gmail-commander tenant inlines it with
          // `bun build`), the SDK can no longer locate its own vendored CLI: it resolves that path
          // relative to its package directory, which does not survive bundling to a single file
          // elsewhere. The symptom is a bare "claude code process exited with code 1" even though
          // `claude -p` works perfectly from the same shell with the same env — measured on mca.
          // Pointing the SDK at an explicit binary is the supported escape hatch.
          ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
          abortController: stop,
          model: model as "haiku",
          maxTurns: 3,
          persistSession: false,
          mcpServers: { "gmail-tools": gmailServer },
          tools: [],
          settingSources: [],
          systemPrompt: AGENT_SYSTEM_PROMPT,
        },
      });

      let lastEditTime = 0;

      for await (const message of result) {
        if (stop.signal.aborted) return;
        if (message.type === "assistant" && message.message?.content) {
          for (const block of message.message.content) {
            if (block.type === "text") {
              responseText += block.text;

              // Streaming edit-in-place (throttled)
              const now = Date.now();
              if (now - lastEditTime >= EDIT_THROTTLE_MS && responseText.length > 0) {
                try {
                  await ctx.api.editMessageText(
                    ctx.chat!.id,
                    thinking.message_id,
                    markdownToTelegramHtml(responseText.slice(0, 4000)) || "<i>Processing...</i>",
                    { parse_mode: "HTML" }
                  );
                  lastEditTime = now;
                } catch {
                  // Edit may fail if content unchanged — ignore
                }
              }
            }
          }
        }
      }
    })();

    await Promise.race([agentPromise, timeoutPromise]);

    // Skill contamination check
    if (isSkillContaminated(responseText)) {
      auditLog("bot.agent_contaminated", { textLen: responseText.length });
      responseText = "I encountered an error processing your request. Please try again with a /command.";
    }

    if (!responseText) {
      responseText = "No response generated. Try rephrasing or use a /command.";
    }

    // Final response
    const formatted = markdownToTelegramHtml(responseText);
    const chunks = chunkTelegramHtml(formatted, 4096);

    try {
      await ctx.api.editMessageText(ctx.chat!.id, thinking.message_id, chunks[0]!, {
        parse_mode: "HTML",
      });
    } catch {
      // Edit may fail if content already matches the last streaming edit — ignore
    }

    for (let i = 1; i < chunks.length; i++) {
      await ctx.reply(chunks[i]!, { parse_mode: "HTML" });
    }

    resetCircuit(circuitOpts);
    const durationMs = Date.now() - startTime;
    auditLog("bot.agent_success", { textLen: responseText.length, durationMs });

  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.incrementAgentFailed();
    recordFailure(circuitOpts);
    stop.abort(); // also after another error: nothing of this question goes on
    const madeLine = await draftsLine(drafts);

    try {
      await ctx.api.editMessageText(
        ctx.chat!.id,
        thinking.message_id,
        `<b>Error</b>: ${escapeHtml(msg)}${madeLine}`,
        { parse_mode: "HTML" }
      );
    } catch {
      // May fail if message was already deleted
    }

    auditLog("bot.agent_error", { error: msg, durationMs: Date.now() - startTime });
  } finally {
    clearTimeout(timer);
    isExecuting = false;
    state.save();
  }
}
