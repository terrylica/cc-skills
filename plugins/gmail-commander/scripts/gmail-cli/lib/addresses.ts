/**
 * The one reader of address headers (From, To, Cc, Bcc), by RFC 5322 section 3.4. An address is taken exactly as it
 * stands: what an atom may hold (section 3.2.3) belongs to it wherever it stands, an apostrophe at the start included, and
 * so does a quoted local part. Quotes come off only as a pair around a whole bare address ('ann@example.com'). An entry
 * holds one address: any other at sign in it, outside of quotes, comments and encoded names, can be a forgotten comma.
 *
 * Whatever is not clearly an address is never guessed at: it is named in `unread`, and `certain` is false. A draft is then
 * refused, because a wrong recipient cannot be taken back.
 *
 * Imports nothing, for the scripts that run with bare `bun`.
 */

/** Letters and digits of any script (RFC 6532), and every sign of an atom. */
const ATEXT = "\\p{L}\\p{M}\\p{N}!#$%&'*+\\-/=?^_`{|}~";
const LETTERS = "\\p{L}\\p{M}\\p{N}";
const LABEL = `[${LETTERS}](?:[${LETTERS}-]*[${LETTERS}])?`;
/** Dots may stand anywhere in the local part: some old mailboxes have such addresses, and nothing about them is unclear. */
const ADDRESS = new RegExp(`^(?:[${ATEXT}.]+|"(?:[^"\\\\\\p{Cc}]|\\\\[^\\p{Cc}])*")@(?:${LABEL}(?:\\.${LABEL})*|\\[[^\\[\\]\\\\\\s]+\\])$`, "u");

export interface Mailboxes {
  /** Each address as it is written, in order. */
  addresses: string[];
  /** The entries that are not clearly one address. */
  unread: string[];
  /** Nothing is unread, and every quote, comment, bracket and group is closed. */
  certain: boolean;
}

export function mailboxes(header: string): Mailboxes {
  const { addresses, unread, certain } = read(header);
  return { addresses, unread, certain };
}

export interface Entry {
  /** To write it anew: `Name <address>` as it stands, a bare address without the quotes and comments around it. */
  text: string;
  /** What stands before the angle brackets. */
  name: string;
  /** Not set for an entry that is unread. */
  address?: string;
}
/** The entries of a header one by one. */
export const entriesOf = (header: string): Entry[] => read(header).entries;

/** The header without its comments, and without the white space that may stand around the signs of an address: `boss(x) @ example.com` as `boss@example.com`. For a search, not for a draft. */
export const withoutComments = (header: string): string => read(header).open.replace(/\s*([@.])\s*/g, "$1");

/** Every at sign, also those that only look like one. */
const AT = /[@\uff20\ufe6b]/;
/** The words of a text outside of quotes and encoded names. */
const words = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"|=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=/gsu, " ").split(/\s+/);

