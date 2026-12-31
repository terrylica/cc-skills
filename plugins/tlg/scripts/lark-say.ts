#!/usr/bin/env bun
// lark-say — the one sender for every agent-sent Lark (Larksuite IM) message posted as the owner (2026-12-13): the
// provenance footer, a request ledger and a read-back, around the official `lark-cli` signed in as the owner.
//
//   lark-say send  (--chat-id oc_… | --user-id ou_…) --text-file <f|-> [--plain] [--item <n>] [--context <label>]
//   lark-say reply --message-id om_… [--reply-in-thread] --text-file <f|-> [--plain] [--item <n>] [--context <label>]
//   lark-say ledger show [--ref lk:xxxxxx] [--since 24h|ISO] [--limit N] [--all] [--json] | ledger path | ledger reconcile
//   lark-say spec                       the machine-readable command, flag and exit-code list (JSON)
//
// Transport: `lark-cli im +messages-send|+messages-reply --as user --msg-type post --content - --idempotency-key <key>`,
// the content on stdin (never argv). Confirmation: `lark-cli api GET /open-apis/im/v1/messages/<om_id> --as user` (the
// +messages-mget and +chat-messages-list shortcuts need a scope the app lacks).
//
// The footer is the last paragraph of a rich-text (post) message, ONE italic text element (session-footer.ts, the SSoT
// shared with Telegram and iMessage):
//   a person's session  via Claude Code · cc:<8 hex> · lk:<6 hex>
//   an Orca bot         via <bot name> · bot:<8 hex> · cc:<8 hex> · lk:<6 hex>
// `lk:<ref>` is minted here BEFORE the send (6 hex, CSPRNG, unique in the ledger): Lark's edit API refuses a user token,
// so the om_ id cannot be appended afterwards the way Telegram's footer gets its ` · #<id>`.
//
// Exit codes (the same as imsg-say): 0 sent and confirmed by the read-back (or already sent) · 1 failed · 2 refused before
// sending (nothing sent) · 3 sent or possibly sent but not confirmed: never resend before checking · 4 sent and confirmed,
// but the ledger's final line could not be written. A send is NEVER retried automatically.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { appendLine, isoWithOffset, latestByRef, mintRef, pendingAttempts, sha256Hex, takeLock } from "./imsg-ledger.ts";
import { executable, parseSince, redact } from "./imsg-say.ts";
import {
  IDEMPOTENCY_WINDOW_MS,
  idempotencyKey,
  type LarkExit,
  type LarkLedgerLine,
  type LarkOutcome,
  type LarkResult,
  type LarkTarget,
  larkLedgerPath,
  larkLineOfRef,
  larkLockPath,
  pendingLarkResult,
  priorLarkAttempt,
  readLarkLedger,
  reconcileLark,
  sameLarkMessage,
  startedAt,
  targetKey,
  usedLarkRefs,
} from "./lark-ledger.ts";
import { type BotIdentity, FooterError, footerLine, larkBodyProblem } from "./session-footer.ts";
import { resolveSender } from "./session-bot.ts";

export const VERSION = "1.0.0";

/** `ledger reconcile`'s exit when the ledger cannot be written (a send's own path refuses with 2 instead). */
export const LEDGER_UNWRITABLE = 5;
export const DEFAULT_TIMEOUT_S = 100;
const MIN_TIMEOUT_S = 15;
/** Lark's limit for a post message's content (30 KB); a longer one is refused before anything is promised. */
export const MAX_CONTENT_BYTES = 30_000;

const CHAT_ID = /^oc_[0-9A-Za-z]{6,64}$/;
const USER_ID = /^ou_[0-9A-Za-z]{6,64}$/;
const MESSAGE_ID = /^om_[0-9A-Za-z_-]{6,80}$/;

// ── The machine-readable interface ─────────────────────────────────────────────────────────────────────────────────

const MESSAGE_FLAGS = {
  "text-file": { type: "string", help: "the body: a file, or - for stdin; the sender adds the footer. Text never comes from argv" },
  plain: { type: "boolean", help: "send the body as literal text (one text element per line); default: Lark markdown (an md element)" },
  item: { type: "string", help: "the Orca chat or work item the message belongs to (ledger context.item)" },
  context: { type: "string", help: "a free label for the request (ledger context.label; never shown in the message)" },
  "bot-name": { type: "string", help: "only outside Orca, or to confirm: the bot's name (else ORCA_BOT_NAME). In Orca the sender finds the bot itself and refuses another's name" },
  "bot-id": { type: "string", help: "only outside Orca, or to confirm: the bot's id (else ORCA_BOT_ID)" },
  "dry-run": { type: "boolean", help: "print the final text (with a sample ref; the real send mints its own), the post content and the ledger line; send nothing, write nothing" },
  "resend-after-check": { type: "boolean", help: "send even when this request retries an interrupted or unconfirmed attempt (after looking in the chat); inside the hour it reuses that attempt's ref and idempotency key" },
  "retry-ref": { type: "string", help: "this request retries the attempt with this lk: ref: already_sent if it went out, refused if uncertain" },
  "timeout-s": { type: "string", help: "worst-case runtime in seconds, lock wait included (default 100; 15 to 900); set the Bash timeout above it" },
  "confirm-timeout-s": { type: "string", help: "seconds to keep reading the sent message back (default 15)" },
  "lock-wait-s": { type: "string", help: "seconds to wait for another lark-say send to finish (default 30; capped so 45 s of --timeout-s remain)" },
} as const;

