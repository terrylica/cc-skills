#!/usr/bin/env bun
// imsg-say — the one sender for every agent-sent iMessage (owner, 2026-12-13): the provenance footer, a request ledger,
// and a chat.db read-back, around `imsg send` (a plain message) and `imessage-reply` (a native threaded reply, SIP on).
//
//   imsg-say send  --to <E.164|email> --text-file <f|-> [--service imessage|sms|auto] [--item <ref>] [--context <label>]
//   imsg-say reply (--to-guid <guid> | --to-rowid <n>) --text-file <f|-> [--to <handle>] [--item ...] [--context ...]
//   imsg-say ledger show [--ref im:xxxxxx] [--since 24h|ISO] [--limit N] [--json]
//   imsg-say ledger path | ledger migrate --from <old.jsonl> [--dry-run]
//   imsg-say spec                       the machine-readable command, flag and exit-code list (JSON)
//
// The footer is the last line, one newline after the body, plain text (session-footer.ts, the SSoT shared with Telegram):
//   a person's session  via Claude Code · cc:<8 hex> · im:<6 hex>
//   an Orca bot         via <bot name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>
// `im:<ref>` is minted here BEFORE the send (6 hex, CSPRNG, unique in the ledger): iMessage has no message ID before the
// send and, with SIP on, no edit after it, so the ref is what ties the bubble to its ledger line, ROWID and GUID.
//
// Exit codes: 0 sent and confirmed in chat.db (or already sent: see below) · 1 the send failed · 2 refused before sending
// (nothing sent) · 3 sent (or possibly sent) but not confirmed · 4 sent and confirmed, but the ledger's final line could
// not be written. A send is NEVER retried automatically.
//
// Crash safety: an intent line goes into the ledger BEFORE the tool runs. A run that is killed (a Bash timeout, say)
// leaves it pending; the next run looks the ref up in chat.db and records what happened (settled_by: reconcile). A request
// RETRIES an earlier attempt when it names its ref (--retry-ref) or, within 24 hours, repeats a stopped attempt's
// handle, body and reply target: if that attempt went out, the retry is a no-op (exit 0, already_sent); if it is
// interrupted or unconfirmed, the retry is refused until --resend-after-check. A send that finished normally told its
// caller so; the same text again is a new message and is sent. Worst case runtime is --timeout-s (default
// 100 s, under Claude Code's 120 s Bash default): a caller that sets a longer --timeout-s sets its Bash timeout above it.

import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ChatDb, DEFAULT_CHAT_DB, appleNs, type MessageRow } from "./imsg-chatdb.ts";
import {
  appendLine,
  channelOf,
  type ExitCode,
  fromLegacy,
  isoWithOffset,
  latestByRef,
  lineOfRef,
  type LedgerLine,
  type LegacyLine,
  ledgerPath,
  lockPath,
  mintRef,
  type Outcome,
  pendingAttempts,
  pendingResult,
  priorAttempt,
  replyKey,
  readLedger,
  sameMessage,
  sha256Hex,
  takeLock,
  usedRefs,
} from "./imsg-ledger.ts";
import { type BotIdentity, FooterError, footerLine, imessageBodyProblem, resolveBot } from "./session-footer.ts";

export const VERSION = "1.2.0";

/** `ledger reconcile`'s exit when the ledger cannot be written (a send's own path refuses with 2 instead). */
export const LEDGER_UNWRITABLE = 5;

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISPOSITION = /\b(not_started|may_have_completed|still_in_flight)\b/;

// ── The machine-readable interface ─────────────────────────────────────────────────────────────────────────────────

const MESSAGE_FLAGS = {
  "text-file": { type: "string", help: "the body: a file, or - for stdin; the sender adds the footer" },
  item: { type: "string", help: "the Orca chat or work item the message belongs to (ledger context.item)" },
  context: { type: "string", help: "a free label for the request (ledger context.label; never shown in the message)" },
  "bot-name": { type: "string", help: "the Orca bot's name (else ORCA_BOT_NAME)" },
  "bot-id": { type: "string", help: "the Orca bot's id (else ORCA_BOT_ID)" },
  "dry-run": { type: "boolean", help: "print the final text (with a sample ref; the real send mints its own) and the ledger line; send nothing, write nothing" },
  "resend-after-check": { type: "boolean", help: "send even when this request retries an interrupted or unconfirmed attempt (checked in chat.db first)" },
  "retry-ref": { type: "string", help: "this request retries the attempt with this im: ref: already_sent if it went out, refused if uncertain" },
  "timeout-s": { type: "string", help: "worst-case runtime in seconds, lock wait included (default 100; 15 to 900); set the Bash timeout above it" },
  "confirm-timeout-s": { type: "string", help: "seconds to wait for the sent row in chat.db (default 20)" },
  "lock-wait-s": { type: "string", help: "seconds to wait for another imsg-say send to finish (default 30; capped so 45 s of --timeout-s remain)" },
} as const;

