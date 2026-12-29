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
// A checked send is PLAIN TEXT: nothing in it is parsed, on --check and on --expect alike. Markdown and HTML can change what a
// text says without a trace in a preview (`do ~~not~~ pay` reads "do not pay" and arrives with "not" struck out), and every
// style would need its own rule for how to show it. Without parsing, the characters shown are the characters that arrive.
// Only links remain: each one is listed with its address, and a text with an address the list does not cover completely is
// refused (`linksOf`), as is a text with characters nobody can see (`hiddenCharacter`).
//
// Pure functions, no Telegram client. Tests: gate-io.test.ts, and the commands themselves against a scripted Telegram in
// gate-io-send.test.ts.

import { createHash } from "node:crypto";
import { linkSpans } from "./safe-links.ts";

/** The most `--stdin` reads: far over one Telegram message, far under anything that hurts. */
export const MAX_STDIN_BYTES = 65_536;

/** A caller-fixable problem; tg-cli turns it into its usage error (exit 2, nothing sent). */
export class GateIoError extends Error {}

/** Standard input as text: at most `max` bytes, valid UTF-8, unchanged (no trimming). */
/**
 * A checked send that ended before Telegram was asked to post anything: certainly not sent. Its own exit code, so that a
 * caller can tell it from a failure after which nobody knows.
 */
export class NotSentError extends Error {}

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

export interface FixedFile {
  /** The name the other side sees. */
  readonly name: string;
  readonly sha256: string;
  readonly document: boolean;
  readonly voice: boolean;
  readonly videoNote: boolean;
}

export interface Fixed {
  readonly chat: string;
  readonly replyTo?: number;
  /** The composed messages, plain text, footer included; for a file, its caption (or none). */
  readonly bodies: readonly string[];
  /** Will the footer get the message's own ID after the send? */
  readonly msgId: boolean;
  readonly file?: FixedFile;
}

/** One checksum over everything that decides what arrives. The leading tag stands for "plain text, nothing parsed". */
export function fixedSha256(f: Fixed): string {
  const file = f.file ? [f.file.name, f.file.sha256, f.file.document, f.file.voice, f.file.videoNote] : null;
  return createHash("sha256")
    .update(JSON.stringify(["tlg-gate-io/2 plain", f.chat, f.replyTo ?? null, f.bodies, f.msgId, file]))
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
    throw new GateIoError("this is not what --check showed (text, chat, reply, file, how it is sent, or footer differs); nothing was sent");
  }
}

export interface PreviewLink {
  readonly label: string;
  readonly url: string;
}

