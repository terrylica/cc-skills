// lark-ledger.ts — the lark-say request ledger: one JSON line per send or reply attempt, append-only, local only.
//
// Default path ${XDG_DATA_HOME:-~/.local/share}/lark-say/sent.jsonl; `--ledger` or LARK_SAY_LEDGER overrides it. Each line
// follows lark-ledger.schema.json (schema 1). The text of a message is NEVER written: only its SHA-256 and length.
//
// A send writes TWO lines with the same ref: an intent line (outcome `pending`) BEFORE lark-cli runs, and the result line
// after it. A ref whose newest line is still the intent is an attempt whose sender stopped. Lark offers a user no way to
// find a message by its text without a chat-history scope this app lacks, so such an attempt is settled as `interrupted`
// (reconcile, below), and a later request for the same message is refused until the caller has looked
// (--resend-after-check). The resend then reuses the stopped attempt's ref and idempotency key while Lark still honours the
// key (one hour), so if the first attempt did go out Lark does not deliver a second copy.
//
// The channel-free helpers (BC time, SHA-256, minting, appending, the lock, newest line per ref) come from imsg-ledger.ts.

import { getRandomValues } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendLine, isoWithOffset, latestByRef, pendingAttempts, readLedger as readAny } from "./imsg-ledger.ts";

export const LARK_LEDGER_SCHEMA = 1 as const;

export type LarkOutcome =
  | "pending"
  | "sent_confirmed"
  | "already_sent"
  | "send_failed"
  | "refused"
  | "sent_unconfirmed"
  | "interrupted"
  | "dry_run";
export type LarkExit = 0 | 1 | 2 | 3 | 4;

/** Where a message goes: a chat (oc_), a person by open_id (ou_), or a reply to a message (om_). */
export interface LarkTarget {
  kind: "chat_id" | "user_id" | "message_id";
  id: string;
}

export interface LarkResult {
  exit: LarkExit | null;
  outcome: LarkOutcome;
  reason: string | null;
  /** Lark's id of the sent message (om_…), once lark-cli reported it. */
  message_id: string | null;
  /** The chat it landed in (oc_…), from lark-cli or the read-back. */
  chat_id: string | null;
  /** What the read-back shows: msg_type, whether the footer element is italic, and the reply/thread links. */
  msg_type: string | null;
  footer_italic: boolean | null;
  parent_id: string | null;
  root_id: string | null;
  thread_id: string | null;
  tool_exit: number | null;
  /** lark-cli's error code and message, with every stretch shared with the text replaced by [text]. */
  tool_error: string | null;
  settled_by?: "sender" | "reconcile";
}

export interface LarkLedgerLine {
  schema: typeof LARK_LEDGER_SCHEMA;
  at: string;
  /** `lk:<6 hex>`, minted before the send and printed at the end of the footer; null for a refusal before minting. */
  ref: string | null;
  mode: "send" | "reply";
  target: LarkTarget | null;
  /** Copied from the result once known, so `ledger show` and a grep find the om_ id on the line itself. */
  message_id: string | null;
  chat_id: string | null;
  bot: { name: string; id: string } | null;
  cc_session: string | null;
  context: { item: string | null; label: string | null; orca_session: string | null };
  request: {
    argv: string[];
    format: "markdown" | "plain";
    reply_in_thread: boolean;
    /** The idempotency key lark-cli was given (`lk-<ref>-<16 hex>`): Lark delivers at most one message per key per hour. */
    idempotency_key: string | null;
    dry_run: boolean;
    body_sha256: string | null;
    body_length: number | null;
    content_sha256: string | null;
    content_length: number | null;
  };
  result: LarkResult;
  tools: { "lark-say": string; "lark-cli": string | null };
}

export function pendingLarkResult(outcome: LarkOutcome = "interrupted"): LarkResult {
  return {
    exit: null,
    outcome,
    reason: null,
    message_id: null,
    chat_id: null,
    msg_type: null,
    footer_italic: null,
    parent_id: null,
    root_id: null,
    thread_id: null,
    tool_exit: null,
    tool_error: null,
  };
}

/** The ledger path: the flag, else LARK_SAY_LEDGER, else ${XDG_DATA_HOME:-~/.local/share}/lark-say/sent.jsonl. */
export function larkLedgerPath(flag: string | undefined, env: Record<string, string | undefined> = process.env): string {
  if (flag) return flag;
  if (env.LARK_SAY_LEDGER) return env.LARK_SAY_LEDGER;
  const data = env.XDG_DATA_HOME || join(homedir(), ".local/share");
  return join(data, "lark-say", "sent.jsonl");
}

/** The lock directory: LARK_SAY_LOCK, else ~/.local/state/lark-say/send.lock. One per user, whatever the ledger path. */
export function larkLockPath(env: Record<string, string | undefined> = process.env): string {
  return env.LARK_SAY_LOCK || join(homedir(), ".local/state/lark-say/send.lock");
}

