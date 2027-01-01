// PROCESS-STORM-OK — Gmail CLI subprocess wrapper (intentional Bun.spawn)
/**
 * Gmail CLI Wrapper
 *
 * Thin wrapper around the gmail-cli binary (absorbed from gmail-tools).
 * Fetches emails via subprocess, returns typed objects.
 */

import { auditLog } from "./audit.js";
import { join } from "path";
import { alsoLeftOut, assertShown, onlyShown } from "./mail-filter.js";
import { assertReadCommand, type ReadCommand } from "./read-only.js";
import { PRIVATE_EXIT, PRIVATE_LIST_EXIT, UNCHECKED_EXIT } from "../gmail-cli/lib/private-addresses.ts";

/**
 * Private addresses: the CLI leaves private mail out of every list (a count on stderr) and refuses a
 * direct read with PRIVATE_EXIT. The bot shows that refusal as a message, never an empty read view.
 */
export const PRIVATE_READ_MESSAGE = "This message is private: only the owner reads it.";
export const PRIVATE_LIST_MESSAGE = "The private-address list cannot be read, so no mail is shown until it is fixed.";
export const UNCHECKED_READ_MESSAGE = "This message could not be checked for private addresses, so it is not shown. If trying again in a minute does not help, look at it in Gmail.";

/**
 * Resolve the gmail CLI: scripts/gmail-cli/gmail, the tracked launcher that runs the compiled gmail-bin
 * when it is built and current and `bun cli.ts` otherwise.
 *
 * GMAIL_CLI_BIN overrides the location. The default below assumes a marketplace-installed plugin on
 * the operator's own Mac, which is true for interactive use and FALSE anywhere the plugin is merely
 * imported — notably the Restate `gmail-commander` tenant on the mca mini, which bundles this module
 * but has no `~/.claude/plugins` tree. Before the override existed, every Gmail-touching command on
 * that host failed with `ENOENT ... posix_spawn '/Users/mca/.claude/plugins/.../gmail-cli/gmail'`,
 * while /help and /status (which touch no Gmail) worked — an unusually misleading partial outage.
 */
function getGmailCli(): string {
  const override = process.env.GMAIL_CLI_BIN;
  if (override) return override;

  const pluginPath = join(
    process.env.HOME || "~",
    ".claude", "plugins", "marketplaces", "cc-skills",
    "plugins", "gmail-commander", "scripts", "gmail-cli", "gmail"
  );
  return pluginPath;
}

export interface InlineImage {
  attachmentId: string;
  mimeType: string;
  filename: string;
  contentId: string;
  size: number;
  partId: string;
}

export interface Email {
  id: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  labels: string[];
  snippet: string;
  inlineImages?: InlineImage[];
}

async function runGmailCli(...args: [ReadCommand, ...string[]]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  assertReadCommand(args[0]);
  const opUuid = Bun.env.GMAIL_OP_UUID;
  if (!opUuid) throw new Error("GMAIL_OP_UUID not set");

  const proc = Bun.spawn([getGmailCli(), ...args], {
    env: { ...process.env, GMAIL_OP_UUID: opUuid },
    stdout: "pipe",
    stderr: "pipe",
  });

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

/** The `gmail` program's exit code for a list that it could not complete: what it prints is right, and it says what is missing. */
const PARTIAL_EXIT = 8;

/**
 * The results of a list. When the drop list of the account left messages out, the CLI puts them in `results` beside a
 * count; if nothing else was found, that is an error with this count, so that the bot never says that there is no mail.
 * `why`: what the CLI says about a list that is not complete. An answer that has another form than its exit code says is an error.
 */
function parseResults<T>(stdout: string, partial: boolean): { results: T[]; why: string } {
  let said: unknown;
  try {
    said = JSON.parse(stdout);
  } catch {
    said = undefined;
  }
  const { complete, results, left_out: left, why } = (said && !Array.isArray(said) ? said : {}) as { complete?: boolean; results?: T[]; left_out?: { why?: string }; why?: string };
  if (partial) {
    if (complete !== false || !Array.isArray(results) || typeof why !== "string" || !why) throw new Error("The list is not complete, and its answer could not be read, so nothing is shown.");
    return { results, why: [...(left?.why ? [left.why] : []), why].join(" ") };
  }
  if (Array.isArray(said)) return { results: said as T[], why: "" };
  if (!Array.isArray(results)) return { results: [], why: "" };
  if (left && results.length === 0) throw new Error(`Nothing to show, but ${left.why}`);
  return { results, why: "" };
}

/**
 * One list of the `gmail` program: the mail that may be shown, where the caller's filter (mail-filter.ts) decides last. A
 * list that is not complete is shown with the program's own words about it, for the chat and for the model (`leftOutLine`).
 */
async function listOf<T extends object>(what: { log: string; error: string }, args: [ReadCommand, ...string[]], idOf: (item: T) => string, until?: number): Promise<T[]> {
  const { stdout, stderr, exitCode } = await runGmailCli(...args, "--json");
  if (exitCode !== 0 && exitCode !== PARTIAL_EXIT) {
    auditLog(what.log, { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`${what.error} (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  const { results, why } = parseResults<T>(stdout, exitCode === PARTIAL_EXIT);
  const shown = await onlyShown(results, idOf, until);
  if (why) alsoLeftOut(shown, why);
  return shown;
}
const byId = (m: Email) => m.id;

export const fetchRecentEmails = (hours: number): Promise<Email[]> => listOf({ log: "gmail.error", error: "Gmail CLI failed" }, ["search", `newer_than:${hours}h`, "-n", "50"], byId);

export async function readEmail(messageId: string, until?: number): Promise<string> {
  const { stdout, exitCode } = await runGmailCli("read", messageId);
  if (exitCode === PRIVATE_EXIT) {
    auditLog("gmail.read_private", { messageId });
    throw new Error(PRIVATE_READ_MESSAGE);
  }
  if (exitCode === PRIVATE_LIST_EXIT) throw new Error(PRIVATE_LIST_MESSAGE);
  if (exitCode === UNCHECKED_EXIT) throw new Error(UNCHECKED_READ_MESSAGE);
  if (stdout.trim()) await assertShown(messageId, [stdout], until);
  return stdout;
}

export const searchEmails = (query: string, count: number = 10, until?: number): Promise<Email[]> => listOf({ log: "gmail.search_error", error: "Gmail search failed" }, ["search", query, "-n", String(count)], byId, until);

export const listInboxEmails = (count: number = 10, until?: number): Promise<Email[]> => listOf({ log: "gmail.list_error", error: "Gmail list failed" }, ["list", "-n", String(count)], byId, until);

export interface DraftSummary {
  draftId: string;
  messageId: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  snippet: string;
  date: string;
}

export const listDrafts = (count: number = 10): Promise<DraftSummary[]> => listOf<DraftSummary>({ log: "gmail.drafts_error", error: "Gmail drafts failed" }, ["drafts", "-n", String(count)], (d) => d.messageId);
