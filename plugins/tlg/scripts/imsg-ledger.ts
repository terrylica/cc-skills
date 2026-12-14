// imsg-ledger.ts — the imsg-say request ledger: one JSON line per send or reply attempt, append-only, local only.
//
// Default path ${XDG_DATA_HOME:-~/.local/share}/imsg-say/sent.jsonl; `--ledger` or IMSG_SAY_LEDGER overrides it. Each line
// follows imsg-ledger.schema.json (schema 1). The text of a message is NEVER written: only its SHA-256 and length.
//
// A send writes TWO lines with the same ref: an intent line (outcome `pending`) BEFORE the tool runs, and the final line
// after it. A ref with an intent line and no final line is an attempt whose sender stopped; the next run looks the ref up
// in chat.db and records what happened (pendingAttempts, below), so a killed send is confirmed, not sent again.
//
// Also here: minting the `im:` reference (6 hex from a CSPRNG, unique against every ref already in the ledger), BC time
// with its offset, the one-send-at-a-time lock (machine-wide: Messages is), and the conversion of the first ledger's
// lines (2026-12-13, kept by an earlier sender) into this format.
//
// lark-ledger.ts (the Lark sender's ledger) reuses the channel-free helpers: isoWithOffset, sha256Hex, mintRef, appendLine,
// takeLock, latestByRef and pendingAttempts.

import { createHash, getRandomValues } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LEDGER_SCHEMA = 1 as const;
export const BC_ZONE = "America/Vancouver";

export type Outcome =
  | "pending"
  | "sent_confirmed"
  | "already_sent"
  | "send_failed"
  | "refused"
  | "sent_unconfirmed"
  | "interrupted"
  | "dry_run"
  | "migrated";
export type ExitCode = 0 | 1 | 2 | 3 | 4;

export interface LedgerResult {
  exit: ExitCode | null;
  outcome: Outcome;
  reason: string | null;
  rowid: number | null;
  guid: string | null;
  service: string | null;
  delivered: boolean | null;
  thread_originator_guid: string | null;
  error: number | null;
  tool_exit: number | null;
  tool_stderr: string | null;
  /**
   * Who wrote this result: `sender`, the run that made the attempt and reported it to its caller, or `reconcile`, a later
   * run that settled an attempt whose sender stopped before reporting. Absent on lines written before 1.2.0 (= sender).
   */
  settled_by?: "sender" | "reconcile";
  /** One entry per --file, in order: the attachment row chat.db shows for it (null fields when none was found). Since 1.3.0. */
  attachments?: AttachmentResult[] | null;
}

/** A file a send carried, as the ledger records it: its name, size and SHA-256, never its content. Since 1.3.0. */
export interface FileRef {
  name: string;
  size: number;
  sha256: string;
}

/** What chat.db shows for one sent file. */
export interface AttachmentResult {
  name: string;
  rowid: number | null;
  guid: string | null;
  attachment_guid: string | null;
  total_bytes: number | null;
  transfer_state: number | null;
  is_sent: boolean | null;
  error: number | null;
  /** How many attachment rows qualified (1 = this one; 0 = none; 2+ = ambiguous, so none is claimed). */
  candidates?: number;
}

/** The chat a chat target (--chat-guid | --chat-id | --chat-identifier) resolved to in chat.db. Since 1.3.0. */
export interface ChatRef {
  rowid: number;
  guid: string;
  identifier: string;
  style: number | null;
  display_name: string | null;
}

export interface LedgerLine {
  schema: typeof LEDGER_SCHEMA;
  at: string;
  ref: string | null;
  mode: "send" | "reply";
  channel: "imessage" | "sms" | "rcs" | null;
  handle: string | null;
  /** Set for a chat target (a group chat, say): the chat it resolved to; null or absent for --to and reply. */
  chat?: ChatRef | null;
  bot: { name: string; id: string } | null;
  cc_session: string | null;
  context: { item: string | null; label: string | null; orca_session: string | null };
  in_reply_to: { guid: string | null; rowid: number | null } | null;
  request: {
    argv: string[];
    service: "imessage" | "sms" | "auto" | null;
    dry_run: boolean;
    text_sha256: string | null;
    text_length: number | null;
    body_sha256: string | null;
    body_length: number | null;
    /** The files sent (--file), in order; null or absent for a text-only message. */
    files?: FileRef[] | null;
  };
  result: LedgerResult;
  tools: { "imsg-say": string; imsg: string | null; "imessage-reply": string | null };
  migrated?: { from: string; original: Record<string, unknown> };
}

