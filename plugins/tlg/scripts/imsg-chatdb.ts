// imsg-chatdb.ts — read-only access to Messages' chat.db for imsg-say: find a message by GUID or ROWID, find a chat by its
// ROWID, GUID or identifier, list the outgoing messages (and outgoing attachments) of a chat since an instant, and decode
// the text Messages keeps only in `attributedBody` on recent macOS.
//
// Always opened read-only (bun:sqlite { readonly: true }); nothing here writes to chat.db. Times in chat.db are
// nanoseconds since 2001-01-01 UTC (Apple's epoch).

import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CHAT_DB = join(homedir(), "Library/Messages/chat.db");
export const APPLE_EPOCH_S = 978307200;

/** chat.db's time for a JS instant: nanoseconds since 2001-01-01, as a BigInt (it exceeds 2^53). */
export function appleNs(ms: number): bigint {
  return BigInt(Math.floor(ms - APPLE_EPOCH_S * 1000)) * 1_000_000n;
}

/**
 * The NSString payload of a typedstream `attributedBody`: the bytes after the first `+` that follows "NSString", with a
 * one-byte length, or 0x81 + 2 bytes / 0x82 + 4 bytes little-endian. Null when the blob holds no string.
 */
export function decodeAttributedBody(blob: Uint8Array | null | undefined): string | null {
  if (!blob || blob.length === 0) return null;
  const buf = Buffer.from(blob);
  const i = buf.indexOf("NSString");
  if (i < 0) return null;
  const j = buf.indexOf(0x2b, i);
  if (j < 0 || j + 1 >= buf.length) return null;
  let n = buf[j + 1]!;
  let k = j + 2;
  if (n === 0x81) {
    if (k + 2 > buf.length) return null;
    n = buf.readUInt16LE(k);
    k += 2;
  } else if (n === 0x82) {
    if (k + 4 > buf.length) return null;
    n = buf.readUInt32LE(k);
    k += 4;
  }
  return buf.subarray(k, k + n).toString("utf8");
}

/** A message's visible text: `text` when it holds more than placeholders, else the decoded attributedBody. */
export function messageText(text: string | null, body: Uint8Array | null): string {
  const t = text?.replace(/[￼\s]/g, "") ? text : decodeAttributedBody(body);
  return (t ?? "").replace(/￼/g, "");
}

export interface MessageRow {
  readonly rowid: number;
  readonly guid: string;
  readonly isFromMe: boolean;
  readonly text: string;
  readonly service: string | null;
  readonly isSent: boolean;
  readonly isDelivered: boolean;
  readonly error: number;
  readonly threadOriginatorGuid: string | null;
  readonly chatIdentifier: string | null;
  /** chat.ROWID of the message's chat; null when it is in none. */
  readonly chatRowid: number | null;
  /** chat.style: 45 a one-to-one chat, 43 a group. */
  readonly chatStyle: number | null;
  readonly date: bigint;
}

/** A chat as a chat target (`--chat-id | --chat-guid | --chat-identifier`) names it. */
export interface ChatInfo {
  readonly rowid: number;
  readonly guid: string;
  readonly identifier: string;
  /** 45 a one-to-one chat, 43 a group. */
  readonly style: number | null;
  readonly displayName: string | null;
}

/** An outgoing message that carries an attachment, with the attachment's own row. */
export interface AttachmentRow {
  readonly messageRowid: number;
  readonly messageGuid: string;
  readonly isFromMe: boolean;
  readonly isSent: boolean;
  readonly error: number;
  readonly service: string | null;
  readonly isDelivered: boolean;
  readonly chatIdentifier: string | null;
  readonly chatRowid: number | null;
  readonly date: bigint;
  readonly attachmentGuid: string;
  /** attachment.transfer_name: the file's name as sent (imsg keeps the basename when it stages the file). */
  readonly transferName: string | null;
  readonly filename: string | null;
  readonly totalBytes: number | null;
  /** attachment.transfer_state (5 = finished on the macOS release measured). Recorded, not required. */
  readonly transferState: number | null;
}

