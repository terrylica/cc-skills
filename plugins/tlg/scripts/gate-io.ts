// gate-io.ts — what a program between a remote caller and the owner's account needs from tg-cli: the text on standard
// input (never in the process list), a preview of exactly what would be sent, a send bound to that preview, and one
// attachment on standard output without touching the disk.
//
//   send <chat> --stdin --check [--reply-to ID]             prints the preview as JSON, sends nothing
//   send <chat> --stdin --expect <sha256> [--reply-to ID]   sends only if the preview's sha256 is this one
//   send-file <chat> <file> --stdin --check | --expect …    the same, with the caption on standard input
//   download <chat> <id> --stdout --from-id ID --max-bytes N
//                                                           one JSON line {size, name, mime, photo}, then the bytes
//
// Pure functions, no Telegram client, so everything here is tested offline (gate-io.test.ts).

import { createHash } from "node:crypto";

/** The most `--stdin` reads: far over one Telegram message, far under anything that hurts. */
export const MAX_STDIN_BYTES = 65_536;

/** A caller-fixable problem; tg-cli turns it into its usage error (exit 2, nothing sent). */
export class GateIoError extends Error {}

/** Standard input as text: at most `max` bytes, valid UTF-8, unchanged (no trimming). */
export async function readTextFrom(stream: AsyncIterable<Uint8Array>, max = MAX_STDIN_BYTES): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.byteLength;
    if (size > max) {
      throw new GateIoError(`standard input is over ${max} bytes; nothing was sent`);
    }
    parts.push(part);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
  } catch {
    throw new GateIoError("standard input is not valid UTF-8; nothing was sent");
  }
}

export interface Fixed {
  readonly chat: string;
  readonly replyTo?: number;
  /** The composed messages as they go to the client, footer included; for a file, its caption (or none). */
  readonly bodies: readonly string[];
  readonly fileSha256?: string;
}

/** One checksum over everything that decides what arrives: chat, reply, bodies, file. */
export function fixedSha256(f: Fixed): string {
  return createHash("sha256")
    .update(JSON.stringify(["tlg-gate-io/1", f.chat, f.replyTo ?? null, f.bodies, f.fileSha256 ?? null]))
    .digest("hex");
}

/** Refuse a send whose content is not what `--check` showed. */
export function assertExpected(expect: string | undefined, f: Fixed): void {
  if (expect === undefined) {
    return;
  }
  if (!/^[0-9a-f]{64}$/.test(expect)) {
    throw new GateIoError("--expect needs the sha256 printed by --check");
  }
  if (fixedSha256(f) !== expect) {
    throw new GateIoError("this is not what --check showed (text, chat, reply, file or footer differs); nothing was sent");
  }
}

export interface PreviewLink {
  readonly label: string;
  readonly url: string;
}

/** The links a reader could open, with the address behind each label. `raw` is the text after the client's own parse. */
export function previewLinks(raw: string, entities: readonly any[] | undefined): PreviewLink[] {
  const out: PreviewLink[] = [];
  for (const e of entities ?? []) {
    const label = raw.slice(e.offset, e.offset + e.length);
    if (e.className === "MessageEntityTextUrl") {
      out.push({ label, url: String(e.url) });
    } else if (e.className === "MessageEntityUrl") {
      out.push({ label, url: label });
    }
  }
  return out;
}

export interface Attachment {
  readonly size: number;
  readonly name: string | null;
  readonly mime: string;
  readonly photo: boolean;
}

/**
 * The one attachment of a message that `sender` sent, or a refusal. Decided from Telegram's own record before a byte is
 * fetched: the sender's id (never a name), not one of our own messages, a file or a photo, the announced size.
 */
export function attachmentOf(msg: any, sender: string, maxBytes: number): Attachment {
  if (!msg || msg.className === "MessageEmpty") {
    throw new GateIoError("no such message in this chat");
  }
  if (msg.out === true || msg.senderId === undefined || msg.senderId === null || String(msg.senderId) !== sender) {
    throw new GateIoError("the message was not sent by the expected person");
  }
  const media = msg.media;
  if (media?.className === "MessageMediaPhoto" && media.photo) {
    const sizes: number[] = (media.photo.sizes ?? []).flatMap((s: any) =>
      Array.isArray(s.sizes) ? s.sizes.map(Number) : s.size !== undefined ? [Number(s.size)] : [],
    );
    return checked({ size: Math.max(0, ...sizes), name: null, mime: "image/jpeg", photo: true }, maxBytes);
  }
  if (media?.className === "MessageMediaDocument" && media.document) {
    const d = media.document;
    const name = (d.attributes ?? []).find((a: any) => a.className === "DocumentAttributeFilename")?.fileName;
    return checked(
      { size: Number(d.size), name: name === undefined ? null : String(name), mime: String(d.mimeType ?? ""), photo: false },
      maxBytes,
    );
  }
  throw new GateIoError("the message carries no file or photo");
}

function checked(a: Attachment, maxBytes: number): Attachment {
  if (!Number.isFinite(a.size) || a.size < 0) {
    throw new GateIoError("Telegram gives no usable size for this file");
  }
  if (a.size > maxBytes) {
    throw new GateIoError(`the file is over the limit of ${maxBytes} bytes`);
  }
  return a;
}

/** For the client's progress callback: stop a download that turns out longer than allowed, whatever was announced. */
export function byteLimit(maxBytes: number): (received: unknown) => void {
  return (received) => {
    if (Number(String(received)) > maxBytes) {
      throw new GateIoError(`the file is over the limit of ${maxBytes} bytes`);
    }
  };
}
