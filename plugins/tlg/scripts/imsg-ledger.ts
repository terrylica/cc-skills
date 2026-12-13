// imsg-ledger.ts — the imsg-say request ledger: one JSON line per send or reply attempt, append-only, local only.
//
// Default path ${XDG_DATA_HOME:-~/.local/share}/imsg-say/sent.jsonl; `--ledger` or IMSG_SAY_LEDGER overrides it. Each line
// follows imsg-ledger.schema.json (schema 1). The text of a message is NEVER written: only its SHA-256 and length.
//
// Also here: minting the `im:` reference (6 hex from a CSPRNG, unique against every ref already in the ledger), BC time
// with its offset, the one-send-at-a-time lock, the in-flight record that survives a crash, and the conversion of the
// first ledger's lines (2026-12-13, kept by an earlier sender) into this format.

import { createHash, getRandomValues } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LEDGER_SCHEMA = 1 as const;
export const BC_ZONE = "America/Vancouver";

export type Outcome = "sent_confirmed" | "send_failed" | "refused" | "sent_unconfirmed" | "interrupted" | "dry_run" | "migrated";
export type ExitCode = 0 | 1 | 2 | 3;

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
}

export interface LedgerLine {
  schema: typeof LEDGER_SCHEMA;
  at: string;
  ref: string | null;
  mode: "send" | "reply";
  channel: "imessage" | "sms" | "rcs" | null;
  handle: string | null;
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
export function appendLine(path: string, line: LedgerLine): void {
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

/**
 * Take the send lock (a directory beside the ledger, `send.lock`, holding the owner's pid), waiting up to `waitMs`.
 * A lock whose owner is no longer running is taken over. Returns a release function, or null when the wait ran out.
 */
export async function takeLock(ledger: string, waitMs: number, sleep = (ms: number) => Bun.sleep(ms)): Promise<(() => void) | null> {
  const dir = join(dirname(ledger), "send.lock");
  mkdirSync(dirname(ledger), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = Number(JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")).pid);
      } catch {
        // owner.json not written yet (the owner is between mkdir and write) or unreadable: wait.
      }
      if (pid > 0 && !alive(pid)) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) return null;
      await sleep(250);
    }
  }
}

// ── Crash safety ───────────────────────────────────────────────────────────────────────────────────────────────────

/** The in-flight record: the attempt's line, written just before the send and removed once its final line is appended. */
export function inflightPath(ledger: string): string {
  return join(dirname(ledger), "inflight.json");
}

export function writeInflight(ledger: string, line: LedgerLine): void {
  writeFileSync(inflightPath(ledger), JSON.stringify(line), { mode: 0o600 });
}

export function clearInflight(ledger: string): void {
  rmSync(inflightPath(ledger), { force: true });
}

/**
 * An in-flight record left by a sender that died mid-send becomes a ledger line with outcome `interrupted` (call under the
 * lock). Returns that line, or null when there was none.
 */
export function recoverInflight(ledger: string): LedgerLine | null {
  const p = inflightPath(ledger);
  if (!existsSync(p)) return null;
  let line: LedgerLine;
  try {
    line = JSON.parse(readFileSync(p, "utf8")) as LedgerLine;
  } catch {
    rmSync(p, { force: true });
    return null;
  }
  line.result = { ...pendingResult("interrupted"), reason: "the sender stopped during the send; check chat.db for the ref before sending again" };
  appendLine(ledger, line);
  rmSync(p, { force: true });
  return line;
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
    migrated: { from, original: { ...old } },
  };
}