/** An empty result for an attempt that has not finished. */
export function pendingResult(outcome: Outcome = "interrupted"): LedgerResult {
  return {
    exit: null,
    outcome,
    reason: null,
    rowid: null,
    guid: null,
    service: null,
    delivered: null,
    thread_originator_guid: null,
    error: null,
    tool_exit: null,
    tool_stderr: null,
  };
}

/** The ledger path: the flag, else IMSG_SAY_LEDGER, else ${XDG_DATA_HOME:-~/.local/share}/imsg-say/sent.jsonl. */
export function ledgerPath(flag: string | undefined, env: Record<string, string | undefined> = process.env): string {
  if (flag) return flag;
  if (env.IMSG_SAY_LEDGER) return env.IMSG_SAY_LEDGER;
  const data = env.XDG_DATA_HOME || join(homedir(), ".local/share");
  return join(data, "imsg-say", "sent.jsonl");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** chat.db's service name as a ledger channel: iMessage → imessage, SMS → sms, RCS → rcs; anything else null. */
export function channelOf(service: string | null | undefined): LedgerLine["channel"] {
  const s = (service ?? "").toLowerCase();
  return s === "imessage" || s === "sms" || s === "rcs" ? s : null;
}

/** ISO 8601 with milliseconds dropped and the zone's offset, e.g. 2026-12-13T14:58:59-07:00 in BC. */
export function isoWithOffset(d: Date = new Date(), zone: string = BC_ZONE): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const wall = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  const offMin = Math.round((wall - Math.floor(d.getTime() / 1000) * 1000) / 60000);
  const sign = offMin < 0 ? "-" : "+";
  const abs = Math.abs(offMin);
  const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off}`;
}

/** Every parsed line of the ledger, and the numbers of lines that could not be parsed. A missing ledger is empty. */
export function readLedger(path: string): { lines: LedgerLine[]; bad: number[] } {
  if (!existsSync(path)) return { lines: [], bad: [] };
  const lines: LedgerLine[] = [];
  const bad: number[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((raw, i) => {
      if (!raw.trim()) return;
      try {
        lines.push(JSON.parse(raw) as LedgerLine);
      } catch {
        bad.push(i + 1);
      }
    });
  return { lines, bad };
}

/** Every `im:` ref the ledger has used, as bare 6-hex strings. */
export function usedRefs(lines: readonly LedgerLine[]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) if (typeof l.ref === "string") out.add(l.ref.replace(/^im:/, ""));
  return out;
}

/** Six lowercase hex characters from the CSPRNG, not in `used`. Throws after 1000 collisions (a full ledger). */
export function mintRef(used: ReadonlySet<string>, random: (n: number) => Uint8Array = (n) => getRandomValues(new Uint8Array(n))): string {
  for (let i = 0; i < 1000; i++) {
    const ref = Buffer.from(random(3)).toString("hex");
    if (!used.has(ref)) return ref;
  }
  throw new Error("could not mint an unused im: reference in 1000 tries");
}

/** Append one line (the directory is created mode 700, the file kept mode 600). */
export function appendLine(path: string, line: LedgerLine | object): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// ── One send at a time ─────────────────────────────────────────────────────────────────────────────────────────────

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lock directory: IMSG_SAY_LOCK, else ~/.local/state/imsg-say/send.lock. One per user, whatever the ledger path. */
export function lockPath(env: Record<string, string | undefined> = process.env): string {
  return env.IMSG_SAY_LOCK || join(homedir(), ".local/state/imsg-say/send.lock");
}

function ownerPid(dir: string): number {
  try {
    return Number(JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")).pid) || 0;
  } catch {
    return 0; // not written yet (the owner is between mkdir and write), or gone
  }
}

/**
 * Take the lock (a directory holding the owner's pid), waiting up to `waitMs`. Returns a release function, or null when
 * the wait ran out. A lock whose owner is dead is taken over atomically: it is RENAMED to a unique name first (only one
 * contender's rename can succeed), and the renamed directory's owner is checked again; if it turns out to be a live
 * owner's (the dead lock was replaced in between), it is renamed back.
 */
export async function takeLock(dir: string, waitMs: number, sleep = (ms: number) => Bun.sleep(ms)): Promise<(() => void) | null> {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const pid = ownerPid(dir);
    if (pid > 0 && !alive(pid)) {
      const aside = `${dir}.stale-${process.pid}-${Buffer.from(getRandomValues(new Uint8Array(4))).toString("hex")}`;
      try {
        renameSync(dir, aside);
      } catch {
        continue; // another contender moved it first
      }
      if (ownerPid(aside) === pid) {
        rmSync(aside, { recursive: true, force: true });
      } else {
        try {
          renameSync(aside, dir); // a live owner's lock: give it back
        } catch {
          rmSync(aside, { recursive: true, force: true });
        }
      }
      continue;
    }
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

// ── Crash safety: intent lines ─────────────────────────────────────────────────────────────────────────────────────

/** The newest line per ref, in ledger order (refused lines, which have no ref, are kept as they are). */
export function latestByRef<T extends { readonly ref: string | null }>(lines: readonly T[]): T[] {
  const last = new Map<string, number>();
  lines.forEach((l, i) => {
    if (l.ref) last.set(l.ref, i);
  });
  return lines.filter((l, i) => !l.ref || last.get(l.ref) === i);
}

/** Attempts whose newest line is still the intent line: their sender stopped between the intent and the result. */
export function pendingAttempts<T extends { readonly ref: string | null; readonly result: { readonly outcome: string } }>(lines: readonly T[]): T[] {
  return latestByRef(lines).filter((l) => l.result.outcome === "pending");
}

/** Outcomes after which the same message must not simply be sent again. */
export const UNCERTAIN: ReadonlySet<Outcome> = new Set(["interrupted", "sent_unconfirmed"]);
/** How long an unresolved attempt (settled by reconcile, or uncertain) is matched against a new request. */
export const RETRY_WINDOW_MS = 24 * 3_600_000;

/** What makes two requests the same message: the handle (or chat), the body, the files, and for a reply its target. */
export interface MessageKey {
  readonly handle: string;
  readonly bodySha: string;
  /** The reply target's GUID (else `rowid:<n>`); null for a plain send. */
  readonly replyTo: string | null;
  /** The files' SHA-256s in order (filesKey); null or absent for a text-only message. */
  readonly files?: string | null;
  /** The chat target's GUID; null or absent for --to and reply. */
  readonly chatGuid?: string | null;
}

export function replyKey(inReplyTo: LedgerLine["in_reply_to"]): string | null {
  if (!inReplyTo) return null;
  return inReplyTo.guid ?? (inReplyTo.rowid === null ? null : `rowid:${inReplyTo.rowid}`);
}

/** The files of a request as one comparable string (their SHA-256s, in order); null for none. */
export function filesKey(files: readonly FileRef[] | null | undefined): string | null {
  return files && files.length > 0 ? files.map((f) => f.sha256).join(",") : null;
}

export function sameMessage(l: LedgerLine, k: MessageKey): boolean {
  return (
    l.handle === k.handle &&
    l.request.body_sha256 === k.bodySha &&
    replyKey(l.in_reply_to) === k.replyTo &&
    filesKey(l.request.files) === (k.files ?? null) &&
    (l.chat?.guid ?? null) === (k.chatGuid ?? null) &&
    !l.request.dry_run
  );
}

/**
 * The earlier attempt that a new request would RETRY, and how; null when the new request is a message of its own.
 * Only attempts whose sender never reported a result count as retried: a `sent_confirmed` settled by reconcile (the
 * killed run's message did go out: `confirmed`), or an `interrupted`/`sent_unconfirmed` attempt (`uncertain`). A send
 * that finished normally told its caller so, and the same text again is a deliberate repeat, which is sent.
 */
export function priorAttempt(lines: readonly LedgerLine[], key: MessageKey, now = Date.now()): { line: LedgerLine; kind: "confirmed" | "uncertain" } | null {
  for (const l of latestByRef(lines).toReversed()) {
    if (!sameMessage(l, key) || now - Date.parse(l.at) > RETRY_WINDOW_MS) continue;
    if (l.result.outcome === "sent_confirmed" && l.result.settled_by === "reconcile") return { line: l, kind: "confirmed" };
    if (UNCERTAIN.has(l.result.outcome)) return { line: l, kind: "uncertain" };
  }
  return null;
}

/** The newest line of one ref, or null. */
export function lineOfRef(lines: readonly LedgerLine[], ref: string): LedgerLine | null {
  const want = ref.startsWith("im:") ? ref : `im:${ref}`;
  return latestByRef(lines).find((l) => l.ref === want) ?? null;
}

// ── The first ledger (2026-12-13, kept by an earlier sender) ────────────────────────────────────────────────────────────────

/** A line of the first ledger: `{at, ref, to, bot, bot_id, cc_session, item, in_reply_to_rowid, rowid, guid, status, text_sha256_16}`. */
export interface LegacyLine {
  at: string;
  ref: string;
  to: string;
  bot?: string;
  bot_id?: string;
  cc_session?: string;
  item?: string;
  in_reply_to_rowid?: string | number;
  rowid?: number;
  guid?: string;
  status?: string;
  text_sha256_16?: string;
}

/** The first ledger's keys; anything else in a line (a text field, say) is never copied. */
export const LEGACY_KEYS = ["at", "ref", "to", "bot", "bot_id", "cc_session", "item", "in_reply_to_rowid", "rowid", "guid", "status", "text_sha256_16"] as const;

/** Only the known keys of a first-ledger line, with their values only when they are strings or numbers. */
export function knownLegacyFields(old: LegacyLine): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const k of LEGACY_KEYS) {
    const v = (old as unknown as Record<string, unknown>)[k];
    if (typeof v === "string" || typeof v === "number") out[k] = v;
  }
  return out;
}

/** Facts chat.db still holds about a migrated message, read at migration time. */
export interface RowFacts {
  service: string | null;
  delivered: boolean;
  thread_originator_guid: string | null;
  error: number;
}

/** Convert one first-ledger line. It held no text, so the original is kept whole under `migrated.original`. */
export function fromLegacy(old: LegacyLine, from: string, facts: RowFacts | null, version: string): LedgerLine {
  const replyRow = old.in_reply_to_rowid === undefined ? null : Number(old.in_reply_to_rowid);
  return {
    schema: LEDGER_SCHEMA,
    at: old.at,
    ref: old.ref,
    mode: facts?.thread_originator_guid ? "reply" : "send",
    channel: channelOf(facts?.service),
    handle: old.to,
    bot: old.bot && old.bot_id ? { name: old.bot, id: old.bot_id } : null,
    cc_session: old.cc_session ?? null,
    context: { item: old.item ?? null, label: null, orca_session: null },
    in_reply_to: replyRow === null ? null : { guid: null, rowid: Number.isFinite(replyRow) ? replyRow : null },
    request: { argv: [], service: null, dry_run: false, text_sha256: null, text_length: null, body_sha256: null, body_length: null },
    result: {
      ...pendingResult("migrated"),
      reason: `converted from the first ledger${old.status ? ` (status ${old.status})` : ""}`,
      rowid: old.rowid ?? null,
      guid: old.guid ?? null,
      service: facts?.service ?? null,
      delivered: facts ? facts.delivered : null,
      thread_originator_guid: facts?.thread_originator_guid ?? null,
      error: facts ? facts.error : null,
    },
    tools: { "imsg-say": version, imsg: null, "imessage-reply": null },
    migrated: { from, original: knownLegacyFields(old) },
  };
}
