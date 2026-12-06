// split-message.ts — split a long Telegram text into sendable chunks, each with its own footer.
//
// Telegram's hard limit is 4096 characters after parsing. A long text is cut at the cleanest separator that fits, and every
// chunk is a message of its own: since 2026-12-06 each one carries its own footer line (and so, once sent, its own message
// ID), so the room for the footer and the ID is kept free in every chunk. Moved out of tg-cli.ts so it can be tested
// without a Telegram client.

import process from "node:process";

// 3900 leaves margin for the "(Part i/n)" header prepended to every chunk of a split message.
export const TELEGRAM_MAX_PLAIN_CHARS = 3900;

// ` · #` and the 10 digits of the largest message ID (an int32).
export const MSG_ID_ROOM = 14;

const SPLIT_SEPARATORS = ["\n\n━━━━━━━━━━━━━━\n\n", "\n━━━━━━━━━━━━━━\n", "\n\n", "\n"] as const;

/** Approximate Telegram's post-parse char count for an HTML message. */
export function plainLen(html: string): number {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&").length;
}

export function effectiveLen(text: string, parseMode: string | undefined): number {
  return parseMode === "html" ? plainLen(text) : text.length;
}

function trySplitAt(message: string, separator: string, parseMode: string | undefined, maxChars: number): string[] | null {
  const sections = message.split(separator);
  const chunks: string[] = [];
  let current: string[] = [];
  const size = (parts: string[]): number => effectiveLen(parts.join(separator), parseMode);
  for (const section of sections) {
    if (effectiveLen(section, parseMode) > maxChars) {
      return null;
    }
    if (current.length === 0) {
      current = [section];
    } else if (size([...current, section]) <= maxChars) {
      current.push(section);
    } else {
      chunks.push(current.join(separator));
      current = [section];
    }
  }
  if (current.length > 0) {
    chunks.push(current.join(separator));
  }
  return chunks;
}

/** Split a long message into chunks of at most `maxChars` (post-parse), preserving formatting. */
export function splitLongMessage(
  message: string,
  parseMode: string | undefined,
  maxChars: number = TELEGRAM_MAX_PLAIN_CHARS,
): string[] {
  if (effectiveLen(message, parseMode) <= maxChars) {
    return [message];
  }
  for (const sep of SPLIT_SEPARATORS) {
    if (!message.includes(sep)) {
      continue;
    }
    const chunks = trySplitAt(message, sep, parseMode, maxChars);
    if (chunks !== null) {
      return chunks;
    }
  }
  process.stderr.write(`Warning: no clean split boundary found; hard-chunking at ${maxChars} chars.\n`);
  const out: string[] = [];
  for (let i = 0; i < message.length; i += maxChars) {
    out.push(message.slice(i, i + maxChars));
  }
  return out;
}

/** Prepend "(Part i/n)" to a chunk of a split message; a single message is returned unchanged. */
export function annotatePart(chunk: string, index: number, total: number, parseMode: string | undefined): string {
  if (total === 1) {
    return chunk;
  }
  return parseMode === "html" ? `<i>(Part ${index}/${total})</i>\n\n${chunk}` : `(Part ${index}/${total})\n\n${chunk}`;
}

/**
 * The messages to send for one text: split with room left for the footer (and its message ID), then each chunk gets its own
 * footer from `footer` and, when split, its "(Part i/n)" header. `footer` is the identity for a `--no-footer` send.
 */
export function footeredChunks(
  text: string,
  parseMode: string | undefined,
  footer: (chunk: string) => string,
  maxChars: number = TELEGRAM_MAX_PLAIN_CHARS,
): string[] {
  const room = effectiveLen(footer(""), parseMode) + MSG_ID_ROOM;
  const chunks = splitLongMessage(text, parseMode, maxChars - room);
  return chunks.map((c, i) => annotatePart(footer(c), i + 1, chunks.length, parseMode));
}