const COMMON_FLAGS = {
  json: { type: "boolean", help: "one JSON object on stdout" },
  ledger: { type: "string", help: "ledger file (else LARK_SAY_LEDGER, else XDG_DATA_HOME or ~/.local/share, then lark-say/sent.jsonl)" },
  "lark-bin": { type: "string", help: "the lark-cli binary (else LARK_SAY_LARK_BIN, else lark-cli on PATH)" },
  help: { type: "boolean", short: "h", help: "this help" },
} as const;

export const SPEC = {
  name: "lark-say",
  version: VERSION,
  description:
    "The one sender for agent-sent Lark messages posted as the owner: a rich-text message whose last line is the italic footer with an lk: ref minted before the send, a request ledger, and a read-back confirmation.",
  exit_codes: {
    "0": "sent and confirmed: the read-back shows the message, not deleted, in the expected chat (for a reply, under the target; in its thread with --reply-in-thread), its text ending with this footer; or already_sent: this request retries an attempt that went out",
    "1": "the send failed: lark-cli could not start, or Lark rejected the request (an API error), so nothing was sent",
    "2": "refused before sending: nothing was sent (bad flags or ids, a footer or lk: ref in the body, an incomplete bot identity, a bot or worker session whose bot is not certain, a given name or id that is not this bot's, --no-footer for a bot, content over 30 KB, lark-cli missing, a busy lock, an unwritable ledger, a retry of an interrupted or unconfirmed attempt)",
    "3": "sent or possibly sent, but not confirmed (lark-cli stopped or answered unclearly, or the read-back failed or differs); never resend before looking in the chat; `ledger show --ref lk:<ref>` has the om_ id when one was reported",
    "4": "sent and confirmed, but the ledger's final line could not be written; the JSON output still carries the om_ id",
  },
  transport: {
    send: "lark-cli im +messages-send --as user (--chat-id oc_… | --user-id ou_…) --msg-type post --content - --idempotency-key lk-<ref>-<16 hex> --format json",
    reply: "lark-cli im +messages-reply --as user --message-id om_… [--reply-in-thread] --msg-type post --content - --idempotency-key lk-<ref>-<16 hex> --format json",
    confirm: "lark-cli api GET /open-apis/im/v1/messages/<om_id> --as user --format json",
  },
  commands: {
    send: {
      usage: "lark-say send (--chat-id oc_… | --user-id ou_…) --text-file <f|-> [--plain]",
      flags: {
        "chat-id": { type: "string", help: "a chat (group or one-to-one): oc_…" },
        "user-id": { type: "string", help: "a person, by open_id: ou_… (a direct message)" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    reply: {
      usage: "lark-say reply --message-id om_… [--reply-in-thread] --text-file <f|-> [--plain]",
      flags: {
        "message-id": { type: "string", required: true, help: "the message to reply to: om_…" },
        "reply-in-thread": { type: "boolean", help: "reply inside the message's thread instead of the main chat stream" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    ledger: {
      usage: "lark-say ledger show [--ref lk:x] [--since 24h|7d|ISO] [--limit N] [--all] [--json] | ledger path | ledger reconcile [--json]",
      exit_codes: { "0": "done", "2": "usage error or busy lock", "5": "reconcile: the ledger could not be written (JSON: ok false, error)" },
      flags: {
        all: { type: "boolean", help: "show: every line, intent lines included (default: the newest line per ref)" },
        ref: { type: "string", help: "one ref, with or without lk:" },
        since: { type: "string", help: "lines at or after: 90m, 24h, 7d, or an ISO time" },
        limit: { type: "string", help: "newest N lines (default 20; 0 = all)" },
        json: COMMON_FLAGS.json,
        ledger: COMMON_FLAGS.ledger,
        help: COMMON_FLAGS.help,
      },
    },
    spec: { usage: "lark-say spec", flags: {} },
  },
  env: {
    ORCA_AGENT_SESSION_ID: "set by Orca: the session whose bot is looked up (ORCA_TERMINAL_HANDLE in a terminal), through the CLI in ORCA_CLI_COMMAND; also recorded in the ledger",
    ORCA_BOT_NAME: "outside Orca: the bot's name (with ORCA_BOT_ID and CLAUDE_CODE_SESSION_ID, all three required)",
    ORCA_BOT_ID: "outside Orca: the bot's id",
    CLAUDE_CODE_SESSION_ID: "the session; its first 8 hex are the footer's cc:",
    LARK_SAY_LEDGER: "ledger path",
    LARK_SAY_LOCK: "lock directory (default ~/.local/state/lark-say/send.lock, one per user)",
    LARK_SAY_LARK_BIN: "lark-cli binary",
  },
  ledger_schema: "lark-ledger.schema.json (beside this script)",
} as const;

const HELP = `lark-say ${VERSION} — post a Lark message as the owner with the provenance footer, a ledger line and a read-back

${Object.values(SPEC.commands)
  .map((c) => `  ${c.usage}`)
  .join("\n")}

Footer (added by the sender, never typed): the body, then one italic line
  via Claude Code · cc:<8 hex> · lk:<6 hex>                     a person's session
  via <bot name> · bot:<8 hex> · cc:<8 hex> · lk:<6 hex>        an Orca bot, or a worker it started (found by itself)
There is no --no-footer: every message lark-say sends carries its footer.

Exit: ${Object.entries(SPEC.exit_codes)
  .map(([k, v]) => `${k} ${v}`)
  .join("\n      ")}

Flags: \`lark-say spec\` prints every flag as JSON.`;

// ── Pure parts (tested in lark-say.test.ts) ────────────────────────────────────────────────────────────────────────

export class UsageError extends Error {}

type PostElement = { tag: string; text?: string; style?: string[]; [k: string]: unknown };

/**
 * The post content lark-cli receives: the body as one `md` element (Lark markdown; an md element must be alone in its
 * paragraph), or with --plain one literal text element per line; then the footer as its own paragraph, ONE text element
 * styled italic. The footer is never markdown, so a bot name with `_` or `*` cannot break it.
 */
export function buildPostContent(body: string, footer: string, format: "markdown" | "plain"): string {
  const text = body.replace(/\s+$/, "");
  const paragraphs: PostElement[][] =
    format === "markdown" ? [[{ tag: "md", text }]] : text.split("\n").map((line) => [{ tag: "text", text: line }]);
  paragraphs.push([{ tag: "text", text: footer, style: ["italic"] }]);
  return JSON.stringify({ zh_cn: { content: paragraphs } });
}

/** The message as a person reads it: the body, one newline, the footer line. What --dry-run prints. */
export function finalText(body: string, footer: string): string {
  return `${body.replace(/\s+$/, "")}\n${footer}`;
}

/** lark-cli's JSON envelope: `{ok, identity, data}` or `{ok: false, error: {type, code, message}}`; null if not JSON. */
export interface Envelope {
  ok: boolean;
  data: Record<string, unknown> | null;
  error: { type: string | null; code: number | string | null; message: string | null } | null;
}

export function parseEnvelope(stdout: string): Envelope | null {
  const t = stdout.trim();
  if (!t) return null;
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    // Some versions print log lines first: take the last top-level JSON object that starts a line.
    const at = t.lastIndexOf("\n{");
    if (at === -1) return null;
    try {
      v = JSON.parse(t.slice(at + 1));
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const err = o.error && typeof o.error === "object" ? (o.error as Record<string, unknown>) : null;
  // A raw API body ({code, msg, data}) counts too: code 0 is success.
  const ok = typeof o.ok === "boolean" ? o.ok : typeof o.code === "number" ? o.code === 0 : err === null;
  const data = o.data && typeof o.data === "object" && !Array.isArray(o.data) ? (o.data as Record<string, unknown>) : null;
  return {
    ok,
    data,
    error: err
      ? {
          type: typeof err.type === "string" ? err.type : null,
          code: typeof err.code === "number" || typeof err.code === "string" ? err.code : null,
          message: typeof err.message === "string" ? err.message : null,
        }
      : !ok
        ? { type: "api", code: typeof o.code === "number" ? o.code : null, message: typeof o.msg === "string" ? o.msg : null }
        : null,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The om_ id and chat id of a send or reply response: `data.message_id` (or one level deeper, `data.data`). */
export function sentIds(env: Envelope | null): { messageId: string | null; chatId: string | null } {
  const d = env?.data ?? null;
  const inner = d && typeof d.data === "object" && d.data ? (d.data as Record<string, unknown>) : null;
  return { messageId: str(d?.message_id) ?? str(inner?.message_id), chatId: str(d?.chat_id) ?? str(inner?.chat_id) };
}

/** One message as the read-back shows it. */
export interface ReadBack {
  messageId: string | null;
  msgType: string | null;
  chatId: string | null;
  deleted: boolean;
  parentId: string | null;
  rootId: string | null;
  threadId: string | null;
  /** The stored text: paragraphs joined by newlines, the elements of each paragraph concatenated. */
  text: string;
  /** Is the element carrying the footer styled italic? null when no element carries it. */
  footerItalic: boolean | null;
}

function elementText(e: PostElement): string {
  if (typeof e.text === "string") return e.text;
  if (e.tag === "at") return `@${str(e.user_name) ?? str(e.user_id) ?? ""}`;
  if (e.tag === "emotion") return `:${str(e.emoji_type) ?? ""}:`;
  if (e.tag === "hr") return "---";
  return "";
}

/** The post (or text) body Lark stores, as plain text, and whether the element carrying `footer` is italic. */
export function storedText(msgType: string | null, content: string, footer: string): { text: string; footerItalic: boolean | null } {
  let c: unknown;
  try {
    c = JSON.parse(content);
  } catch {
    return { text: content, footerItalic: null };
  }
  if (msgType === "text" || (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" && !("content" in (c as object)))) {
    return { text: String((c as { text: string }).text), footerItalic: false };
  }
  // A post as stored: {title, content: [[elements]]}, or with a locale key around it as sent.
  let post = c as Record<string, unknown>;
  if (post && !Array.isArray(post.content)) {
    const locale = Object.values(post).find((v) => v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content));
    if (locale) post = locale as Record<string, unknown>;
  }
  const paras = Array.isArray(post?.content) ? (post.content as unknown[]) : [];
  let footerItalic: boolean | null = null;
  const lines = paras.map((p) => {
    const els = Array.isArray(p) ? (p as PostElement[]) : [];
    for (const e of els) {
      if (typeof e.text === "string" && footer && e.text.includes(footer.slice(footer.lastIndexOf(" · ")))) {
        footerItalic = Array.isArray(e.style) && e.style.includes("italic");
      }
    }
    return els.map(elementText).join("");
  });
  return { text: lines.join("\n"), footerItalic };
}

/** The first item of a GET /im/v1/messages/<id> response, as a ReadBack; null when the response holds none. */
export function readBackOf(env: Envelope | null, footer: string): ReadBack | null {
  const d = env?.data ?? null;
  const inner = d && typeof d.data === "object" && d.data ? (d.data as Record<string, unknown>) : null;
  const items = (Array.isArray(d?.items) ? d.items : Array.isArray(inner?.items) ? inner.items : null) as Record<string, unknown>[] | null;
  const it = items?.[0];
  if (!it || typeof it !== "object") return null;
  const body = it.body && typeof it.body === "object" ? (it.body as Record<string, unknown>) : {};
  const msgType = str(it.msg_type);
  const { text, footerItalic } = storedText(msgType, typeof body.content === "string" ? body.content : "", footer);
  return {
    messageId: str(it.message_id),
    msgType,
    chatId: str(it.chat_id),
    deleted: it.deleted === true,
    parentId: str(it.parent_id),
    rootId: str(it.root_id),
    threadId: str(it.thread_id),
    text,
    footerItalic,
  };
}

export interface Verdict {
  exit: LarkExit;
  outcome: LarkOutcome;
  reason: string | null;
}

/** An error lark-cli reports from Lark's API means the request was rejected: nothing was sent. Anything else is unclear. */
export function rejectedByApi(env: Envelope | null): boolean {
  return env !== null && !env.ok && (env.error?.type === "api" || env.error?.type === "validation" || env.error?.type === "auth");
}

/** What one attempt came to, from lark-cli's answer and the read-back. Never "sent" without the read-back. */
export function classifyLark(i: {
  mode: "send" | "reply";
  target: LarkTarget;
  replyInThread: boolean;
  toolExit: number | null;
  sent: Envelope | null;
  messageId: string | null;
  readBack: ReadBack | null;
  readBackError: string | null;
  footer: string;
}): Verdict {
  if (i.messageId === null) {
    if (rejectedByApi(i.sent)) {
      const e = i.sent?.error;
      return { exit: 1, outcome: "send_failed", reason: `Lark rejected the request (${e?.type} ${e?.code ?? ""}): nothing was sent`.replace(" )", ")") };
    }
    if (i.toolExit === null) return { exit: 3, outcome: "sent_unconfirmed", reason: "lark-cli was stopped before it answered; the outcome is uncertain" };
    if (i.sent?.ok) return { exit: 3, outcome: "sent_unconfirmed", reason: "lark-cli reported success but no message id" };
    return { exit: 3, outcome: "sent_unconfirmed", reason: `lark-cli exited ${i.toolExit} without a clear answer from Lark; the outcome is uncertain` };
  }
  const rb = i.readBack;
  if (!rb) return { exit: 3, outcome: "sent_unconfirmed", reason: `sent as ${i.messageId}, but the read-back failed: ${i.readBackError ?? "no message in the response"}` };
  if (rb.messageId !== null && rb.messageId !== i.messageId) {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `the read-back returned ${rb.messageId}, not ${i.messageId}` };
  }
  if (rb.deleted) return { exit: 3, outcome: "sent_unconfirmed", reason: `${i.messageId} reads back as deleted (recalled)` };
  if (!rb.text.trimEnd().endsWith(i.footer)) {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `${i.messageId} was sent, but its stored text does not end with this message's footer` };
  }
  if (i.target.kind === "chat_id" && rb.chatId !== null && rb.chatId !== i.target.id) {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `${i.messageId} is in chat ${rb.chatId}, not ${i.target.id}` };
  }
  if (i.mode === "reply") {
    if (rb.parentId !== i.target.id && rb.rootId !== i.target.id) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${i.messageId} was sent, but not as a reply to ${i.target.id}` };
    }
    if (i.replyInThread && !rb.threadId) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${i.messageId} was sent as a reply, but not inside a thread` };
    }
  }
  const note = rb.footerItalic === true ? null : "the footer element did not read back as italic";
  return { exit: 0, outcome: "sent_confirmed", reason: note };
}

/** Is the content over Lark's post limit? */
export function tooLong(content: string): boolean {
  return Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES;
}

/**
 * What lark-cli reported on failure, for the ledger: its error code and message, with every stretch shared with the text
 * replaced by [text] (redact, shared with imsg-say), cut to 300 characters; null when there is none.
 */
export function toolError(env: Envelope | null, stderr: string, text: string): string | null {
  const parts: string[] = [];
  if (env?.error) parts.push(`${env.error.type ?? "error"} ${env.error.code ?? ""}: ${env.error.message ?? ""}`.replace(/ +:/, ":"));
  if (stderr.trim()) parts.push(stderr.trim());
  return parts.length ? redact(parts.join(" | "), text) : null;
}

// ── Live part ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Io {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly stdin: () => string;
}

function larkBin(v: Record<string, unknown>, env: Io["env"]): string {
  return (v["lark-bin"] as string | undefined) ?? env.LARK_SAY_LARK_BIN ?? Bun.which("lark-cli") ?? "/opt/homebrew/bin/lark-cli";
}

function toolVersion(bin: string): string | null {
  try {
    const p = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 3_000 });
    if (p.exitCode !== 0) return null;
    const first = p.stdout.toString().trim().split("\n")[0]?.trim();
    return first ? first.replace(/^lark-cli\s+(?:version\s+)?/, "") : null;
  } catch {
    return null;
  }
}

interface ToolRun {
  exit: number | null;
  stdout: string;
  stderr: string;
  startError: string | null;
}

async function runTool(cmd: string[], stdin: string | null, timeoutMs: number): Promise<ToolRun> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(cmd, { stdin: stdin === null ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { exit: null, stdout: "", stderr: "", startError: e instanceof Error ? e.message : String(e) };
  }
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout as ReadableStream).text(),
    new Response(p.stderr as ReadableStream).text(),
    p.exited,
  ]);
  clearTimeout(timer);
  return { exit: killed || p.signalCode ? null : code, stdout, stderr, startError: null };
}