export function readLarkLedger(path: string): { lines: LarkLedgerLine[]; bad: number[] } {
  const { lines, bad } = readAny(path);
  return { lines: lines as unknown as LarkLedgerLine[], bad };
}

/** Every `lk:` ref the ledger has used, as bare 6-hex strings. */
export function usedLarkRefs(lines: readonly LarkLedgerLine[]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) if (typeof l.ref === "string") out.add(l.ref.replace(/^lk:/, ""));
  return out;
}

/**
 * The idempotency key for one attempt: `lk-<ref>-<16 hex>`, 26 characters (Lark allows 50). The random part keeps two
 * machines, each with its own ledger, that mint the same 6-hex ref within the hour from having one message swallowed.
 */
export function idempotencyKey(ref: string, random: (n: number) => Uint8Array = (n) => getRandomValues(new Uint8Array(n))): string {
  return `lk-${ref}-${Buffer.from(random(8)).toString("hex")}`;
}

/** How long Lark honours an idempotency key; a resend inside it (with a margin) reuses the stopped attempt's key. */
export const IDEMPOTENCY_WINDOW_MS = 55 * 60_000;

/** The newest line of one ref, or null. */
export function larkLineOfRef(lines: readonly LarkLedgerLine[], ref: string): LarkLedgerLine | null {
  const want = ref.startsWith("lk:") ? ref : `lk:${ref}`;
  return latestByRef(lines).find((l) => l.ref === want) ?? null;
}

/** What makes two requests the same message: the target, the body, the body format and, for a reply, whether in thread. */
export interface LarkMessageKey {
  readonly target: string;
  readonly bodySha: string;
  readonly format: "markdown" | "plain";
  readonly replyInThread: boolean;
}

export function targetKey(t: LarkTarget | null): string {
  return t ? `${t.kind}:${t.id}` : "";
}

export function sameLarkMessage(l: LarkLedgerLine, k: LarkMessageKey): boolean {
  return (
    targetKey(l.target) === k.target &&
    l.request.body_sha256 === k.bodySha &&
    l.request.format === k.format &&
    l.request.reply_in_thread === k.replyInThread &&
    !l.request.dry_run
  );
}

const UNCERTAIN: ReadonlySet<LarkOutcome> = new Set(["interrupted", "sent_unconfirmed"]);
export const LARK_RETRY_WINDOW_MS = 24 * 3_600_000;

/**
 * The earlier attempt a new request would RETRY, and how; null when the new request is a message of its own. As in
 * imsg-ledger: only attempts whose sender never reported a result (settled by reconcile), or that ended uncertain, count.
 * A send that finished normally told its caller so; the same text again is a deliberate repeat, which is sent.
 */
export function priorLarkAttempt(
  lines: readonly LarkLedgerLine[],
  key: LarkMessageKey,
  now = Date.now(),
): { line: LarkLedgerLine; kind: "confirmed" | "uncertain" } | null {
  for (const l of latestByRef(lines).toReversed()) {
    if (!sameLarkMessage(l, key) || now - Date.parse(l.at) > LARK_RETRY_WINDOW_MS) continue;
    if (l.result.outcome === "sent_confirmed" && l.result.settled_by === "reconcile") return { line: l, kind: "confirmed" };
    if (UNCERTAIN.has(l.result.outcome)) return { line: l, kind: "uncertain" };
  }
  return null;
}

/** When the attempt with this ref first started: its intent line's time (the oldest line of the ref). */
export function startedAt(lines: readonly LarkLedgerLine[], ref: string): number | null {
  const first = lines.find((l) => l.ref === ref);
  return first ? Date.parse(first.at) : null;
}

/**
 * Settle every attempt whose sender stopped after its intent line (call under the lock): append an `interrupted` result,
 * `settled_by: reconcile`. Without the om_ id there is nothing to read back. Returns the error text when the ledger
 * cannot be read or written, leaving the rest pending.
 */
export function reconcileLark(ledger: string): { settled: LarkLedgerLine[]; error: string | null } {
  let pending: LarkLedgerLine[];
  try {
    pending = pendingAttempts(readLarkLedger(ledger).lines);
  } catch (e) {
    return { settled: [], error: `cannot read ${ledger}: ${e instanceof Error ? e.message : e}` };
  }
  const out: LarkLedgerLine[] = [];
  for (const p of pending) {
    const line: LarkLedgerLine = {
      ...p,
      at: isoWithOffset(),
      result: {
        ...pendingLarkResult("interrupted"),
        reason:
          "the sender stopped after its intent line, before lark-cli reported a message id; whether it went out is unknown. Look in the chat, then resend with --resend-after-check (inside the hour it reuses this ref and idempotency key, so Lark delivers at most one)",
        settled_by: "reconcile",
      },
    };
    try {
      appendLine(ledger, line);
    } catch (e) {
      return { settled: out, error: `cannot write ${ledger}: ${e instanceof Error ? e.message : e}` };
    }
    out.push(line);
  }
  return { settled: out, error: null };
}