const COMMON_FLAGS = {
  json: { type: "boolean", help: "one JSON object on stdout" },
  ledger: { type: "string", help: "ledger file (else IMSG_SAY_LEDGER, else XDG_DATA_HOME or ~/.local/share, then imsg-say/sent.jsonl)" },
  "chat-db": { type: "string", help: "chat.db to read, read-only (else IMSG_SAY_CHAT_DB, else ~/Library/Messages/chat.db)" },
  "imsg-bin": { type: "string", help: "the imsg binary (else IMSG_SAY_IMSG_BIN, else imsg on PATH)" },
  "reply-bin": { type: "string", help: "the imessage-reply tool (else IMSG_SAY_REPLY_BIN, else imessage-reply on PATH)" },
  help: { type: "boolean", short: "h", help: "this help" },
} as const;

export const SPEC = {
  name: "imsg-say",
  version: VERSION,
  description: "The one sender for agent-sent iMessages: footer with an im: ref minted before the send, request ledger, chat.db confirmation.",
  exit_codes: {
    "0": "sent and confirmed in chat.db (outgoing row marked sent, text ends with the footer; for reply, thread_originator_guid set), or already_sent: this request retries an attempt that went out (named by --retry-ref, or a stopped run's attempt with the same handle, body and reply target, settled from chat.db)",
    "1": "the send failed (the tool failed and chat.db holds no such message, or the row carries an error)",
    "2": "refused before sending: nothing was sent (bad flags, a footer or im: ref in the body, an incomplete bot identity, a missing tool, a busy lock, an unwritable ledger, a retry of an interrupted or unconfirmed attempt)",
    "3": "sent or possibly sent, but not confirmed in chat.db; never retry blindly, look for the ref first",
    "4": "sent and confirmed, but the ledger's final line could not be written; `imsg-say ledger reconcile` records it from chat.db",
  },
  commands: {
    send: {
      usage: "imsg-say send --to <E.164|email> --text-file <f|-> [--service imessage|sms|auto]",
      wraps: "imsg send --json",
      flags: {
        to: { type: "string", required: true, help: "the recipient: an E.164 number or an email address (no contact names)" },
        service: { type: "string", enum: ["imessage", "sms", "auto"], help: "default auto: iMessage first, imsg's narrow SMS fallback" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    reply: {
      usage: "imsg-say reply (--to-guid <guid> | --to-rowid <n>) --text-file <f|-> [--to <handle>]",
      wraps: "imessage-reply --reply-to-guid --json (native threaded Reply through the accessibility tree, SIP on)",
      flags: {
        "to-guid": { type: "string", help: "chat.db GUID of the message to reply to" },
        "to-rowid": { type: "string", help: "chat.db ROWID of the message to reply to" },
        to: { type: "string", help: "optional cross-check: the one-to-one chat's handle" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    ledger: {
      usage:
        "imsg-say ledger show [--ref im:x] [--since 24h|7d|ISO] [--limit N] [--all] [--json] | ledger path | ledger reconcile | ledger migrate --from <f> [--dry-run]",
      exit_codes: { "0": "done", "2": "usage error or busy lock", "5": "reconcile: the ledger could not be written (JSON: ok false, error)" },
      flags: {
        all: { type: "boolean", help: "show: every line, intent lines included (default: the newest line per ref)" },
        ref: { type: "string", help: "one ref, with or without im:" },
        since: { type: "string", help: "lines at or after: 90m, 24h, 7d, or an ISO time" },
        limit: { type: "string", help: "newest N lines (default 20; 0 = all)" },
        from: { type: "string", help: "migrate: a first-format ledger to convert" },
        "dry-run": { type: "boolean", help: "migrate: print the converted lines, write nothing" },
        ...COMMON_FLAGS,
      },
    },
    spec: { usage: "imsg-say spec", flags: {} },
  },
  env: {
    ORCA_BOT_NAME: "bot session: its name (with ORCA_BOT_ID and CLAUDE_CODE_SESSION_ID, all three required)",
    ORCA_BOT_ID: "bot session: its id",
    CLAUDE_CODE_SESSION_ID: "the session; its first 8 hex are the footer's cc:",
    ORCA_AGENT_SESSION_ID: "recorded as ledger context.orca_session",
    IMSG_SAY_LEDGER: "ledger path",
    IMSG_SAY_LOCK: "lock directory (default ~/.local/state/imsg-say/send.lock, one per user)",
    IMSG_SAY_CHAT_DB: "chat.db path",
    IMSG_SAY_IMSG_BIN: "imsg binary",
    IMSG_SAY_REPLY_BIN: "imessage-reply tool",
  },
  ledger_schema: "imsg-ledger.schema.json (beside this script)",
} as const;

const HELP = `imsg-say ${VERSION} — send an iMessage with the provenance footer, a ledger line and a chat.db check

${Object.values(SPEC.commands)
  .map((c) => `  ${c.usage}`)
  .join("\n")}

Footer (added by the sender, never typed): the body, one newline, then
  via Claude Code · cc:<8 hex> · im:<6 hex>                     a person's session
  via <bot name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>        an Orca bot (ORCA_BOT_NAME, ORCA_BOT_ID, CLAUDE_CODE_SESSION_ID)

Exit: ${Object.entries(SPEC.exit_codes)
  .map(([k, v]) => `${k} ${v}`)
  .join("\n      ")}

Flags: \`imsg-say spec\` prints every flag as JSON.`;

// ── Pure parts (tested in imsg-say.test.ts) ────────────────────────────────────────────────────────────────────────

export class UsageError extends Error {}

/** A handle imsg-say accepts: E.164 or an email address (lower-cased). Contact names are refused: they can resolve wrongly. */
export function normaliseHandle(h: string): string | null {
  const t = h.trim();
  if (E164.test(t)) return t;
  if (EMAIL.test(t)) return t.toLowerCase();
  return null;
}

/**
 * The wrapped tool's stderr as the ledger may keep it: every stretch of 8 or more characters that also occurs in the text
 * (as sent, or JSON-escaped) replaced by "[text]", then cut to 300 characters; null for empty. Fragments, truncations
 * ("Hello from the…") and quoted excerpts are all caught, because each is a substring of the text.
 */
export function redact(s: string, text: string): string | null {
  const src = s.slice(0, 4000);
  const hay = [text, JSON.stringify(text).slice(1, -1)];
  const inText = (t: string) => hay.some((h) => h.includes(t));
  const MIN = 8;
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (i + MIN <= src.length && inText(src.slice(i, i + MIN))) {
      // The longest stretch from i that is in the text (monotone: a substring of a match is a match).
      let lo = MIN;
      let hi = src.length - i;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (inText(src.slice(i, i + mid))) lo = mid;
        else hi = mid - 1;
      }
      out += "[text]";
      i += lo;
    } else {
      out += src[i];
      i++;
    }
  }
  out = out.trim();
  return out ? out.slice(0, 300) : null;
}

export interface Verdict {
  exit: ExitCode;
  outcome: Outcome;
  reason: string | null;
}

/** Same chat identifier: case-insensitive, and E.164 vs email kept apart. */
export function sameHandle(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** What one attempt came to, from the tool's exit and what chat.db shows. Never "sent" without the row. */
export function classify(i: {
  mode: "send" | "reply";
  handle: string;
  toolExit: number | null;
  disposition: string | null;
  row: MessageRow | null;
  footer: string;
  target: MessageRow | null;
  waitedS: number;
}): Verdict {
  const { row } = i;
  if (row) {
    if (!row.isFromMe) return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is not an outgoing message` };
    if (row.error !== 0) return { exit: 1, outcome: "send_failed", reason: `chat.db row ${row.rowid} carries error ${row.error}` };
    if (!row.text.trimEnd().endsWith(i.footer)) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} does not end with this message's footer` };
    }
    if (!sameHandle(row.chatIdentifier, i.handle)) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is in chat ${row.chatIdentifier}, not ${i.handle}` };
    }
    if (!row.isSent) return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is not marked sent (is_sent=0) within ${i.waitedS} s` };
    if (i.mode === "reply") {
      if (!row.threadOriginatorGuid) {
        return { exit: 3, outcome: "sent_unconfirmed", reason: `sent as row ${row.rowid}, but not threaded (no thread_originator_guid)` };
      }
      const ok = [i.target?.guid, i.target?.threadOriginatorGuid].filter(Boolean);
      if (ok.length && !ok.includes(row.threadOriginatorGuid)) {
        return { exit: 3, outcome: "sent_unconfirmed", reason: `sent as row ${row.rowid}, threaded under ${row.threadOriginatorGuid}, not the target` };
      }
    }
    const note = i.toolExit === 0 ? null : `the tool exited ${i.toolExit === null ? "by a signal" : i.toolExit}, but chat.db holds the message with its footer`;
    return { exit: 0, outcome: "sent_confirmed", reason: note };
  }
  if (i.toolExit === 0) {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `the tool reported a send, but chat.db shows no outgoing message with this footer within ${i.waitedS} s` };
  }
  if (i.toolExit === null) return { exit: 3, outcome: "sent_unconfirmed", reason: "the tool was stopped before it answered; the outcome is uncertain" };
  if (i.disposition === "may_have_completed" || i.disposition === "still_in_flight") {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `imsg reported ${i.disposition}; do not retry before checking chat.db` };
  }
  if (i.mode === "reply" && i.toolExit === 3) return { exit: 3, outcome: "sent_unconfirmed", reason: "imessage-reply pressed send but could not confirm it" };
  return { exit: 1, outcome: "send_failed", reason: `the tool exited ${i.toolExit} and chat.db shows no such message` };
}

