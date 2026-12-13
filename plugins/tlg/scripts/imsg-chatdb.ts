// imsg-chatdb.ts — read-only access to Messages' chat.db for imsg-say: find a message by GUID or ROWID, list the outgoing
// messages of a chat since an instant, and decode the text Messages keeps only in `attributedBody` on recent macOS.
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
  /** chat.style: 45 a one-to-one chat, 43 a group. */
  readonly chatStyle: number | null;
  readonly date: bigint;
}

const SELECT = `
SELECT m.ROWID AS rowid, m.guid AS guid, m.is_from_me AS is_from_me, m.text AS text, m.attributedBody AS body,
       m.service AS service, m.is_sent AS is_sent, m.is_delivered AS is_delivered, m.error AS error,
       m.thread_originator_guid AS tog, c.chat_identifier AS chat_identifier, c.style AS style, m.date AS date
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
    chatStyle: r.style === null ? null : Number(r.style),
    date: BigInt(r.date),
  };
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
}
