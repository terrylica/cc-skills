/**
 * Address headers (From, To, Cc, Bcc), by RFC 5322 section 3.4. An address is taken exactly as it stands: what an atom may
 * hold (section 3.2.3) belongs to it wherever it stands, an apostrophe at the start included, and so does a quoted local
 * part. Quotes come off only as a pair around a whole bare address ('ann@example.com').
 *
 * Two readers, because they have opposite duties:
 * - `mailboxes` reads mail that arrived, for the private-address check and the drop rules. It takes everything a header may
 *   hold, groups included, and names what it cannot read in `unread`.
 * - `entriesOf` reads the recipients that a person or agent gives for a draft. It knows only `address` and `Name <address>`
 *   with commas between them, and refuses everything else, because a wrong or lost recipient cannot be taken back.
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

/** The header without its comments, and without the white space that may stand around the signs of an address: `boss(x) @ example.com` as `boss@example.com`. For a search, not for a draft. */
export const withoutComments = (header: string): string => read(header).open.replace(/\s*([@.])\s*/g, "$1");

/** Every at sign, also those that only look like one. */
const AT = /[@\uff20\ufe6b]/;
/** The words of a text outside of quotes and encoded names. */
const words = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"|=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=/gsu, " ").split(/\s+/);

function read(header: string): Mailboxes & { open: string } {
  const out = { addresses: [] as string[], unread: [] as string[], certain: true, open: "" };
  /** The entry as written, the same without its comments, and what stands in its angle brackets. */
  let written = "";
  let plain = "";
  let angles: string[] = [];
  let quote = false;
  let angle = false;
  let comment = 0;
  let group = false;
  const start = () => {
    [written, plain, angles] = ["", "", []];
  };
  const end = () => {
    const bare = plain.trim();
    const pair = /^(['"])(.*)\1$/su.exec(bare)?.[2];
    const address = angles.length === 0 ? (pair !== undefined && ADDRESS.test(pair) && !ADDRESS.test(bare) ? pair : bare) : angles.length === 1 && plain.endsWith("<") ? angles[0]!.trim() : "";
    // An entry of comments alone is an empty one.
    if (ADDRESS.test(address)) {
      out.addresses.push(address);
      const same = (word: string) => word.replace(/^(['"])(.*)\1$/u, "$2").toLowerCase() === address.toLowerCase();
      if (angles.length > 0 && words(plain.slice(0, -1)).some((word) => AT.test(word) && !same(word))) out.unread.push(written.trim());
    } else if (plain.trim()) out.unread.push(written.trim());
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
      out.unread.push(written.trim());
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

/** Recipients of a draft that nobody can be sure about. The draft is not made. */
export class AddressError extends Error {}

/** One recipient as a person gave it. */
export interface Entry {
  address: string;
  /** What stands before the angle brackets, as written. Undefined for an address without brackets. */
  name?: string;
}

const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
/** Encoded names (RFC 2047), whole words only and without a sign that ends a name. */
const CODED = '(?<![^\\s,)])(?:=\\?[\\w*-]+\\?[BbQq]\\?[^?\\s,;<>()"]*\\?=)+(?=[\\s<(,]|$)';
/** What counts as one piece: an encoded name, a quoted text, a comment, angle brackets with their address, or else a single sign. */
const PIECES = new RegExp(`${CODED}|${QUOTED}|\\((?:[^()\\\\]|\\\\.)*\\)|<(?:${QUOTED}|[^<>"])*>|[^]`, "gsu");
/** Signs that a name holds only inside of quotes, comments and encoded names. */
const NOT_IN_A_NAME = /^[<>"();@\uff20\ufe6b]$/;

/**
 * The recipients in a list that a person or agent gives. An entry is `address` or `Name <address>`, a comma stands between
 * two, and a comment may stand around them; anything else throws. Nothing is guessed and nothing is left out in silence.
 */
export function entriesOf(given: string, what = "the list of addresses"): Entry[] {
  const refuse = (why: string, instead: string): never => {
    throw new AddressError(`REFUSED: ${what} ${why}, so no draft was made. ${instead}`);
  };
  // A line that goes on after white space is one line. Any other line break could begin a header of its own.
  const line = given.replace(/\r?\n[ \t]+/g, " ");
  if (/[^\P{Cc}\t]/u.test(line)) refuse("holds a line break or another control character", "Write the addresses on one line, with a comma between two of them.");
  const pieces: string[] = line.match(PIECES) ?? [];
  if (pieces.includes(":")) refuse('holds a group ("Team: ...;") or another colon outside of quotes', "List the addresses one by one, with a comma between two of them.");
  const entries: string[][] = [[]];
  for (const piece of pieces) {
    if (piece === ",") entries.push([]);
    else entries.at(-1)!.push(piece);
  }
  const textOf = (some: string[]) => some.map((p) => (p.length > 1 && p.startsWith("(") ? " " : p)).join("").trim();
  if (entries.every((entry) => !textOf(entry))) return [];
  return entries.map((entry): Entry => {
    // An empty place, also at the end of the list, stays unread: somebody can be missing there.
    const text = textOf(entry);
    const at = entry.findIndex((p) => p.length > 1 && p.startsWith("<"));
    if (at < 0) {
      const address = ADDRESS.test(text) ? text : withoutPair(text);
      if (ADDRESS.test(address)) return { address };
    } else {
      const address = entry[at]!.slice(1, -1).trim();
      const name = entry.slice(0, at).join("").trim();
      // An address as the name can be a forgotten comma, unless it is the same address.
      const clear = !entry.slice(0, at).some((p) => NOT_IN_A_NAME.test(p)) || withoutPair(name).toLowerCase() === address.toLowerCase();
      if (ADDRESS.test(address) && clear && !textOf(entry.slice(at + 1))) return { address, name };
    }
    return refuse("has an address that cannot be read with certainty", "Write each as name@example.com or as Name <name@example.com>, with a comma between two of them and none at the end.");
  });
}
const withoutPair = (text: string) => text.replace(/^(['"])(.*)\1$/su, "$2");

/**
 * The addresses that a person asked for in one header of a draft. Throws unless each can be read with certainty, there is
 * one, and the header as `write` writes it names exactly the same.
 */
export function addressesAsked(what: string, asked: string, write = (value: string) => value): string[] {
  const addresses = entriesOf(asked, what).map((e) => e.address);
  if (addresses.length === 0) throw new AddressError(`REFUSED: ${what} names no ${what === "--from" ? "sender" : "recipient"}, so no draft was made.`);
  // Gmail's interface takes a message by RFC 2822, which has no place for such an address, and Google's MCP server asks for
  // "a valid plain email address" without a word on other letters (both read 2026-12-29).
  if (addresses.some((a) => /[^\x20-\x7e]/.test(a))) {
    throw new AddressError(`REFUSED: ${what} has an address with letters outside ASCII, and Google documents no way to pass one on, so no draft was made. A domain can be written in its ASCII form (xn--...). Otherwise the owner writes this mail in Gmail.`);
  }
  const written = write(asked);
  if (entriesOf(written, what).map((e) => e.address).join("\n") !== addresses.join("\n") || !addresses.every((a) => standsIn(a, written))) {
    throw new AddressError(`REFUSED: ${what} has an address that cannot be read with certainty once it is written into the draft, so no draft was made.`);
  }
  return addresses;
}