/** Pick the sent row among what chat.db shows: the reported GUID's row if it IS this message, else the row carrying the footer. */
export function pickRow(byGuid: MessageRow | null, candidates: readonly MessageRow[], handle: string, footer: string): MessageRow | null {
  const ours = (r: MessageRow | null): r is MessageRow =>
    r !== null && r.isFromMe && sameHandle(r.chatIdentifier, handle) && r.text.trimEnd().endsWith(footer);
  if (ours(byGuid)) return byGuid;
  return candidates.find(ours) ?? byGuid;
}

/** `90m`, `24h`, `7d` or an ISO time → epoch ms. */
export function parseSince(s: string, now = Date.now()): number {
  const m = /^(\d+)([mhd])$/.exec(s.trim());
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new UsageError(`--since: expected 90m, 24h, 7d or an ISO time, not '${s}'`);
  return t;
}

// ── Live part ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Io {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly stdin: () => string;
}

function bins(v: Record<string, unknown>, env: Io["env"]) {
  return {
    imsg: (v["imsg-bin"] as string | undefined) ?? env.IMSG_SAY_IMSG_BIN ?? Bun.which("imsg") ?? "/opt/homebrew/bin/imsg",
    reply:
      (v["reply-bin"] as string | undefined) ??
      env.IMSG_SAY_REPLY_BIN ??
      Bun.which("imessage-reply") ??
      join(homedir(), ".claude/tools/bin/imessage-reply"),
    chatDb: (v["chat-db"] as string | undefined) ?? env.IMSG_SAY_CHAT_DB ?? DEFAULT_CHAT_DB,
  };
}