/** Where a send went: one chat by its ROWID (a chat target), else every chat whose identifier is the handle. */
export interface Where {
  readonly handle: string;
  readonly chatRowid: number | null;
}

/** The attachment's file name as sent: transfer_name, else the last component of filename. */
export function attachmentName(a: Pick<AttachmentRow, "transferName" | "filename">): string | null {
  if (a.transferName) return a.transferName;
  if (a.filename) return a.filename.split("/").at(-1) ?? null;
  return null;
}

const SELECT = `
SELECT m.ROWID AS rowid, m.guid AS guid, m.is_from_me AS is_from_me, m.text AS text, m.attributedBody AS body,
       m.service AS service, m.is_sent AS is_sent, m.is_delivered AS is_delivered, m.error AS error,
       m.thread_originator_guid AS tog, c.chat_identifier AS chat_identifier, c.ROWID AS chat_rowid, c.style AS style, m.date AS date
FROM message m
LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
LEFT JOIN chat c ON c.ROWID = j.chat_id`;

// The connection uses safeIntegers (chat.db dates exceed 2^53), so every INTEGER column arrives as a bigint.
type Raw = {
  rowid: number | bigint;
  guid: string;
  is_from_me: number | bigint;
  text: string | null;
  body: Uint8Array | null;
  service: string | null;
  is_sent: number | bigint;
  is_delivered: number | bigint;
  error: number | bigint | null;
  tog: string | null;
  chat_identifier: string | null;
  chat_rowid: number | bigint | null;
  style: number | bigint | null;
  date: number | bigint;
};

function toRow(r: Raw): MessageRow {
  return {
    rowid: Number(r.rowid),
    guid: r.guid,
    isFromMe: Number(r.is_from_me) === 1,
    text: messageText(r.text, r.body),
    service: r.service,
    isSent: Number(r.is_sent) === 1,
    isDelivered: Number(r.is_delivered) === 1,
    error: Number(r.error ?? 0),
    threadOriginatorGuid: r.tog ? r.tog : null,
    chatIdentifier: r.chat_identifier,
    chatRowid: r.chat_rowid === null ? null : Number(r.chat_rowid),
    chatStyle: r.style === null ? null : Number(r.style),
    date: BigInt(r.date),
  };
}

/** An INTEGER column that may be NULL, as a number or null. */
function intOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