/** Read the message back, retrying a failed read until `waitMs` runs out. */
async function readBack(bin: string, messageId: string, footer: string, waitMs: number): Promise<{ rb: ReadBack | null; error: string | null }> {
  const deadline = Date.now() + waitMs;
  let error: string | null = null;
  while (true) {
    const left = Math.max(2_000, deadline - Date.now());
    const run = await runTool([bin, "api", "GET", `/open-apis/im/v1/messages/${messageId}`, "--as", "user", "--format", "json"], null, left);
    const env = parseEnvelope(run.stdout);
    const rb = env?.ok ? readBackOf(env, footer) : null;
    if (rb) return { rb, error: null };
    error = env?.error ? `${env.error.type ?? "error"} ${env.error.code ?? ""}: ${env.error.message ?? ""}`.slice(0, 300) : `lark-cli exited ${run.exit ?? "by a signal"}`;
    if (Date.now() >= deadline) return { rb: null, error };
    await Bun.sleep(1_000);
  }
}

function seconds(v: unknown, flag: string, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${flag}: expected a number of seconds, not '${v}'`);
  return n;
}

const SEND_OPTIONS = {
  "chat-id": { type: "string" },
  "user-id": { type: "string" },
  "message-id": { type: "string" },
  "reply-in-thread": { type: "boolean" },
  "text-file": { type: "string" },
  plain: { type: "boolean" },
  item: { type: "string" },
  context: { type: "string" },
  "bot-name": { type: "string" },
  "bot-id": { type: "string" },
  "no-footer": { type: "boolean" },
  "dry-run": { type: "boolean" },
  "resend-after-check": { type: "boolean" },
  "retry-ref": { type: "string" },
  "timeout-s": { type: "string" },
  "confirm-timeout-s": { type: "string" },
  "lock-wait-s": { type: "string" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  "lark-bin": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

async function sendOrReply(mode: "send" | "reply", argv: string[], io: Io): Promise<number> {
  const started = Date.now();
  const { values: v } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: SEND_OPTIONS });
  if (v.help) {
    console.log(HELP);
    return 0;
  }
  const json = v.json === true;
  const dryRun = v["dry-run"] === true;
  const timeoutS = seconds(v["timeout-s"], "timeout-s", DEFAULT_TIMEOUT_S);
  if (timeoutS < MIN_TIMEOUT_S || timeoutS > 900) throw new UsageError(`--timeout-s: between ${MIN_TIMEOUT_S} and 900 seconds`);
  const deadline = started + timeoutS * 1000;
  const confirmS = Math.min(seconds(v["confirm-timeout-s"], "confirm-timeout-s", 15), timeoutS / 3);
  const lockS = seconds(v["lock-wait-s"], "lock-wait-s", 30);
  const ledger = larkLedgerPath(v.ledger, io.env);
  const bin = larkBin(v, io.env);
  const format = v.plain === true ? "plain" : "markdown";
  const replyInThread = v["reply-in-thread"] === true;
  if (v["text-file"] === undefined) throw new UsageError("--text-file <file|-> is required (the body; the sender adds the footer; text never comes from argv)");
  let target: LarkTarget;
  if (mode === "send") {
    if (v["message-id"] !== undefined || replyInThread) throw new UsageError("send takes --chat-id or --user-id; --message-id and --reply-in-thread belong to reply");
    if ((v["chat-id"] === undefined) === (v["user-id"] === undefined)) throw new UsageError("send needs exactly one of --chat-id oc_…, --user-id ou_…");
    target = v["chat-id"] !== undefined ? { kind: "chat_id", id: v["chat-id"].trim() } : { kind: "user_id", id: (v["user-id"] ?? "").trim() };
  } else {
    if (v["chat-id"] !== undefined || v["user-id"] !== undefined) throw new UsageError("reply takes --message-id; the reply goes in the target's own chat");
    if (v["message-id"] === undefined) throw new UsageError("reply needs --message-id om_…");
    target = { kind: "message_id", id: v["message-id"].trim() };
  }
  let body: string;
  try {
    body = v["text-file"] === "-" ? io.stdin() : readFileSync(v["text-file"], "utf8");
  } catch (e) {
    throw new UsageError(`--text-file: cannot read ${v["text-file"]}: ${e instanceof Error ? e.message : e}`);
  }
  const trimmed = body.replace(/\s+$/, "");

  const line: LarkLedgerLine = {
    schema: 1,
    at: isoWithOffset(),
    ref: null,
    mode,
    target,
    message_id: null,
    chat_id: target.kind === "chat_id" ? target.id : null,
    bot: null,
    cc_session: io.env.CLAUDE_CODE_SESSION_ID?.trim() || null,
    context: { item: v.item ?? null, label: v.context ?? null, orca_session: io.env.ORCA_AGENT_SESSION_ID?.trim() || null },
    request: {
      argv: [...io.argv],
      format,
      reply_in_thread: replyInThread,
      idempotency_key: null,
      dry_run: dryRun,
      // The body as sent: trailing whitespace is dropped before the footer, so "Yes" and "Yes\n" are one message.
      body_sha256: sha256Hex(trimmed),
      body_length: trimmed.length,
      content_sha256: null,
      content_length: null,
    },
    result: pendingLarkResult(),
    tools: { "lark-say": VERSION, "lark-cli": null },
  };

  const append = (l: LarkLedgerLine): string | null => {
    try {
      appendLine(ledger, l);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };

  const finish = (verdict: Verdict, extra: Partial<LarkResult> = {}, preview?: { text: string; content: string }): number => {
    line.at = isoWithOffset();
    line.result = { ...line.result, ...extra, exit: verdict.exit, outcome: verdict.outcome, reason: verdict.reason, settled_by: "sender" };
    line.message_id = line.result.message_id ?? line.message_id;
    line.chat_id = line.result.chat_id ?? line.chat_id;
    const ledgerError = dryRun ? null : append(line);
    let exit = verdict.exit;
    if (ledgerError) {
      if (exit === 0) exit = 4;
      line.result.exit = exit;
      line.result.reason = `${verdict.reason ? `${verdict.reason}; ` : ""}the ledger's line could not be written (${ledgerError})`;
      console.error(`lark-say: ledger ${ledger} not written: ${ledgerError}`);
    }
    const payload: Record<string, unknown> = {
      ok: exit === 0,
      exit,
      outcome: line.result.outcome,
      reason: line.result.reason,
      ref: line.ref,
      message_id: line.message_id,
      chat_id: line.chat_id,
    };
    if (preview) {
      payload.text = preview.text;
      payload.content = JSON.parse(preview.content);
    }
    payload.ledger = line;
    payload.ledger_written = !dryRun && ledgerError === null;
    let human: string;
    if (preview) {
      human = `DRY RUN: nothing sent, nothing written. The ref shown is a sample; the real send mints its own.\n\n--- final text (the last line is italic) ---\n${preview.text}\n--- post content for lark-cli ---\n${preview.content}\n--- ledger line (not written) ---\n${JSON.stringify(line)}`;
    } else if (exit === 0 && line.result.outcome === "already_sent") {
      human = `lark-say: ${line.result.reason}`;
    } else if (exit === 0) {
      const r = line.result;
      human = `sent ${line.ref} → ${r.message_id} in ${r.chat_id ?? "?"}${r.thread_id ? ` thread ${r.thread_id}` : ""}${r.reason ? ` (note: ${r.reason})` : ""}`;
    } else {
      human = `lark-say: ${line.result.outcome} (exit ${exit})${line.ref ? ` ${line.ref}` : ""}${line.message_id ? ` ${line.message_id}` : ""}: ${line.result.reason}`;
    }
    if (json) console.log(JSON.stringify(payload));
    else if (exit === 0) console.log(human);
    else console.error(human);
    return exit;
  };
  const refuse = (why: string): number => finish({ exit: 2, outcome: "refused", reason: `${why}. Nothing was sent.` });

  // Who is sending: a bot's session must name itself completely, and never opts out of the footer.
  let bot: BotIdentity | null;
  try {
    bot = resolveSender(io.env, { botName: v["bot-name"], botId: v["bot-id"] });
  } catch (e) {
    if (e instanceof FooterError) return refuse(e.message.replace(/\.? ?Nothing was sent\.$/, ""));
    throw e;
  }
  if (bot) {
    line.bot = { name: bot.name, id: bot.id };
    line.cc_session = bot.session;
  }
  if (v["no-footer"] === true) {
    return refuse(
      bot
        ? "a bot's message always ends with its telemetry footer: --no-footer is refused"
        : "lark-say always adds the footer (--no-footer is not offered); a message without provenance is not an agent's to send",
    );
  }

  // Where it goes.
  const idOk = target.kind === "chat_id" ? CHAT_ID : target.kind === "user_id" ? USER_ID : MESSAGE_ID;
  if (!idOk.test(target.id)) {
    const want = { chat_id: "--chat-id oc_…", user_id: "--user-id ou_… (an open_id)", message_id: "--message-id om_…" }[target.kind];
    return refuse(`'${target.id}' is not a valid ${want}`);
  }

  // What it says: the body may carry no footer of its own.
  const problem = larkBodyProblem(body);
  if (problem) return refuse(problem);

  const compose = (ref: string, key: string) => {
    const footer = footerLine(bot, "plain", { kind: "lark", ref });
    const content = buildPostContent(trimmed, footer, format);
    line.ref = `lk:${ref}`;
    line.request.idempotency_key = key;
    line.request.content_sha256 = sha256Hex(content);
    line.request.content_length = Buffer.byteLength(content, "utf8");
    return { footer, content, text: finalText(trimmed, footer) };
  };

  if (dryRun) {
    const ref = mintRef(usedLarkRefs(readLarkLedger(ledger).lines));
    const c = compose(ref, idempotencyKey(ref));
    if (tooLong(c.content)) return refuse(`the content is ${Buffer.byteLength(c.content, "utf8")} bytes; Lark takes at most ${MAX_CONTENT_BYTES} in a post message`);
    line.tools["lark-cli"] = toolVersion(bin);
    return finish({ exit: 0, outcome: "dry_run", reason: null }, {}, { text: c.text, content: c.content });
  }

  // The tool must exist before anything is promised in the ledger.
  const tool = executable(bin);
  if (!tool) return refuse(`lark-cli not found or not executable at '${bin}'`);
  line.tools["lark-cli"] = toolVersion(tool);

  const lockWaitMs = Math.max(0, Math.min(lockS * 1000, deadline - Date.now() - 45_000));
  const release = await takeLock(larkLockPath(io.env), lockWaitMs);
  if (!release) return refuse(`another lark-say send held the lock for ${Math.round(lockWaitMs / 1000)} s`);
  try {
    const rec = reconcileLark(ledger);
    for (const r of rec.settled) console.error(`lark-say: an earlier attempt ${r.ref} had stopped before lark-cli answered; recorded as interrupted`);
    if (rec.error) return refuse(`earlier stopped attempts could not be settled (${rec.error}), so this send would leave no record`);
    const lines = readLarkLedger(ledger).lines;
    const key = { target: targetKey(target), bodySha: line.request.body_sha256 ?? "", format, replyInThread } as const;
    let prior: { line: LarkLedgerLine; kind: "confirmed" | "uncertain" } | null = null;
    if (v["retry-ref"] !== undefined) {
      const named = larkLineOfRef(lines, v["retry-ref"]);
      if (!named) return refuse(`--retry-ref ${v["retry-ref"]} is not in the ledger`);
      if (!sameLarkMessage(named, key)) return refuse(`--retry-ref ${named.ref} is a different message (target, body, format or thread differ)`);
      if (named.result.outcome === "sent_confirmed" || named.result.outcome === "already_sent") prior = { line: named, kind: "confirmed" };
      else if (named.result.outcome !== "refused" && named.result.outcome !== "send_failed") prior = { line: named, kind: "uncertain" };
    } else {
      prior = priorLarkAttempt(lines, key);
    }
    if (prior?.kind === "confirmed") {
      const p = prior.line;
      return finish(
        { exit: 0, outcome: "already_sent", reason: `this retries ${p.ref}, which went out as ${p.message_id ?? "?"} at ${p.at}; nothing was sent again` },
        { message_id: p.message_id, chat_id: p.chat_id },
      );
    }
    if (prior?.kind === "uncertain" && v["resend-after-check"] !== true) {
      return refuse(
        `this retries ${prior.line.ref} (the same text to ${targetKey(target)}), which ended ${prior.line.result.outcome} at ${prior.line.at}${
          prior.line.message_id ? ` with ${prior.line.message_id}` : ""
        }; look in the chat for that lk: ref, then pass --resend-after-check to send again`,
      );
    }

    // A resend inside Lark's idempotency hour reuses the stopped attempt's ref and key: if that attempt did go out, Lark
    // delivers no second copy, and the footer is the same.
    let ref: string;
    let idemKey: string;
    const priorStart = prior ? startedAt(lines, prior.line.ref ?? "") : null;
    if (prior?.line.ref && prior.line.request.idempotency_key && priorStart !== null && Date.now() - priorStart < IDEMPOTENCY_WINDOW_MS) {
      ref = prior.line.ref.replace(/^lk:/, "");
      idemKey = prior.line.request.idempotency_key;
    } else {
      ref = mintRef(usedLarkRefs(lines));
      idemKey = idempotencyKey(ref);
    }
    const { footer, content, text } = compose(ref, idemKey);
    if (tooLong(content)) {
      line.ref = null;
      return refuse(`the content is ${Buffer.byteLength(content, "utf8")} bytes; Lark takes at most ${MAX_CONTENT_BYTES} in a post message`);
    }

    // The intent line comes BEFORE the send: a run killed from here on is settled by the next one, never resent blindly.
    const intentError = append({ ...line, at: isoWithOffset(), result: pendingLarkResult("pending") });
    if (intentError) {
      line.ref = null;
      return refuse(`the ledger ${ledger} cannot be written (${intentError}), so the send would leave no record`);
    }

    const cmd =
      mode === "send"
        ? [tool, "im", "+messages-send", "--as", "user", target.kind === "chat_id" ? "--chat-id" : "--user-id", target.id]
        : [tool, "im", "+messages-reply", "--as", "user", "--message-id", target.id, ...(replyInThread ? ["--reply-in-thread"] : [])];
    cmd.push("--msg-type", "post", "--content", "-", "--idempotency-key", idemKey, "--format", "json");

    let spawned = false;
    try {
      const toolMs = Math.max(5_000, deadline - Date.now() - (confirmS + 6) * 1000);
      const run = await runTool(cmd, content, toolMs);
      if (run.startError !== null) {
        return finish({ exit: 1, outcome: "send_failed", reason: `lark-cli could not be started (${run.startError}); nothing was sent` });
      }
      spawned = true;
      const sent = parseEnvelope(run.stdout);
      const ids = sent?.ok ? sentIds(sent) : { messageId: null, chatId: null };
      let rb: ReadBack | null = null;
      let rbError: string | null = null;
      if (ids.messageId) {
        const waitMs = Math.max(2_000, Math.min(confirmS * 1000, deadline - Date.now() - 2_000));
        ({ rb, error: rbError } = await readBack(tool, ids.messageId, footer, waitMs));
      }
      const verdict = classifyLark({ mode, target, replyInThread, toolExit: run.exit, sent, messageId: ids.messageId, readBack: rb, readBackError: rbError, footer });
      return finish(verdict, {
        message_id: ids.messageId,
        chat_id: rb?.chatId ?? ids.chatId ?? (target.kind === "chat_id" ? target.id : null),
        msg_type: rb?.msgType ?? null,
        footer_italic: rb?.footerItalic ?? null,
        parent_id: rb?.parentId ?? null,
        root_id: rb?.rootId ?? null,
        thread_id: rb?.threadId ?? null,
        tool_exit: run.exit,
        tool_error: ids.messageId ? null : toolError(sent, run.stderr, text),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return finish(
        spawned
          ? { exit: 3, outcome: "sent_unconfirmed", reason: `lark-say stopped after lark-cli ran: ${redact(msg, text) ?? ""}` }
          : { exit: 1, outcome: "send_failed", reason: `lark-say stopped before lark-cli ran: ${redact(msg, text) ?? ""}` },
      );
    }
  } finally {
    release();
  }
}

const LEDGER_OPTIONS = {
  ref: { type: "string" },
  all: { type: "boolean" },
  since: { type: "string" },
  limit: { type: "string" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

async function ledgerCmd(argv: string[], io: Io): Promise<number> {
  const sub = argv[0];
  const { values: v } = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: false, options: LEDGER_OPTIONS });
  if (sub === undefined) throw new UsageError(`ledger needs a subcommand: ${SPEC.commands.ledger.usage}`);
  if (v.help) {
    console.log(SPEC.commands.ledger.usage);
    return 0;
  }
  const path = larkLedgerPath(v.ledger, io.env);
  if (sub === "path") {
    console.log(path);
    return 0;
  }
  if (sub === "reconcile") {
    const release = await takeLock(larkLockPath(io.env), 30_000);
    if (!release) throw new UsageError("another lark-say send holds the lock; try again");
    try {
      const { settled, error } = reconcileLark(path);
      const still = pendingAttempts(readLarkLedger(path).lines).length;
      if (v.json) console.log(JSON.stringify({ ok: error === null, exit: error ? LEDGER_UNWRITABLE : 0, error, settled, pending: still }));
      else {
        for (const l of settled) console.log(`${l.ref}  ${l.result.outcome}  ${l.result.reason}`);
        console.error(`lark-say: ${settled.length} stopped attempt(s) settled; ${still} still pending${error ? `; ${error}` : ""}`);
      }
      return error ? LEDGER_UNWRITABLE : 0;
    } finally {
      release();
    }
  }
  if (sub === "show") {
    const { lines, bad } = readLarkLedger(path);
    let rows = v.all ? lines : latestByRef(lines);
    if (v.ref) {
      const want = v.ref.startsWith("lk:") ? v.ref : `lk:${v.ref}`;
      rows = rows.filter((l) => l.ref === want);
    }
    if (v.since) {
      const t = parseSince(v.since);
      rows = rows.filter((l) => Date.parse(l.at) >= t);
    }
    const limit = v.limit === undefined ? 20 : Number(v.limit);
    if (!Number.isInteger(limit) || limit < 0) throw new UsageError("--limit: a whole number (0 = all)");
    if (limit > 0) rows = rows.slice(-limit);
    for (const n of bad) console.error(`lark-say: ledger line ${n} is not JSON`);
    for (const l of rows) {
      if (v.json) {
        console.log(JSON.stringify(l));
        continue;
      }
      const r = l.result;
      const cols = [l.at, l.ref ?? "-", l.mode, r.outcome, `exit=${r.exit ?? "-"}`, l.message_id ?? "-", targetKey(l.target) || "-", l.bot ? `bot=${l.bot.name}` : "person"];
      if (l.context.item) cols.push(`item=${l.context.item}`);
      console.log(cols.join("  "));
    }
    return 0;
  }
  throw new UsageError(`ledger: unknown subcommand '${sub}' (show, path, reconcile)`);
}

export async function main(argv: string[], io: Partial<Io> = {}): Promise<number> {
  const ctx: Io = {
    env: io.env ?? process.env,
    argv: io.argv ?? argv,
    stdin: io.stdin ?? (() => readFileSync(0, "utf8")),
  };
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "send":
      case "reply":
        return await sendOrReply(cmd, rest, ctx);
      case "ledger":
        return await ledgerCmd(rest, ctx);
      case "spec":
        console.log(JSON.stringify(SPEC, null, 2));
        return 0;
      case "--version":
        console.log(VERSION);
        return 0;
      case "help":
      case "--help":
      case "-h":
        console.log(HELP);
        return 0;
      case undefined:
        console.error(HELP);
        return 2;
      default:
        throw new UsageError(`unknown command '${cmd}' (send, reply, ledger, spec)`);
    }
  } catch (e) {
    const parseError = e instanceof TypeError && String((e as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS");
    if (e instanceof UsageError || parseError) {
      console.error(`lark-say: ${(e as Error).message}\n(lark-say --help; nothing was sent)`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