/** The tool as a path that exists, is a regular file and is executable; null otherwise. */
export function executable(bin: string): string | null {
  const path = bin.includes("/") ? bin : Bun.which(bin);
  if (!path) return null;
  try {
    if (!statSync(path).isFile()) return null;
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

function toolVersion(bin: string): string | null {
  try {
    const p = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 3_000 });
    if (p.exitCode !== 0) return null;
    const first = p.stdout.toString().trim().split("\n")[0]?.trim();
    return first ? first.replace(/^imessage-reply\s+/, "") : null;
  } catch {
    return null;
  }
}

interface ToolRun {
  exit: number | null;
  stdout: string;
  stderr: string;
  /** Set when the tool could not be started at all: nothing was sent. */
  startError: string | null;
}

async function runTool(cmd: string[], timeoutMs: number): Promise<ToolRun> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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

/** The last JSON object a tool printed on its own line. */
export function lastJson(out: string): Record<string, unknown> | null {
  for (const l of out.trim().split("\n").toReversed()) {
    try {
      const v = JSON.parse(l);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

/**
 * The sent row (see pickRow), polled until it is marked sent or carries an error, or `waitMs` runs out; then up to
 * `deliveredMs` more for the delivery receipt (recorded, not required). Returns the last row seen, which may be unsent.
 */
async function waitForRow(
  db: ChatDb,
  handle: string,
  footer: string,
  guid: string | null,
  sinceNs: bigint,
  waitMs: number,
  deliveredMs: number,
): Promise<MessageRow | null> {
  const deadline = Date.now() + waitMs;
  let row: MessageRow | null = null;
  while (true) {
    row = pickRow(guid ? db.byGuid(guid) : null, db.outgoingSince(handle, sinceNs), handle, footer);
    const settled = row !== null && row.text.trimEnd().endsWith(footer) && (row.isSent || row.error !== 0);
    if (settled || Date.now() >= deadline) break;
    await Bun.sleep(400);
  }
  if (row === null) return null;
  const until = Date.now() + deliveredMs;
  while (row.isSent && !row.isDelivered && row.error === 0 && Date.now() < until) {
    await Bun.sleep(500);
    row = db.byGuid(row.guid) ?? row;
  }
  return row;
}

/** The outgoing row whose footer ends with this ref, sent to `handle` at or after `sinceMs`; null when there is none. */
function rowForRef(db: ChatDb, handle: string, ref: string, sinceMs: number): MessageRow | null {
  const tail = ` · ${ref}`;
  return db.outgoingSince(handle, appleNs(sinceMs)).find((r) => r.text.trimEnd().endsWith(tail)) ?? null;
}

/**
 * Settle every attempt whose sender stopped after its intent line (call under the lock): look its ref up in chat.db and
 * append what happened, marked `settled_by: reconcile`. Found and marked sent: `sent_confirmed`; found otherwise:
 * `sent_unconfirmed`; not found: `interrupted`. Never throws on a ledger it cannot write: it stops there and returns the
 * error, leaving the rest pending.
 */
export function reconcile(ledger: string, chatDbPath: string): { settled: LedgerLine[]; error: string | null } {
  let pending: LedgerLine[];
  try {
    pending = pendingAttempts(readLedger(ledger).lines);
  } catch (e) {
    return { settled: [], error: `cannot read ${ledger}: ${e instanceof Error ? e.message : e}` };
  }
  if (pending.length === 0) return { settled: [], error: null };
  let db: ChatDb | null = null;
  try {
    db = new ChatDb(chatDbPath);
  } catch {
    db = null;
  }
  const out: LedgerLine[] = [];
  try {
    for (const p of pending) {
      const row = db && p.handle && p.ref ? rowForRef(db, p.handle, p.ref, Date.parse(p.at) - 60_000) : null;
      const line: LedgerLine = { ...p, at: isoWithOffset(), channel: channelOf(row?.service) };
      const base = { ...p.result, tool_exit: null, tool_stderr: null, settled_by: "reconcile" as const };
      if (row && row.isSent && row.error === 0) {
        line.result = {
          ...base,
          exit: 0,
          outcome: "sent_confirmed",
          reason: "recovered: the sender stopped after its intent line, and chat.db holds the message with its footer",
          rowid: row.rowid,
          guid: row.guid,
          service: row.service,
          delivered: row.isDelivered,
          thread_originator_guid: row.threadOriginatorGuid,
          error: row.error,
        };
      } else if (row) {
        line.result = {
          ...base,
          exit: 3,
          outcome: "sent_unconfirmed",
          reason: `recovered: the sender stopped; chat.db row ${row.rowid} carries the ref but is_sent=${row.isSent ? 1 : 0}, error=${row.error}`,
          rowid: row.rowid,
          guid: row.guid,
          service: row.service,
          delivered: row.isDelivered,
          thread_originator_guid: row.threadOriginatorGuid,
          error: row.error,
        };
      } else {
        line.result = {
          ...base,
          exit: null,
          outcome: "interrupted",
          reason: db
            ? "the sender stopped after its intent line, and chat.db shows no message with this ref"
            : "the sender stopped after its intent line; chat.db could not be read to check",
        };
      }
      try {
        appendLine(ledger, line);
      } catch (e) {
        return { settled: out, error: `cannot write ${ledger}: ${e instanceof Error ? e.message : e}` };
      }
      out.push(line);
    }
  } finally {
    db?.close();
  }
  return { settled: out, error: null };
}

function seconds(v: unknown, flag: string, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${flag}: expected a number of seconds, not '${v}'`);
  return n;
}

const SEND_OPTIONS = {
  to: { type: "string" },
  "to-guid": { type: "string" },
  "to-rowid": { type: "string" },
  service: { type: "string" },
  "text-file": { type: "string" },
  item: { type: "string" },
  context: { type: "string" },
  "bot-name": { type: "string" },
  "bot-id": { type: "string" },
  "dry-run": { type: "boolean" },
  "resend-after-check": { type: "boolean" },
  "retry-ref": { type: "string" },
  "timeout-s": { type: "string" },
  "confirm-timeout-s": { type: "string" },
  "lock-wait-s": { type: "string" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  "chat-db": { type: "string" },
  "imsg-bin": { type: "string" },
  "reply-bin": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export const DEFAULT_TIMEOUT_S = 100;
const MIN_TIMEOUT_S = 15;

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
  const confirmS = Math.min(seconds(v["confirm-timeout-s"], "confirm-timeout-s", 20), timeoutS / 3);
  const lockS = seconds(v["lock-wait-s"], "lock-wait-s", 30);
  const ledger = ledgerPath(v.ledger, io.env);
  const b = bins(v, io.env);
  if (v["text-file"] === undefined) throw new UsageError("--text-file <file|-> is required (the body; the sender adds the footer)");
  if (mode === "send") {
    if (v["to-guid"] !== undefined || v["to-rowid"] !== undefined) throw new UsageError("send takes --to; --to-guid and --to-rowid belong to reply");
    if (v.to === undefined) throw new UsageError("send needs --to <E.164|email>");
  } else {
    if ((v["to-guid"] === undefined) === (v["to-rowid"] === undefined)) throw new UsageError("reply needs exactly one of --to-guid, --to-rowid");
    if (v.service !== undefined) throw new UsageError("reply takes no --service: a threaded reply goes in the target's own chat");
  }
  const service = mode === "send" ? (v.service ?? "auto") : null;
  if (service !== null && !["imessage", "sms", "auto"].includes(service)) throw new UsageError("--service: imessage, sms or auto");
  let body: string;
  try {
    body = v["text-file"] === "-" ? io.stdin() : readFileSync(v["text-file"], "utf8");
  } catch (e) {
    throw new UsageError(`--text-file: cannot read ${v["text-file"]}: ${e instanceof Error ? e.message : e}`);
  }

  const line: LedgerLine = {
    schema: 1,
    at: isoWithOffset(),
    ref: null,
    mode,
    channel: null,
    handle: v.to ?? null,
    bot: null,
    cc_session: io.env.CLAUDE_CODE_SESSION_ID?.trim() || null,
    context: { item: v.item ?? null, label: v.context ?? null, orca_session: io.env.ORCA_AGENT_SESSION_ID?.trim() || null },
    in_reply_to: null,
    request: {
      argv: [...io.argv],
      service: service as LedgerLine["request"]["service"],
      dry_run: dryRun,
      text_sha256: null,
      text_length: null,
      // The body as sent: trailing whitespace is dropped before the footer, so "Yes" and "Yes\n" are one message.
      body_sha256: sha256Hex(body.replace(/\s+$/, "")),
      body_length: body.replace(/\s+$/, "").length,
    },
    result: pendingResult(),
    tools: { "imsg-say": VERSION, imsg: null, "imessage-reply": null },
  };

  /** Append a line; the error message when the ledger could not be written. */
  const append = (l: LedgerLine): string | null => {
    try {
      appendLine(ledger, l);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };

  const finish = (verdict: Verdict, extra: Partial<LedgerLine["result"]> = {}, text?: string): number => {
    line.at = isoWithOffset();
    line.result = { ...line.result, ...extra, exit: verdict.exit, outcome: verdict.outcome, reason: verdict.reason, settled_by: "sender" };
    const ledgerError = dryRun ? null : append(line);
    let exit = verdict.exit;
    if (ledgerError) {
      // The send's outcome stands; only the record is missing. A confirmed send gets its own code (never 1, "failed").
      if (exit === 0) exit = 4;
      line.result.exit = exit;
      line.result.reason = `${verdict.reason ? `${verdict.reason}; ` : ""}the ledger's line could not be written (${ledgerError})${
        line.ref ? "; the intent line, if written, lets `imsg-say ledger reconcile` record the result from chat.db" : ""
      }`;
      console.error(`imsg-say: ledger ${ledger} not written: ${ledgerError}`);
    }
    const payload: Record<string, unknown> = { ok: exit === 0, exit, outcome: line.result.outcome, reason: line.result.reason, ref: line.ref };
    if (dryRun && text !== undefined) payload.text = text;
    payload.ledger = line;
    payload.ledger_written = !dryRun && ledgerError === null;
    let human: string;
    if (dryRun && text !== undefined) {
      human = `DRY RUN: nothing sent, nothing written. The ref shown is a sample; the real send mints its own.\n\n--- final text ---\n${text}\n--- ledger line (not written) ---\n${JSON.stringify(line)}`;
    } else if (exit === 0 && line.result.outcome === "already_sent") {
      human = `imsg-say: ${line.result.reason}`;
    } else if (exit === 0) {
      const r = line.result;
      const thread = r.thread_originator_guid ? ` threaded under ${r.thread_originator_guid}` : "";
      human = `sent ${line.ref} → row ${r.rowid} guid ${r.guid} (${r.service}, delivered ${r.delivered})${thread}`;
    } else {
      human = `imsg-say: ${line.result.outcome} (exit ${exit})${line.ref ? ` ${line.ref}` : ""}: ${line.result.reason}`;
    }
    if (json) console.log(JSON.stringify(payload));
    else if (exit === 0) console.log(human);
    else console.error(human);
    return exit;
  };
  const refuse = (why: string): number => finish({ exit: 2, outcome: "refused", reason: `${why}. Nothing was sent.` });

  // Who is sending: a bot's session must name itself completely.
  let bot: BotIdentity | null;
  try {
    bot = resolveBot(io.env, { botName: v["bot-name"], botId: v["bot-id"] });
  } catch (e) {
    if (e instanceof FooterError) return refuse(e.message.replace(/\.? ?Nothing was sent\.$/, ""));
    throw e;
  }
  if (bot) {
    line.bot = { name: bot.name, id: bot.id };
    line.cc_session = bot.session;
  }

  // Where it goes.
  let target: MessageRow | null = null;
  let handle: string;
  if (mode === "send") {
    const h = normaliseHandle(v.to ?? "");
    if (!h) return refuse(`--to '${v.to}' is neither an E.164 number (+15555550123) nor an email address`);
    handle = h;
    line.handle = h;
  } else {
    const rowid = v["to-rowid"] === undefined ? null : Number(v["to-rowid"]);
    if (rowid !== null && (!Number.isInteger(rowid) || rowid <= 0)) throw new UsageError(`--to-rowid: expected a positive integer, not '${v["to-rowid"]}'`);
    let db: ChatDb;
    try {
      db = new ChatDb(b.chatDb);
    } catch (e) {
      return refuse(`cannot read chat.db (${b.chatDb}): ${e instanceof Error ? e.message : e}`);
    }
    try {
      target = rowid === null ? db.byGuid(v["to-guid"] ?? "") : db.byRowid(rowid);
    } finally {
      db.close();
    }
    line.in_reply_to = { guid: target?.guid ?? v["to-guid"] ?? null, rowid: target?.rowid ?? rowid };
    if (!target) return refuse("the message to reply to is not in chat.db");
    if (!target.chatIdentifier) return refuse(`chat.db row ${target.rowid} belongs to no chat`);
    handle = target.chatIdentifier;
    line.handle = handle;
    if (target.chatStyle !== 45) return refuse(`chat.db row ${target.rowid} is in a group chat; a threaded reply works in a one-to-one chat only`);
    if (v.to !== undefined && normaliseHandle(v.to) !== normaliseHandle(target.chatIdentifier)) {
      return refuse(`--to '${v.to}' is not the chat of the target message`);
    }
  }

  // What it says: the body may carry no footer of its own.
  const problem = imessageBodyProblem(body);
  if (problem) return refuse(problem);

  const toolBin = mode === "send" ? b.imsg : b.reply;
  const compose = (ref: string) => {
    const footer = footerLine(bot, "plain", { kind: "imessage", ref });
    const text = `${body.replace(/\s+$/, "")}\n${footer}`;
    line.ref = `im:${ref}`;
    line.request.text_sha256 = sha256Hex(text);
    line.request.text_length = text.length;
    line.tools.imsg = mode === "send" ? toolVersion(b.imsg) : null;
    line.tools["imessage-reply"] = mode === "reply" ? toolVersion(b.reply) : null;
    return { footer, text };
  };

  if (dryRun) {
    const { text } = compose(mintRef(usedRefs(readLedger(ledger).lines)));
    return finish({ exit: 0, outcome: "dry_run", reason: null }, {}, text);
  }

  // The tool must exist before anything is promised in the ledger.
  const tool = executable(toolBin);
  if (!tool) return refuse(`${mode === "send" ? "imsg" : "imessage-reply"} not found or not executable at '${toolBin}'`);

  // One send at a time, on this Mac, across agents and ledgers. The wait leaves at least 45 s of the budget for the send.
  const lockWaitMs = Math.max(0, Math.min(lockS * 1000, deadline - Date.now() - 45_000));
  const release = await takeLock(lockPath(io.env), lockWaitMs);
  if (!release) return refuse(`another imsg-say send held the lock for ${Math.round(lockWaitMs / 1000)} s`);
  let tmpDir: string | null = null;
  try {
    // Attempts whose sender stopped: settle them from chat.db before anything else.
    const rec = reconcile(ledger, b.chatDb);
    for (const r of rec.settled) {
      console.error(`imsg-say: an earlier attempt ${r.ref} had stopped; recorded as ${r.result.outcome}${r.result.rowid ? ` (row ${r.result.rowid})` : ""}`);
    }
    if (rec.error) return refuse(`earlier stopped attempts could not be settled (${rec.error}), so this send would leave no record`);
    const lines = readLedger(ledger).lines;
    const key = { handle, bodySha: line.request.body_sha256 ?? "", replyTo: replyKey(line.in_reply_to) };
    let prior: { line: LedgerLine; kind: "confirmed" | "uncertain" } | null = null;
    if (v["retry-ref"] !== undefined) {
      const named = lineOfRef(lines, v["retry-ref"]);
      if (!named) return refuse(`--retry-ref ${v["retry-ref"]} is not in the ledger`);
      if (!sameMessage(named, key)) return refuse(`--retry-ref ${named.ref} is a different message (handle, body or reply target differ)`);
      if (named.result.outcome === "sent_confirmed") prior = { line: named, kind: "confirmed" };
      else if (named.result.outcome !== "refused" && named.result.outcome !== "send_failed") prior = { line: named, kind: "uncertain" };
    } else {
      prior = priorAttempt(lines, key);
    }
    if (prior?.kind === "confirmed") {
      const p = prior.line.result;
      return finish(
        {
          exit: 0,
          outcome: "already_sent",
          reason: `this retries ${prior.line.ref}, which went out (row ${p.rowid}, ${p.settled_by === "reconcile" ? "settled from chat.db after its run stopped" : "confirmed"}) at ${prior.line.at}; nothing was sent again`,
        },
        { rowid: p.rowid, guid: p.guid, service: p.service, delivered: p.delivered, thread_originator_guid: p.thread_originator_guid, error: p.error },
      );
    }
    if (prior?.kind === "uncertain" && v["resend-after-check"] !== true) {
      return refuse(
        `this retries ${prior.line.ref} (the same text to ${handle}${key.replyTo ? `, replying to ${key.replyTo}` : ""}), which ended ${prior.line.result.outcome} at ${prior.line.at}; check chat.db for that ref, then pass --resend-after-check to send again`,
      );
    }

    const { footer, text } = compose(mintRef(usedRefs(lines)));
    const sinceNs = appleNs(Date.now() - 5000);
    // The intent line comes BEFORE the send: a run killed from here on is settled by the next one, never resent blindly.
    const intentError = append({ ...line, at: isoWithOffset(), result: pendingResult("pending") });
    if (intentError) {
      line.ref = null;
      return refuse(`the ledger ${ledger} cannot be written (${intentError}), so the send would leave no record`);
    }

    let cmd: string[];
    if (mode === "send") {
      // One argv segment: imsg's parser reads a separate value that starts with "-" as an option (a "- milk" list).
      cmd = [tool, "send", `--to=${handle}`, `--text=${text}`, `--service=${service ?? "auto"}`, "--json"];
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), "imsg-say-"));
      const f = join(tmpDir, "body.txt");
      writeFileSync(f, text, { mode: 0o600 });
      const targetGuid = target?.guid ?? "";
      cmd = [tool, "--to", handle, "--reply-to-guid", targetGuid, "--text-file", f, "--json", "--confirm-timeout-s", String(Math.ceil(confirmS))];
    }
    let spawned = false;
    try {
      const toolMs = Math.max(5_000, deadline - Date.now() - (confirmS + 6) * 1000);
      const run = await runTool(cmd, toolMs);
      if (run.startError !== null) {
        return finish({ exit: 1, outcome: "send_failed", reason: `the tool could not be started (${run.startError}); nothing was sent` });
      }
      spawned = true;
      const out = lastJson(run.stdout);
      const reportedRaw = mode === "send" ? out?.guid : out?.sent_guid;
      const reported = typeof reportedRaw === "string" && reportedRaw ? reportedRaw : null;
      const disposition = DISPOSITION.exec(`${run.stdout}\n${run.stderr}`)?.[1] ?? null;
      const failedEarly = run.exit !== 0 && run.exit !== null && disposition === "not_started";
      const waitS = Math.max(1, Math.min(failedEarly ? 3 : confirmS, (deadline - Date.now()) / 1000 - 2));

      let row: MessageRow | null = null;
      let dbProblem: string | null = null;
      try {
        const db = new ChatDb(b.chatDb);
        try {
          row = await waitForRow(db, handle, footer, reported, sinceNs, waitS * 1000, Math.max(0, Math.min(5000, deadline - Date.now() - 1000)));
        } finally {
          db.close();
        }
      } catch (e) {
        dbProblem = `chat.db could not be read: ${e instanceof Error ? e.message : e}`;
      }
      let verdict = classify({ mode, handle, toolExit: run.exit, disposition, row, footer, target, waitedS: Math.round(waitS) });
      if (dbProblem && verdict.exit !== 0) verdict = { exit: 3, outcome: "sent_unconfirmed", reason: dbProblem };
      line.channel = channelOf(row?.service);
      return finish(verdict, {
        rowid: row?.rowid ?? (typeof out?.id === "number" ? out.id : null),
        guid: row?.guid ?? reported,
        service: row?.service ?? null,
        delivered: row ? row.isDelivered : null,
        thread_originator_guid: row?.threadOriginatorGuid ?? null,
        error: row ? row.error : null,
        tool_exit: run.exit,
        tool_stderr: redact(run.stderr, text),
      });
    } catch (e) {
      // Anything unexpected once the intent is recorded: never "failed" when the tool may have run.
      const msg = e instanceof Error ? e.message : String(e);
      return finish(
        spawned
          ? { exit: 3, outcome: "sent_unconfirmed", reason: `imsg-say stopped after the tool ran: ${redact(msg, text) ?? ""}` }
          : { exit: 1, outcome: "send_failed", reason: `imsg-say stopped before the tool ran: ${redact(msg, text) ?? ""}` },
      );
    }
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    release();
  }
}

const LEDGER_OPTIONS = {
  ref: { type: "string" },
  all: { type: "boolean" },
  since: { type: "string" },
  limit: { type: "string" },
  from: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  "chat-db": { type: "string" },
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
  const path = ledgerPath(v.ledger, io.env);
  if (sub === "path") {
    console.log(path);
    return 0;
  }
  if (sub === "reconcile") {
    const release = await takeLock(lockPath(io.env), 30_000);
    if (!release) throw new UsageError("another imsg-say send holds the lock; try again");
    try {
      const { settled, error } = reconcile(path, bins(v, io.env).chatDb);
      const still = pendingAttempts(readLedger(path).lines).length;
      if (v.json) console.log(JSON.stringify({ ok: error === null, exit: error ? LEDGER_UNWRITABLE : 0, error, settled, pending: still }));
      else {
        for (const l of settled) console.log(`${l.ref}  ${l.result.outcome}  row=${l.result.rowid ?? "-"}  ${l.result.reason}`);
        console.error(`imsg-say: ${settled.length} stopped attempt(s) settled; ${still} still pending${error ? `; ${error}` : ""}`);
      }
      return error ? LEDGER_UNWRITABLE : 0;
    } finally {
      release();
    }
  }
  if (sub === "show") {
    const { lines, bad } = readLedger(path);
    let rows = v.all ? lines : latestByRef(lines);
    if (v.ref) {
      const want = v.ref.startsWith("im:") ? v.ref : `im:${v.ref}`;
      rows = rows.filter((l) => l.ref === want);
    }
    if (v.since) {
      const t = parseSince(v.since);
      rows = rows.filter((l) => Date.parse(l.at) >= t);
    }
    const limit = v.limit === undefined ? 20 : Number(v.limit);
    if (!Number.isInteger(limit) || limit < 0) throw new UsageError("--limit: a whole number (0 = all)");
    if (limit > 0) rows = rows.slice(-limit);
    for (const n of bad) console.error(`imsg-say: ledger line ${n} is not JSON`);
    for (const l of rows) {
      if (v.json) {
        console.log(JSON.stringify(l));
        continue;
      }
      const r = l.result;
      const cols = [l.at, l.ref ?? "-", l.mode, r.outcome, `exit=${r.exit ?? "-"}`, `row=${r.rowid ?? "-"}`, l.channel ?? "-", l.handle, l.bot ? `bot=${l.bot.name}` : "person"];
      if (l.context.item) cols.push(`item=${l.context.item}`);
      console.log(cols.join("  "));
    }
    return 0;
  }
  if (sub === "migrate") {
    if (!v.from) throw new UsageError("ledger migrate needs --from <first-format ledger>");
    const used = usedRefs(readLedger(path).lines);
    let db: ChatDb | null = null;
    try {
      db = new ChatDb(bins(v, io.env).chatDb);
    } catch (e) {
      console.error(`imsg-say: chat.db not readable (${e instanceof Error ? e.message : e}); lines are converted without its facts`);
    }
    let added = 0;
    let skipped = 0;
    try {
      for (const raw of readFileSync(v.from, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        const old = JSON.parse(raw) as LegacyLine;
        if (typeof old.ref !== "string" || !/^im:[0-9a-f]{6}$/.test(old.ref) || typeof old.to !== "string" || typeof old.at !== "string") {
          throw new UsageError(`--from: a line without a valid at, ref and to: ${raw.slice(0, 80)}`);
        }
        if (used.has(old.ref.slice(3))) {
          skipped++;
          continue;
        }
        const row = old.guid && db ? db.byGuid(old.guid) : null;
        const facts = row ? { service: row.service, delivered: row.isDelivered, thread_originator_guid: row.threadOriginatorGuid, error: row.error } : null;
        const nl = fromLegacy(old, v.from, facts, VERSION);
        if (v["dry-run"]) console.log(JSON.stringify(nl));
        else appendLine(path, nl);
        used.add(old.ref.slice(3));
        added++;
      }
    } finally {
      db?.close();
    }
    console.error(`imsg-say: ${v["dry-run"] ? "would add" : "added"} ${added} line(s), skipped ${skipped} already in ${path}`);
    return 0;
  }
  throw new UsageError(`ledger: unknown subcommand '${sub}' (show, path, reconcile, migrate)`);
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
      console.error(`imsg-say: ${(e as Error).message}\n(imsg-say --help; nothing was sent)`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