/** A read-only view of one chat.db file. */
export class ChatDb {
  private readonly db: Database;
  constructor(path: string = DEFAULT_CHAT_DB) {
    this.db = new Database(path, { readonly: true, safeIntegers: true });
  }
  close(): void {
    this.db.close();
  }
  byGuid(guid: string): MessageRow | null {
    const r = this.db.query(`${SELECT} WHERE m.guid = ? LIMIT 1`).get(guid) as Raw | null;
    return r ? toRow(r) : null;
  }
  byRowid(rowid: number): MessageRow | null {
    const r = this.db.query(`${SELECT} WHERE m.ROWID = ? LIMIT 1`).get(rowid) as Raw | null;
    return r ? toRow(r) : null;
  }
  /** Outgoing messages in the chat(s) whose identifier is `handle` (case-insensitive), sent at or after `sinceNs`. */
  outgoingSince(handle: string, sinceNs: bigint): MessageRow[] {
    const rows = this.db
      .query(`${SELECT} WHERE m.is_from_me = 1 AND lower(c.chat_identifier) = lower(?) AND m.date >= ? ORDER BY m.date DESC LIMIT 50`)
      .all(handle, sinceNs) as Raw[];
    return rows.map(toRow);
  }
  /** Outgoing messages in one chat (by ROWID), sent at or after `sinceNs`, newest first. */
  outgoingInChat(chatRowid: number, sinceNs: bigint): MessageRow[] {
    const rows = this.db
      .query(`${SELECT} WHERE m.is_from_me = 1 AND c.ROWID = ? AND m.date >= ? ORDER BY m.date DESC LIMIT 50`)
      .all(chatRowid, sinceNs) as Raw[];
    return rows.map(toRow);
  }
  /** Outgoing messages where a send went: the chat target's own chat, else the handle's chat(s). */
  outgoing(where: Where, sinceNs: bigint): MessageRow[] {
    return where.chatRowid === null ? this.outgoingSince(where.handle, sinceNs) : this.outgoingInChat(where.chatRowid, sinceNs);
  }
  /**
   * The chat(s) a chat target names: by ROWID or GUID (at most one), or by identifier (a one-to-one handle can have an
   * iMessage and an SMS chat with the same identifier, so this can return several).
   */
  chats(by: { rowid?: number; guid?: string; identifier?: string }): ChatInfo[] {
    const cols = "ROWID AS rowid, guid, chat_identifier AS identifier, style, display_name";
    type R = { rowid: number | bigint; guid: string; identifier: string; style: number | bigint | null; display_name: string | null };
    let raws: R[];
    if (by.rowid !== undefined) raws = this.db.query(`SELECT ${cols} FROM chat WHERE ROWID = ?`).all(by.rowid) as R[];
    else if (by.guid !== undefined) raws = this.db.query(`SELECT ${cols} FROM chat WHERE guid = ?`).all(by.guid) as R[];
    else if (by.identifier !== undefined) raws = this.db.query(`SELECT ${cols} FROM chat WHERE chat_identifier = ? ORDER BY ROWID`).all(by.identifier) as R[];
    else return [];
    return raws.map((r) => ({
      rowid: Number(r.rowid),
      guid: r.guid,
      identifier: r.identifier,
      style: r.style === null ? null : Number(r.style),
      displayName: r.display_name ? r.display_name : null,
    }));
  }
  /** Outgoing messages that carry an attachment, where a send went, sent at or after `sinceNs`, oldest first. */
  outgoingAttachments(where: Where, sinceNs: bigint): AttachmentRow[] {
    const inChat = where.chatRowid === null ? "lower(c.chat_identifier) = lower(?)" : "c.ROWID = ?";
    const raws = this.db
      .query(
        `SELECT m.ROWID AS rowid, m.guid AS guid, m.is_from_me AS is_from_me, m.is_sent AS is_sent, m.error AS error,
                m.service AS service, m.is_delivered AS is_delivered, c.chat_identifier AS chat_identifier, c.ROWID AS chat_rowid,
                m.date AS date, a.guid AS att_guid, a.transfer_name AS transfer_name, a.filename AS filename,
                a.total_bytes AS total_bytes, a.transfer_state AS transfer_state
         FROM message m
         JOIN message_attachment_join maj ON maj.message_id = m.ROWID
         JOIN attachment a ON a.ROWID = maj.attachment_id
         LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
         LEFT JOIN chat c ON c.ROWID = j.chat_id
         WHERE m.is_from_me = 1 AND ${inChat} AND m.date >= ? ORDER BY m.date ASC, m.ROWID ASC LIMIT 50`,
      )
      .all(where.chatRowid ?? where.handle, sinceNs) as Array<Record<string, unknown>>;
    return raws.map((r) => ({
      messageRowid: Number(r.rowid),
      messageGuid: String(r.guid),
      isFromMe: Number(r.is_from_me) === 1,
      isSent: Number(r.is_sent) === 1,
      error: Number(r.error ?? 0),
      service: (r.service as string | null) ?? null,
      isDelivered: Number(r.is_delivered) === 1,
      chatIdentifier: (r.chat_identifier as string | null) ?? null,
      chatRowid: intOrNull(r.chat_rowid),
      date: BigInt(r.date as bigint),
      attachmentGuid: String(r.att_guid),
      transferName: (r.transfer_name as string | null) ?? null,
      filename: (r.filename as string | null) ?? null,
      totalBytes: intOrNull(r.total_bytes),
      transferState: intOrNull(r.transfer_state),
    }));
  }
}
