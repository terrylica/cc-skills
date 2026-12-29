/**
 * The one reader of address headers (From, To, Cc, Bcc), by RFC 5322 section 3.4. An address is taken exactly as it
 * stands: what an atom may hold (section 3.2.3) belongs to it wherever it stands, an apostrophe at the start included, and
 * so does a quoted local part. Quotes come off only as a pair around a whole bare address ('ann@example.com').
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
  const { entries: _entries, ...out } = read(header);
  return out;
}
/** The entries of a header one by one, to write it anew: `Name <address>` as it stands, a bare address without quotes and comments around it. */
export const entriesOf = (header: string): string[] => read(header).entries;

function read(header: string): Mailboxes & { entries: string[] } {
  const out = { addresses: [] as string[], unread: [] as string[], certain: true, entries: [] as string[] };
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
    if (ADDRESS.test(address)) {
      out.addresses.push(address);
      out.entries.push(angles.length > 0 ? written.trim() : address);
    } else if (written.trim()) {
      out.unread.push(written.trim());
      out.entries.push(written.trim());
    }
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
      if (group || !plain.trim()) out.certain = false;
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
      out.entries.push(written.trim());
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
  if (!certain || !out.certain || out.addresses.join("\n") !== addresses.join("\n") || !addresses.every((a) => standsIn(a, written))) {
    throw new AddressError(`REFUSED: an address in ${what} cannot be read with certainty, so no draft was made. Write each as name@example.com or as Name <name@example.com>, with commas between them.`);
  }
  return addresses;
}
