// PROCESS-STORM-OK — Gmail CLI subprocess wrapper (intentional Bun.spawn)
/**
 * Gmail CLI Wrapper
 *
 * Thin wrapper around the gmail-cli binary (absorbed from gmail-tools).
 * Fetches emails via subprocess, returns typed objects.
 */

import { auditLog } from "./audit.js";
import { join } from "path";
import { assertShown, onlyShown, type QuestionLimits } from "./mail-filter.js";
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

export interface DraftOptions {
  to: string;
  subject: string;
  body: string;
  from?: string;
  replyTo?: string;
}

async function runGmailCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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

/**
 * The results of a list. When the drop list of the account left messages out, the CLI puts them in `results` beside a
 * count; if nothing else was found, that is an error with this count, so that the bot never says that there is no mail.
 */
function parseResults<T>(stdout: string): T[] {
  let said: unknown;
  try {
    said = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (Array.isArray(said)) return said;
  const { results, left_out: left } = (said ?? {}) as { results?: T[]; left_out?: { why?: string } };
  if (!Array.isArray(results)) return [];
  if (left && results.length === 0) throw new Error(`Nothing to show, but ${left.why}`);
  return results;
}
/** The mail of a list that may be shown; the caller's filter (mail-filter.ts) decides last. */
const parseEmailJson = (stdout: string, until?: number): Promise<Email[]> => onlyShown(parseResults<Email>(stdout), (m) => m.id, until);

export async function fetchRecentEmails(hours: number): Promise<Email[]> {
  const { stdout, stderr, exitCode } = await runGmailCli(
    ["search", `newer_than:${hours}h`, "-n", "50", "--json"]
  );
  if (exitCode !== 0) {
    auditLog("gmail.error", { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail CLI failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return parseEmailJson(stdout);
}

export async function readEmail(messageId: string, limits?: QuestionLimits): Promise<string> {
  const { stdout, exitCode } = await runGmailCli(["read", messageId]);
  if (exitCode === PRIVATE_EXIT) {
    auditLog("gmail.read_private", { messageId });
    throw new Error(PRIVATE_READ_MESSAGE);
  }
  if (exitCode === PRIVATE_LIST_EXIT) throw new Error(PRIVATE_LIST_MESSAGE);
  if (exitCode === UNCHECKED_EXIT) throw new Error(UNCHECKED_READ_MESSAGE);
  if (stdout.trim()) await assertShown(messageId, [stdout], limits?.until);
  return stdout;
}

export async function searchEmails(query: string, count: number = 10, limits?: QuestionLimits): Promise<Email[]> {
  const { stdout, stderr, exitCode } = await runGmailCli(
    ["search", query, "-n", String(count), "--json"]
  );
  if (exitCode !== 0) {
    auditLog("gmail.search_error", { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail search failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return parseEmailJson(stdout, limits?.until);
}

export async function listInboxEmails(count: number = 10, limits?: QuestionLimits): Promise<Email[]> {
  const { stdout, stderr, exitCode } = await runGmailCli(
    ["list", "-n", String(count), "--json"]
  );
  if (exitCode !== 0) {
    auditLog("gmail.list_error", { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail list failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return parseEmailJson(stdout, limits?.until);
}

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

export async function listDrafts(count: number = 10): Promise<DraftSummary[]> {
  const { stdout, stderr, exitCode } = await runGmailCli(
    ["drafts", "-n", String(count), "--json"]
  );
  if (exitCode !== 0) {
    auditLog("gmail.drafts_error", { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail drafts failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return onlyShown(parseResults<DraftSummary>(stdout), (d) => d.messageId);
}

export async function createDraft(opts: DraftOptions, limits?: QuestionLimits): Promise<string> {
  if (opts.replyTo) await assertShown(opts.replyTo, [], limits?.until);
  limits?.signal.throwIfAborted(); // the chat was told that the question is over: no draft after that
  const args = ["draft", "--to", opts.to, "--subject", opts.subject, "--body", opts.body];
  if (opts.from) args.push("--from", opts.from);
  if (opts.replyTo) args.push("--reply-to", opts.replyTo);

  const { stdout, stderr, exitCode } = await runGmailCli(args);
  if (exitCode !== 0) {
    auditLog("gmail.draft_error", { exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail draft failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return stdout;
}

export async function deleteDraft(draftId: string): Promise<void> {
  const { stderr, exitCode } = await runGmailCli(["draft-delete", draftId]);
  if (exitCode !== 0) {
    auditLog("gmail.draft_delete_error", { draftId, exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail draft-delete failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
}

export async function updateDraft(draftId: string, opts: DraftOptions): Promise<string> {
  if (opts.replyTo) await assertShown(opts.replyTo);
  const args = ["draft-update", draftId, "--to", opts.to, "--subject", opts.subject, "--body", opts.body];
  if (opts.from) args.push("--from", opts.from);
  if (opts.replyTo) args.push("--reply-to", opts.replyTo);

  const { stdout, stderr, exitCode } = await runGmailCli(args);
  if (exitCode !== 0) {
    auditLog("gmail.draft_update_error", { draftId, exitCode, stderr: stderr.slice(0, 500) });
    throw new Error(`Gmail draft-update failed (exit ${exitCode}): ${stderr.slice(0, 200)}`);
  }
  return stdout;
}