function read(header: string): Mailboxes & { entries: Entry[]; open: string } {
  const out = { addresses: [] as string[], unread: [] as string[], certain: true, entries: [] as Entry[], open: "" };
  const leave = (text: string) => {
    out.unread.push(text);
    out.entries.push({ text, name: "" });
  };
  /** The entry as written, the same without its comments, and what stands in its angle brackets. */
  let written = "";
  let plain = "";
  let name = "";
  let angles: string[] = [];
  let quote = false;
  let angle = false;
  let comment = 0;
  let group = false;
  const start = () => {
    [written, plain, name, angles] = ["", "", "", []];
  };
  const end = () => {
    const bare = plain.trim();
    const pair = /^(['"])(.*)\1$/su.exec(bare)?.[2];
    const address = angles.length === 0 ? (pair !== undefined && ADDRESS.test(pair) && !ADDRESS.test(bare) ? pair : bare) : angles.length === 1 && plain.endsWith("<") ? angles[0]!.trim() : "";
    // An entry of comments alone is an empty one.
    if (ADDRESS.test(address)) {
      out.addresses.push(address);
      out.entries.push({ text: angles.length > 0 ? written.trim() : address, name, address });
      const same = (word: string) => word.replace(/^(['"])(.*)\1$/u, "$2").toLowerCase() === address.toLowerCase();
      if (angles.length > 0 && words(plain.slice(0, -1)).some((word) => AT.test(word) && !same(word))) out.unread.push(written.trim());
    } else if (plain.trim()) leave(written.trim());
    start();
  };
  for (let i = 0; i < header.length; i++) {
    const c = header[i]!;
    const escaped = c === "\\" && (quote || comment > 0) && i + 1 < header.length;
    const piece = escaped ? c + header[++i]! : c;
    written += piece;
    if (comment > 0) {
      if (piece === "(") comment++;
      else if (piece === ")") comment--;
      continue;
    }
    if (!quote && piece === "(") {
      comment++;
      continue;
    }
    out.open += piece;
    if (piece === '"') quote = !quote;
    else if (!quote && !angle && piece === "<") {
      // The bracket stays as the last sign of `plain`, so that anything after the address is seen.
      angle = true;
      if (angles.length === 0) name = written.slice(0, -1).trim();
      angles.push("");
      plain += piece;
      continue;
    } else if (!quote && angle && piece === ">") {
      angle = false;
      continue;
    } else if (!quote && !angle && (piece === "," || piece === ";")) {
      written = written.slice(0, -1);
      end();
      if (piece === ";") {
        // Only the end of a group; between addresses it is no separator of RFC 5322.
        if (!group) out.certain = false;
        group = false;
      }
      continue;
    } else if (!quote && !angle && piece === ":") {
      if (group || !plain.trim() || words(plain).some((word) => AT.test(word))) out.certain = false;
      group = true;
      start();
      continue;
    }
    if (angle) angles[angles.length - 1] += piece;
    else if (!(angles.length > 0 && /^\s$/.test(piece))) plain += piece;
  }
  if (quote || angle || comment > 0 || group) {
    out.certain = false;
    // An entry that is cut off is not clearly anything.
    if ((quote || angle || comment > 0) && written.trim()) {
      leave(written.trim());
      start();
    }
  }
  end();
  if (out.unread.length > 0) out.certain = false;
  return out;
}

/** Whether these letters stand in a header as a whole address. Looks at the letters only, not at how the header is read. */
export function standsIn(address: string, header: string): boolean {
  const [text, wanted] = [header.toLowerCase(), address.toLowerCase()];
  const ends = text.split(wanted);
  // Between two pieces stands the address once.
  return ends.slice(1).some((next, i) => {
    const [before, after] = [ends[i]!.at(-1) ?? " ", next[0] ?? " "];
    return (/[\s<,:;)]/.test(before) && /[\s>,;(]/.test(after)) || (before === after && /['"]/.test(before));
  });
}

/** An address of a draft that nobody can be sure about. The draft is not made. */
export class AddressError extends Error {}

/**
 * The addresses that a person asked for in one header of a draft. Throws unless each can be read with certainty and
 * `written`, the header as it goes out, names exactly the same.
 */
export function addressesAsked(what: string, asked: string, written = asked): string[] {
  const { addresses, certain } = mailboxes(asked);
  const out = mailboxes(written);
  if (certain && asked.trim() && addresses.length === 0) throw new AddressError(`REFUSED: ${what} names no ${what === "--from" ? "sender" : "recipient"}, so no draft was made.`);
  // Gmail's interface takes a message by RFC 2822, which has no place for such an address, and Google's MCP server asks for
  // "a valid plain email address" without a word on other letters (both read 2026-12-29).
  if (certain && addresses.some((a) => /[^\x20-\x7e]/.test(a))) {
    throw new AddressError(`REFUSED: an address in ${what} holds letters outside ASCII, and Google documents no way to pass one on, so no draft was made. A domain can be written in its ASCII form (xn--...). Otherwise the owner writes this mail in Gmail.`);
  }
  if (!certain || !out.certain || out.addresses.join("\n") !== addresses.join("\n") || !addresses.every((a) => standsIn(a, written))) {
    throw new AddressError(`REFUSED: an address in ${what} cannot be read with certainty, so no draft was made. Write each as name@example.com or as Name <name@example.com>, with a comma between two of them.`);
  }
  return addresses;
}
