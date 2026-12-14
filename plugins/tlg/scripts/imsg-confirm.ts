// imsg-confirm.ts — what chat.db shows after an imsg-say send: find the sent row (and, with --file, its attachment rows),
// classify the attempt from the tool's exit and those rows, and settle attempts whose sender stopped (reconcile).
//
// Split out of imsg-say.ts (1.3.0) when attachments and chat targets were added; imsg-say re-exports the pure parts
// (classify, pickRow, sameHandle, inChat) so its tests and callers keep importing them from there.

import { attachmentResult, attachmentsSettled, classifyFiles, pickAttachment, type Verdict } from "./imsg-attach.ts";
import { ChatDb, appleNs, type MessageRow, type Where } from "./imsg-chatdb.ts";
import { type AttachmentResult, appendLine, channelOf, type FileRef, isoWithOffset, type LedgerLine, pendingAttempts, readLedger } from "./imsg-ledger.ts";

/** Same chat identifier: case-insensitive, and E.164 vs email kept apart. */
export function sameHandle(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** The row is in the chat the send went to: that chat by ROWID for a chat target, else the handle's chat. */
export function inChat(row: { chatIdentifier: string | null; chatRowid: number | null }, handle: string, chatRowid: number | null = null): boolean {
  return chatRowid === null ? sameHandle(row.chatIdentifier, handle) : row.chatRowid === chatRowid;
}

/** What one attempt came to, from the tool's exit and what chat.db shows. Never "sent" without the row. */
export function classify(i: {
  mode: "send" | "reply";
  handle: string;
  /** A chat target's chat.ROWID: the row must be in that chat. Null or absent for --to and reply. */
  chatRowid?: number | null;
  toolExit: number | null;
  disposition: string | null;
  row: MessageRow | null;
  footer: string;
  target: MessageRow | null;
  waitedS: number;
}): Verdict {
  const { row } = i;
  if (row) {
    // Identity first (outgoing, this footer, this chat), then state: an unrelated row (a GUID imsg reported for some
    // other message) can never turn a possible send into "failed" by carrying an error of its own.
    if (!row.isFromMe) return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is not an outgoing message` };
    if (!row.text.trimEnd().endsWith(i.footer)) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} does not end with this message's footer` };
    }
    if (!inChat(row, i.handle, i.chatRowid ?? null)) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is in chat ${row.chatIdentifier}, not ${i.handle}` };
    }
    if (row.error !== 0) return { exit: 1, outcome: "send_failed", reason: `chat.db row ${row.rowid} carries error ${row.error}` };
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
export function pickRow(
  byGuid: MessageRow | null,
  candidates: readonly MessageRow[],
  handle: string,
  footer: string,
  chatRowid: number | null = null,
): MessageRow | null {
  const ours = (r: MessageRow | null): r is MessageRow => r?.isFromMe === true && inChat(r, handle, chatRowid) && r.text.trimEnd().endsWith(footer);
  if (ours(byGuid)) return byGuid;
  return candidates.find(ours) ?? byGuid;
}

/**
 * The sent row (see pickRow), polled until it is marked sent or carries an error, or `waitMs` runs out; then up to
 * `deliveredMs` more for the delivery receipt (recorded, not required). Returns the last row seen, which may be unsent.
 */
export async function waitForRow(
  db: ChatDb,
  where: Where,
  footer: string,
  guid: string | null,
  sinceNs: bigint,
  waitMs: number,
  deliveredMs: number,
): Promise<MessageRow | null> {
  const deadline = Date.now() + waitMs;
  let row: MessageRow | null = null;
  while (true) {
    row = pickRow(guid ? db.byGuid(guid) : null, db.outgoing(where, sinceNs), where.handle, footer, where.chatRowid);
    const settled = row?.text.trimEnd().endsWith(footer) === true && (row.isSent || row.error !== 0);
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

/**
 * Each file's attachment row after the confirmed text row (see pickAttachment), polled until every one is settled or
 * `waitMs` runs out. The search is anchored to the text row's own chat (by ROWID), so a --to handle with an iMessage and
 * an SMS chat of the same identifier can never pair this send's text with another chat's attachment.
 */
export async function waitForAttachments(db: ChatDb, where: Where, textRow: MessageRow, files: readonly FileRef[], waitMs: number): Promise<AttachmentResult[]> {
  const deadline = Date.now() + waitMs;
  while (true) {
    const found = findAttachments(db, where, textRow, files);
    if (attachmentsSettled(found) || Date.now() >= deadline) return found;
    await Bun.sleep(400);
  }
}

/** Each file's attachment row as chat.db shows it now; a row in `claimed` (another attempt's) is never taken again. */
function findAttachments(db: ChatDb, where: Where, textRow: MessageRow, files: readonly FileRef[], claimed: Set<string> = new Set()): AttachmentResult[] {
  const anchored: Where = { handle: where.handle, chatRowid: textRow.chatRowid ?? where.chatRowid };
  const rows = db.outgoingAttachments(anchored, textRow.date);
  return files.map((f) => {
    const { row, candidates } = pickAttachment(rows, f.name, { rowid: textRow.rowid, ns: textRow.date }, claimed);
    if (row) claimed.add(row.attachmentGuid);
    return attachmentResult(f.name, row, candidates);
  });
}

/** The outgoing row whose footer ends with this ref, where the send went, at or after `sinceMs`; null when there is none. */
function rowForRef(db: ChatDb, where: Where, ref: string, sinceMs: number): MessageRow | null {
  const tail = ` · ${ref}`;
  return db.outgoing(where, appleNs(sinceMs)).find((r) => r.text.trimEnd().endsWith(tail)) ?? null;
}

/** Where a ledger line's send went: its chat target's chat, else its handle. */
function whereOf(l: LedgerLine): Where | null {
  if (!l.handle) return null;
  return { handle: l.handle, chatRowid: l.chat?.rowid ?? null };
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
  // Attachment rows already claimed, by any attempt the ledger has recorded or one settled in this pass: a row is never
  // credited to two attempts. (Two stopped attempts that both see the same row see two candidates if both rows exist,
  // which is ambiguous and so unconfirmed, never a guess.)
  const claimed = new Set<string>();
  try {
    for (const l of readLedger(ledger).lines) for (const a of l.result.attachments ?? []) if (a.attachment_guid) claimed.add(a.attachment_guid);
  } catch {
    // read just above; a failure here only means fewer seeds
  }
  try {
    for (const p of pending) {
      const where = whereOf(p);
      const row = db && where && p.ref ? rowForRef(db, where, p.ref, Date.parse(p.at) - 60_000) : null;
      const line: LedgerLine = { ...p, at: isoWithOffset(), channel: channelOf(row?.service) };
      const base = { ...p.result, tool_exit: null, tool_stderr: null, settled_by: "reconcile" as const };
      // A send with files went out only if each file's attachment row did too.
      const files = p.request.files ?? [];
      let found: AttachmentResult[] = [];
      if (db && where && row && files.length > 0) {
        try {
          found = findAttachments(db, where, row, files, claimed);
        } catch {
          found = []; // unreadable: classifyFiles below counts the missing results as unconfirmed
        }
      }
      if (found.length > 0) base.attachments = found;
      const fileProblem =
        row?.isSent && row.error === 0 ? classifyFiles({ exit: 0, outcome: "sent_confirmed", reason: null }, row, found, 0, files.length) : null;
      if (row?.isSent && row.error === 0 && fileProblem?.exit !== 0) {
        line.result = {
          ...base,
          exit: 3,
          outcome: "sent_unconfirmed",
          reason: `recovered: the sender stopped; ${fileProblem?.reason ?? "an attachment is unconfirmed"}`,
          rowid: row.rowid,
          guid: row.guid,
          service: row.service,
          delivered: row.isDelivered,
          thread_originator_guid: row.threadOriginatorGuid,
          error: row.error,
        };
      } else if (row?.isSent && row.error === 0) {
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