// Shown as nothing, or changing how the rest is shown: control and format characters (zero-width, direction), private and
// unassigned ones, blank letters, and variation selectors other than the emoji one. Newline, tab and the joiner inside an
// emoji are meant to be there.
const HIDDEN_RE = /[^\P{C}\n\t\u200D]|[\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\uFE00-\uFE0E\u{E0100}-\u{E01EF}]|[\u2028\u2029]/u;
// The emoji selector belongs after a picture, or inside a keycap (1\uFE0F\u20E3); after anything else nobody sees it.
const LONE_SELECTOR_RE = /(?<!\p{Extended_Pictographic}|[0-9#*](?=\uFE0F\u20E3))\uFE0F/u;
const LONE_JOINER_RE = /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/u;

/** The first character a reader cannot see, as U+XXXX, or undefined. */
export function hiddenCharacter(text: string): string | undefined {
  const c = (HIDDEN_RE.exec(text) ?? LONE_SELECTOR_RE.exec(text) ?? LONE_JOINER_RE.exec(text))?.[0].codePointAt(0);
  return c === undefined ? undefined : `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
}

const EMAILS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;
const MENTIONS_RE = /(?<![A-Za-z0-9_@./])@[A-Za-z0-9_]{3,32}(?![A-Za-z0-9_])/g;
const WORD = String.raw`\p{L}\p{N}\p{M}`;
const WORD_BEFORE_RE = new RegExp(`[${WORD}]$`, "u");
// After an address: closing punctuation, then the end, white space, or a character no address continues with.
const ENDS_RE = new RegExp(String.raw`^[.,;:!?'"*_~)\]}>]*(?:$|[^\x21-\x7E${WORD}])`, "u");
const DOTTED_RE = new RegExp(String.raw`[${WORD}_-]+(?:\.[${WORD}_-]+)+`, "gu");
const LETTERS_RE = /^[\p{L}\p{M}]{2,}$/u;
// File endings that are no top-level domain, so Telegram leaves `prices.csv` alone. `.md`, `.zip`, `.mov`, `.py`, `.rs` and
// `.sh` are domains and stay out of this list.
const FILE_ENDINGS = new Set([
  "csv", "tsv", "txt", "json", "jsonl", "pdf", "png", "jpg", "jpeg", "gif", "xlsx", "docx", "pptx", "ts", "js", "toml", "yaml",
  "yml", "log", "html", "xml", "parquet",
]);

function mayBecomeLink(dotted: string): boolean {
  const labels = dotted.split(".");
  const last = labels.at(-1) ?? "";
  if (labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l))) {
    return true;
  }
  return /^xn--/i.test(last) || (LETTERS_RE.test(last) && !FILE_ENDINGS.has(last.toLowerCase()));
}

/**
 * Every link of a plain text, each with its complete address, or a refusal. Telegram's server makes links by itself; what it
 * takes for one is read from Telegram's own library (tdlib td/telegram/MessageEntity.cpp, `match_urls`, `fix_url`): any text
 * with a scheme, `name.tld` for a known domain ending, an IPv4 address, in any script, with a user name before an `@`. This
 * is wider on purpose: whatever could be such an address and is not on the list completely is refused.
 */
export function linksOf(raw: string): PreviewLink[] {
  const found: { at: number; label: string; url: string; scheme: boolean }[] = linkSpans(raw).map((s) => ({
    at: s.offset,
    label: s.visible,
    url: s.url,
    scheme: /^https?:/i.test(s.visible),
  }));
  const free = (at: number, length: number) => !found.some((f) => at < f.at + f.label.length && f.at < at + length);
  const add = (re: RegExp, url: (label: string) => string) => {
    for (const m of raw.matchAll(re)) {
      if (free(m.index, m[0].length)) {
        found.push({ at: m.index, label: m[0], url: url(m[0]), scheme: false });
      }
    }
  };
  add(EMAILS_RE, (l) => `mailto:${l}`);
  add(MENTIONS_RE, (l) => `https://t.me/${l.slice(1)}`);

  const refuse = (at: number): never => {
    const from = raw.slice(0, at).search(/\S+$/);
    const shown = /^\S+/.exec(raw.slice(from === -1 ? at : from))?.[0].slice(0, 80) ?? "";
    throw new GateIoError(
      `"${shown}" is or could become a link whose address cannot be shown completely; nothing was sent. Write the whole address with https:// between spaces, or put a space after the dot`,
    );
  };
  for (const f of found) {
    const before = raw.slice(0, f.at);
    if (!ENDS_RE.test(raw.slice(f.at + f.label.length)) || (!f.scheme && !f.label.startsWith("@") && WORD_BEFORE_RE.test(before))) {
      refuse(f.at);
    }
  }
  for (const m of raw.matchAll(/:\/\//g)) {
    if (free(m.index, 3)) {
      refuse(m.index);
    }
  }
  for (const m of raw.matchAll(DOTTED_RE)) {
    if (free(m.index, m[0].length) && mayBecomeLink(m[0])) {
      refuse(m.index);
    }
  }
  return found.toSorted((a, b) => a.at - b.at).map(({ label, url }) => ({ label, url }));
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

/** The bytes that came must be exactly the announced ones: a shorter file is an incomplete one. */
export function assertComplete(meta: Attachment, received: number): void {
  if (received !== meta.size) {
    throw new GateIoError(`the file did not arrive completely (${received} of ${meta.size} bytes)`);
  }
}

/** For the client's progress callback: stop a download that turns out longer than allowed, whatever was announced. */
export function byteLimit(maxBytes: number): (received: unknown) => void {
  return (received) => {
    if (Number(String(received)) > maxBytes) {
      throw new GateIoError(`the file is over the limit of ${maxBytes} bytes`);
    }
  };
}
