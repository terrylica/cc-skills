/**
 * Private addresses: a conversation that involves a listed address is never shown to an agent.
 *
 * The owner keeps a private, local list of addresses whose mail only the owner reads. Every read
 * path in this plugin (the gmail CLI, gmail-draft.ts --reply-to, the lingering-drafts check and
 * audit, attribution-parse.ts --id, and the bot through the CLI) asks this module before it shows a
 * message. One function decides (`threadVerdict`), always about the WHOLE thread, in this order:
 *   1. headers      every message's headers, fetched without a body or snippet
 *   2. reply links  the threads this one answers
 *   3. snippets
 *   4. text         every message's text parts, searched for a listed address (a sentence, a quoted
 *                   line, a forwarded copy, a signature) and for the reply line; and for the address
 *                   every other header that comes with them, such as List-Unsubscribe
 * The first private result ends it, so no text of a thread is fetched that its headers already hide.
 * One message that names a listed address anywhere hides the whole thread (owner, 2026-12-28).
 *
 * THIS IS A RULE IN THE TOOL, NOT A LOCK. The OAuth token can read every message; this module only
 * makes the plugin's own tools refuse. Anything that calls the Gmail API another way is not stopped
 * by it.
 *
 * THE FILE
 *   ~/.claude/tools/gmail-private-addresses.txt. GMAIL_PRIVATE_ADDRESSES_FILE names a second list
 *   that counts beside it; no variable switches the first one off. One address per line, bare (`owner@example.com`, not `Name <owner@example.com>`).
 *   Blank lines and lines starting with `#` are ignored; case does not matter.
 *     - absent              → no screening; every tool behaves as before
 *     - present, readable   → screening on (a file with no addresses screens nothing)
 *     - present, unreadable or a line that is not one address → every read refuses (exit 6)
 *   A line `no-ai-domain example.com` (case-insensitive, one domain per line) names a company domain
 *   for the NO AI rule below. Versions before this rule reject that line and so refuse every read
 *   (exit 6): an old install fails closed instead of showing such mail. A domain line alone turns
 *   screening on.
 *
 * VISIBLE ADDRESSES
 *   A line `visible-address owner@example.com` closes a conversation wherever the address can be read, like a line
 *   without a cut-off, and matches the same forms. The difference is on Google's MCP route, which hides most headers
 *   of a message with a file, an inline image or an invitation: this line alone does not leave such a conversation
 *   unchecked. THE GAP: mail that reached the mailbox only through a hidden header (Delivered-To and the like, Bcc,
 *   Reply-To), with a file, is shown there, unless its sender also stands in a conversation that such a line closes. Use a plain line where that must not happen. Versions before this rule
 *   reject the line (exit 6).
 *
 * A READER (an entry of its own in gmail-routes.json, route.ts)
 *   For a reader the visible-address lines of its own addresses do not close (`forReader`). Instead a conversation has to
 *   be ITS MAIL: one of them can be read somewhere in it, by the same search that closes it for the others (headers, reply
 *   links, snippets, text). Anything else is private by the rule "reader". All other rules come first and count as ever,
 *   another line for the same address included. A connection that hides headers can hide the address: such a conversation
 *   is unchecked, never its mail. What a reader is told says nothing about other mail: no counts, and one sentence for
 *   every refusal.
 *
 * THE REQUIRED LINES
 *   A machine that must have a list can say so: a second file beside it, with the list's full name
 *   plus `.required` (`gmail-private-addresses.txt.required`), names the lines the list has to hold,
 *   one per line, `#` comments and blank lines ignored. While that file exists, a list that is missing,
 *   empty or lacks one of those lines refuses every read (exit 6), so a lost or damaged list cannot
 *   quietly turn screening off. Lines are compared whole; only case and the amount of white space do
 *   not matter. A required file that cannot be read or names no line refuses too. Without the file
 *   nothing changes. It guards only the list it stands beside, and versions before this rule ignore it.
 *
 * MATCHING
 *   Case-insensitive. A listed address without `+` also matches its plus-addressed forms
 *   (`owner@example.com` matches `owner+news@example.com`); a listed address with `+` matches only
 *   itself. At gmail.com and googlemail.com, dots in the local part are ignored (Gmail ignores them).
 *   Addresses are found anywhere in a header value, display names included, after RFC 2047
 *   encoded-words are decoded, so `"owner@example.com via List" <list@example.org>` matches. Marks
 *   around an address (`*…*`, `'…'`), `&#64;`, `%40`, a link parameter and a tag inside it do not hide
 *   it (`readable`, `readings`); a letter, digit or `_` before it makes it another address.
 *
 * THE NO AI RULE
 *   A message is private when one of its address headers names an address at a listed no-ai domain
 *   (or a subdomain of it) AND its subject says NO AI (`subjectIsPrivate`). The subject is decoded
 *   (RFC 2047), NFKC-normalised and stripped of format characters; "NO" and "AI" may be joined by
 *   nothing, spaces, any dash, a minus sign or an underscore; Greek and Cyrillic look-alike letters
 *   count; Han, kana, digits or punctuation may touch it, a Latin, Greek or Cyrillic letter may not
 *   (so "noair" and "piano aid" are ordinary). A subject that cannot be read counts as NO AI.
 *
 * CUT-OFF TIMES
 *   An address line may end with ` before <ISO-8601 UTC time>` (`owner@example.com before
 *   2026-12-28T00:00:00Z`). That address then makes a message private only when Gmail received the
 *   message (internalDate) before that time; a message whose internalDate cannot be read counts as
 *   earlier (fail closed). Use it when mail to an address stops being owner-only from a known moment
 *   but what arrived before stays private. A cut-off address is judged by headers only:
 *   the snippet and text checks ignore it, since a mention says nothing about the original's date, and
 *   when every listed address has a cut-off, no text is fetched for them. A bad time refuses every read
 *   (exit 6), and versions before this rule refuse the line form too: update the plugin before adding
 *   such a line.
 *
 * THE REPLY LINE
 *   In a thread that involves a no-ai domain, a message is also private when any of its text parts
 *   (text/plain or text/html) quotes one of REPLY_LINES, the line the owner puts at the top of a
 *   reply in a NO AI conversation, even under a new subject. The parts are fetched (format=full) and
 *   decoded in memory only, after the header, reply-link and snippet checks passed, and never printed.
 *   The match ignores all whitespace, quote markers at line starts, HTML tags and case, so a mail
 *   client that breaks the line or puts "> " in front cannot defeat it. When the address
 *   check needs the text too, it is fetched once for both. A fetch that fails leaves the thread unchecked.
 *
 * FAIL CLOSED AND REPLY LINKS
 *   With screening on, a message whose headers come back empty or malformed is private. Gmail
 *   starts a new thread when a reply changes its subject, so a thread that passes is also checked
 *   through its In-Reply-To and References headers: each named Message-ID is looked up
 *   (`rfc822msgid:`), and a linked thread that is private by its headers makes this one private. One
 *   level deep (References carries the whole chain); more than MAX_REPLY_LINKS ids make the thread
 *   private.
 *
 * A THREAD THAT COULD NOT BE CHECKED
 *   A request that fails for a passing reason (408, 429, 5xx, a 403 that names a rate limit, a broken
 *   connection) is sent again, at most MAX_ATTEMPTS times and only within RETRY_WINDOW_MS of the run's
 *   first failure, never earlier than Retry-After asks. When it still fails, the thread is `unchecked`:
 *   never shown, but not called private. A direct read refuses with exit 7; a list or search leaves the
 *   thread out and counts it on its own line. The rule lives here, for both clients.
 *
 * AN EMPTY ANSWER
 *   Gmail answers a reply-link lookup with 204 and no body when this mailbox does not hold the message.
 *   That is an answer: no such message, nothing private. The Google client read it so, the REST scripts
 *   failed on the empty body, and a failed lookup counted as private: `gmail-draft.ts --reply-to` refused
 *   ordinary threads that `read` showed (2026-12-28). Any other empty answer means that something is
 *   missing: a blank 200, no text for a part that has a size, or other messages than the first answer
 *   named (every step is matched by message id). Then the thread is unchecked.
 *
 * CLOSED LABELS (closed-labels.ts, one setting for each account in gmail-routes.json)
 *   A ThreadSource with `closed` reads the labels in every answer about a thread, and throws ClosedLabelError when a
 *   message of it carries a closed one: the thread is private by the rule "labels", also for a thread that links to
 *   it. This counts beside all rules above, also without a list. Labels that cannot be read, or a name that the
 *   mailbox does not have, end the run (ClosedLabelsError, exit 7).
 *
 * This file imports only Node built-ins and files beside it, so `gmail-draft.ts` and `lingering-drafts.ts` can import it
 * and still run with bare `bun`.
 */

import { readFileSync } from "node:fs";
import { mailboxes, withoutComments } from "./addresses.ts";
import type { ClosedLabels, Labelled } from "./closed-labels.ts";
import type { DropRules } from "./drop-rules.ts";
import { entity } from "./html-entities.ts";
import { nothingAt, standardFile } from "./standard-folder.ts";

/** Exit code of a direct read (or reply) refused because the message is private. */
export const PRIVATE_EXIT = 5;
/** Exit code when the private-address file exists but cannot be read or parsed. */
export const PRIVATE_LIST_EXIT = 6;
/** Exit code of a direct read (or reply) refused because its thread could not be checked. */
export const UNCHECKED_EXIT = 7;

export const PRIVATE_ADDRESSES_ENV = "GMAIL_PRIVATE_ADDRESSES_FILE";
/** Added to the list's full path: the file that names the lines the list must hold. */
export const REQUIRED_SUFFIX = ".required";

/** The headers a message is screened on. Fetched with format=metadata, never with a body. */
export const SCREEN_HEADERS = [
  "From",
  "To",
  "Cc",
  "Bcc",
  "Reply-To",
  "Sender",
  "Return-Path",
  "Delivered-To",
  "X-Original-To",
  "X-Gm-Original-To",
  "X-Forwarded-To",
  "X-Forwarded-For",
  "X-Original-From",
  "X-Original-Sender",
  "Resent-From",
  "Resent-To",
  "Resent-Cc",
  "Resent-Sender",
  // A forward's subject can carry the address ("Fwd: from owner@example.com"); showing it would leak it.
  "Subject",
  // Reply links, followed to the thread they answer. What stands beside their message ids is scanned for addresses.
  "In-Reply-To",
  "References",
];

/** Reply-link headers: fetched with the screened headers, used to find the thread a reply answers. */
export const LINK_HEADERS = ["In-Reply-To", "References"];

/** At most this many replied-to Message-IDs are followed per thread; more makes the thread private. */
export const MAX_REPLY_LINKS = 50;

export class PrivateListError extends Error {
  readonly exitCode = PRIVATE_LIST_EXIT;
  constructor(message: string) {
    super(message);
    this.name = "PrivateListError";
  }
}

/** The check that decided about a thread, in the order they run; "drop" decides about one message only (drop-rules.ts). */
export type ThreadRule = "drop" | "labels" | "headers" | "links" | "snippets" | "text" | "reply line" | "sender" | "reader";

export class PrivateMessageError extends Error {
  readonly exitCode = PRIVATE_EXIT;
  constructor(
    readonly messageId: string,
    /** The kind of rule that decided, for tests and callers; never printed. */
    readonly rule: ThreadRule,
  ) {
    super(rule === "reader" ? `Refused: message ${messageId} is not one that this reader may read. It reads only conversations with its own addresses.` : rule === "drop" ? `Refused: message ${messageId} is from or to an address on this account's drop list. The rest of its conversation can be read.` : `Refused: message ${messageId} is in a ${rule === "labels" ? "conversation that only the owner reads" : "thread with a private address; only the owner reads it"}.`);
    this.name = "PrivateMessageError";
  }
}

/** A fault of the whole run (a day's limit is used up), not a verdict about a thread: it ends the program with its own words. */
export class RunStoppedError extends Error {}

/**
 * Google's MCP server wants a person's approval for this call, or the administrator forbids it. It says nothing about
 * whether there is mail, so it must never look like an empty result. Asking again changes nothing.
 */
export class ApprovalNeededError extends Error {
  readonly exitCode = UNCHECKED_EXIT;
  constructor(byAdmin = false) {
    super(
      byAdmin
        ? "Not shown: an administrator does not let agents read this through Google's connection. This does not say whether there is mail."
        : "Not shown: Google wants a person's approval before an agent reads this, and this command does not ask for it. This does not say whether there is mail. The owner can look in Gmail, or answer Google's question with `gmail approve` in a terminal of their own.",
    );
    this.name = "ApprovalNeededError";
  }
}

/** One conversation carries a closed label. */
export class ClosedLabelError extends Error {}
/** Mail whose reply links are hidden comes from somebody who also stands in a conversation that a visible-address line closes. */
export class ClosedSenderError extends Error {}
/** A snippet of a conversation, in whatever answer it came, names a listed address. */
export class PrivateSnippetError extends Error {}

/** The closed labels of the account cannot be judged, so nothing of it is shown. Names the entry of the setting by its number only. */
export class ClosedLabelsError extends RunStoppedError {
  readonly exitCode = UNCHECKED_EXIT;
  constructor(entry?: number) {
    super(
      `Nothing of this account is shown: its closed labels could not be checked, because ${entry ? `the mailbox has no label with the name in entry ${entry} of closed_labels in gmail-routes.json` : "Gmail did not give the labels in a form that can be read"}. ` +
        (entry ? "The owner must correct the entry, or the label in Gmail." : "Try again in a minute; if it stays, tell the owner."),
    );
    this.name = "ClosedLabelsError";
  }
}

const PARENT_NOT_FOUND = "the mail that it answers was not found. That proves nothing for an answer younger than an hour, for a draft, and on an account that is not marked as a personal one. Trying again at once does not help.";
/** The thread could not be checked, so it is not shown. Says only the HTTP status, never what was asked. */
export class UncheckedThreadError extends Error {
  readonly exitCode = UNCHECKED_EXIT;
  constructor(readonly messageId: string, cause: unknown) {
    const { status } = failureOf(cause);
    super(cause instanceof ApprovalNeededError ? `Message ${messageId} could not be checked. ${cause.message}` :
      cause instanceof HiddenHeadersError ? `Not shown: message ${messageId} could not be checked for private addresses, because its conversation holds a file, an inline image or an invitation, and Google hides headers of mail with files. This does not say that it is private. Trying again does not help; the owner can read it in Gmail.` :
      cause instanceof ParentNotFoundError ? `Not shown: message ${messageId} could not be checked for private addresses, because ${PARENT_NOT_FOUND} This does not say that it is private. The owner can read it in Gmail.` :
      `Not shown: message ${messageId} could not be checked for private addresses (${status ? `Gmail answered HTTP ${status}` : "a request to Gmail failed"}). ` +
        `This does not say that it is private. Try again in a minute.`,
    );
    this.name = "UncheckedThreadError";
  }
}

/** The message came without its headers, so the drop list of the account could not be applied to it. */
export class DropUncheckedError extends UncheckedThreadError {
  constructor(messageId: string) {
    super(messageId, undefined);
    this.message = `Not shown: message ${messageId} could not be checked for this account's drop list, because its headers are missing or cannot be read. The owner can look at it in Gmail.`;
  }
}

interface Listed {
  /** Normalized full address. */
  norm: string;
  /** As it stands in the file, in small letters, when that is not the same: a search looks for what is written. */
  written?: string;
  /** Whether the listed local part carries a +tag (then only an exact match counts). */
  tagged: boolean;
  /** Epoch ms: when set, the address is private only for mail Gmail received before this time. */
  before?: number;
  /** From a `visible-address` line: headers that a connection hides are no reason to leave a thread unchecked. */
  visible?: true;
  /** From the list that a variable names. */
  added?: true;
}

export interface PrivateAddresses {
  path: string;
  entries: Listed[];
  /** Company domains for the NO AI rule, lowercased, without a leading dot. */
  noAiDomains?: string[];
  /** The names of the account's closed labels; from gmail-routes.json, not from this file. */
  closedLabels?: readonly string[];
  /** The addresses that the owner of the account writes from; from gmail-routes.json. */
  own?: readonly string[];
  /** Only for a reader: its addresses. A conversation in which none of them can be read is not shown. */
  reads?: PrivateAddresses;
}

/** A reader's setting does not fit the private-address list, so nothing is asked. Names no address. */
export class ReaderError extends RunStoppedError {}
/** The list as it counts for a reader of these addresses; for an ordinary account (`reads` undefined) as it is. */
export function forReader(list: PrivateAddresses | null, reads: readonly string[] | undefined): PrivateAddresses | null {
  if (!reads || list?.reads) return list;
  const mine = listOf(reads);
  const isLine = (e: Listed) => e.visible && !e.added && mine.entries.some((m) => m.norm === e.norm);
  const lines = (list?.entries ?? []).filter(isLine);
  const without = mine.entries.findIndex((m) => !lines.some((e) => e.norm === m.norm));
  if (!list || without >= 0) {
    throw new ReaderError(`This reader is not used: entry ${Math.max(without, 0) + 1} of reads_visible in gmail-routes.json has no visible-address line in the standard private-address list. The owner must correct one of the two.`);
  }
  return { ...list, entries: list.entries.filter((e) => !isLine(e)), reads: mine };
}

/** The list with the closed labels of an account added; without any, the list as it is. */
export const withClosedLabels = (list: PrivateAddresses | null | undefined, closedLabels: readonly string[] = []): PrivateAddresses | null =>
  closedLabels.length === 0 ? (list ?? null) : { ...(list ?? { path: "", entries: [] }), closedLabels };
/** The rules in force for what a source reads: a source with closed labels brings them itself, so no caller can forget them. */
export const rulesFor = (src: ThreadSource, list: PrivateAddresses | null | undefined) => forReader(withClosedLabels(list, src.closed?.names), src.reads);

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
export const BARE_ADDRESS = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
const NO_AI_DOMAIN_LINE = /^no-ai-domain(?:\s+(.*))?$/i;
const VISIBLE_LINE = /^visible-address(?:\s+(.*))?$/i;
const BEFORE_LINE = /^(\S+)\s+before\s+(\S+)$/i;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const LOCAL_BEFORE = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_AFTER = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;

/** A quoted local part, `"boss"` in `"boss"@example.com`: without its quotes when it needs none. */
const QUOTED_BEFORE = /"(?:[^"\\]|\\.)*"$/;
const unquoted = (local: string | undefined): string | undefined => {
  const inside = local?.slice(1, -1).replace(/\\(.)/g, "$1");
  return inside && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(inside) ? inside : local;
};

/** Every address written in a text. Looks around each at sign, so a long line without one costs nothing. */
function addressesIn(text: string): string[] {
  return [...text.matchAll(/@/g)].flatMap(({ index }) => {
    const before = text.slice(Math.max(0, index - 320), index);
    const local = LOCAL_BEFORE.exec(before)?.[0] ?? unquoted(QUOTED_BEFORE.exec(before)?.[0]);
    const domain = DOMAIN_AFTER.exec(text.slice(index + 1, index + 256))?.[0];
    return local && domain ? [`${local}@${domain}`] : [];
  });
}

function normalize(address: string): string {
  const a = address.trim().toLowerCase().replace(/[.-]+$/, "");
  const at = a.lastIndexOf("@");
  if (at < 1) return a;
  let local = a.startsWith('"') ? unquoted(a.slice(0, at))! : a.slice(0, at);
  let domain = a.slice(at + 1);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

const listed = (address: string): Listed => {
  const norm = normalize(address);
  const written = address.trim().toLowerCase();
  return { norm, ...(written === norm ? {} : { written }), tagged: norm.slice(0, norm.lastIndexOf("@")).includes("+") };
};
/** A list of these addresses and nothing else: no line of it is a comment or a rule. */
export const listOf = (addresses: readonly string[]): PrivateAddresses => ({ path: "", entries: addresses.map(listed) });

/** What one line of the file says: nothing, a domain, an address, or in words what it is not. */
function readLine(raw: string): { domain?: string; entry?: Listed; not?: string } {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return {};
  const domainLine = NO_AI_DOMAIN_LINE.exec(line);
  if (domainLine) {
    const domain = (domainLine[1] ?? "").trim().toLowerCase().replace(/\.$/, "");
    return DOMAIN.test(domain) ? { domain } : { not: "is not one domain after no-ai-domain" };
  }
  const visible = VISIBLE_LINE.exec(line);
  const cut = visible ? null : BEFORE_LINE.exec(line);
  const address = visible ? (visible[1] ?? "") : cut ? cut[1]! : line;
  const before = cut ? Date.parse(cut[2]!) : undefined;
  // Written back it has to be the same day: 2026-02-30 would silently count as the 2nd of March.
  if (cut && (!UTC_TIME.test(cut[2]!) || !Number.isFinite(before) || new Date(before!).toISOString().slice(0, 10) !== cut[2]!.slice(0, 10))) return { not: "has a cut-off that is not an ISO-8601 UTC time" };
  if (!BARE_ADDRESS.test(address)) return { not: `is not one bare email address${visible ? " after visible-address" : ""}` };
  return { entry: { ...listed(address), ...(before !== undefined ? { before } : {}), ...(visible ? { visible: true as const } : {}) } };
}
const linesOf = (text: string) => text.split(/\r\n|\r|\n/);

/** Parse the file's text. Throws PrivateListError naming the line number (never the line). */
export function parsePrivateAddresses(text: string, path = "(text)"): PrivateAddresses {
  const entries: Listed[] = [];
  const noAiDomains: string[] = [];
  linesOf(text).forEach((raw, i) => {
    const { domain, entry, not } = readLine(raw);
    if (not) throw new PrivateListError(`${path}: line ${i + 1} ${not}; every read refuses until it is fixed`);
    if (domain && !noAiDomains.includes(domain)) noAiDomains.push(domain);
    if (entry) entries.push(entry);
  });
  return { path, entries, noAiDomains };
}

/**
 * Checks a candidate for the standard list by itself, without the list that is in place now: its form, and the lines that
 * the required file beside the standard list names. The answer names lines by their number only.
 */
export function checkCandidate(path: string): { good: boolean; says: string[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    return { good: false, says: [`The candidate cannot be read (${errorCode(e)}).`] };
  }
  const lines = linesOf(text).map(readLine);
  const faults = lines.flatMap(({ not }, i) => (not ? [`line ${i + 1} ${not}`] : []));
  const [addresses, domains] = [lines.filter((l) => l.entry).length, lines.filter((l) => l.domain).length];
  if (faults.length + addresses + domains === 0) faults.push("The candidate names no address and no domain, so it closes nothing.");
  const required = `gmail-private-addresses.txt${REQUIRED_SUFFIX}`;
  let must: ReturnType<typeof loadRequiredLines> = null;
  try {
    must = loadRequiredLines(standardFile("gmail-private-addresses.txt"));
    if (must) faults.push(...missingLines(text, must).map(({ at }) => `required line ${at} of ${required} is not in the candidate`));
  } catch {
    faults.push(`${required} beside the standard list cannot be read or names no line, so every program would refuse.`);
  }
  if (faults.length > 0) return { good: false, says: [...faults, "Not good: with this list every program would refuse, or close less than it must."] };
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return { good: true, says: [`Good: ${count(addresses, "address", "addresses")} and ${count(domains, "no-ai-domain", "no-ai-domains")}. ${must ? "It holds every required line." : `There is no ${required}, so no line is required.`}`] };
}

const errorCode = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "error";

/** The lines of a file that say something, with their line numbers, ready to compare. */
function comparableLines(text: string): Array<{ line: string; at: number }> {
  return linesOf(text)
    .map((raw, i) => ({ line: raw.trim().replace(/\s+/g, " ").toLowerCase(), at: i + 1 }))
    .filter(({ line }) => line && !line.startsWith("#"));
}

/** The required lines that a list lacks. */
function missingLines(text: string, required: Array<{ line: string; at: number }>): Array<{ line: string; at: number }> {
  const held = new Set(comparableLines(text).map(({ line }) => line));
  return required.filter(({ line }) => !held.has(line));
}

/** The lines the list at `path` must hold, or `null` when no required-lines file stands beside it. */
function loadRequiredLines(path: string): Array<{ line: string; at: number }> | null {
  const file = `${path}${REQUIRED_SUFFIX}`;
  let text: string;
  try {
    if (nothingAt(file)) return null;
  } catch (e) {
    throw new PrivateListError(`${file}: cannot be checked (${errorCode(e)}); every read refuses`);
  }
  try {
    text = readFileSync(file, "utf-8");
  } catch (e) {
    throw new PrivateListError(`${file}: exists but cannot be read (${errorCode(e)}); every read refuses`);
  }
  const lines = comparableLines(text);
  if (lines.length === 0) throw new PrivateListError(`${file}: names no line; every read refuses until it is fixed or removed`);
  return lines;
}

/** The lists in force: the standard one, and beside it the one that GMAIL_PRIVATE_ADDRESSES_FILE names. `null`: there is none. */
export function loadPrivateAddresses(path?: string): PrivateAddresses | null {
  if (path) return loadList(path);
  const standard = loadList(standardFile("gmail-private-addresses.txt"));
  const named = process.env[PRIVATE_ADDRESSES_ENV];
  const more = named ? loadList(named) : null;
  for (const e of more?.entries ?? []) e.added = true;
  if (!standard || !more) return standard ?? more;
  return { path: standard.path, entries: [...standard.entries, ...more.entries], noAiDomains: [...new Set([...(standard.noAiDomains ?? []), ...(more.noAiDomains ?? [])])] };
}

/**
 * Load one list. `null` when the file does not exist (screening off). Throws PrivateListError when
 * it exists but cannot be read or parsed, and when a required-lines file stands beside it and the
 * list is missing or lacks one of those lines (named by its line number, never by its text).
 */
function loadList(path: string): PrivateAddresses | null {
  const required = loadRequiredLines(path);
  try {
    if (nothingAt(path)) {
      if (!required) return null;
      throw new PrivateListError(`${path}: does not exist, but ${path}${REQUIRED_SUFFIX} says it must; every read refuses until it is back`);
    }
  } catch (e) {
    if (e instanceof PrivateListError) throw e;
    throw new PrivateListError(`${path}: cannot be checked (${errorCode(e)}); every read refuses`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    throw new PrivateListError(`${path}: exists but cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); every read refuses`);
  }
  const list = parsePrivateAddresses(text, path);
  if (required) {
    const [missing] = missingLines(text, required);
    if (missing) {
      throw new PrivateListError(`${path}: lacks the line that line ${missing.at} of ${path}${REQUIRED_SUFFIX} requires; every read refuses until it is back`);
    }
  }
  return list;
}

/** Whether a list is in force and holds at least one address, domain or closed label. */
export const screening = (list: PrivateAddresses | null | undefined): list is PrivateAddresses =>
  !!list && (list.reads !== undefined || list.entries.length > 0 || (list.noAiDomains?.length ?? 0) > 0 || (list.closedLabels?.length ?? 0) > 0);

// The NO AI subject rule. Kept identical to the copy in the sibling private tool that applies the same rule.
const N = "[nΝν]",
  O = "[oΟοОо]",
  A = "[aΑαАа]",
  I = "[iıİΙιІіӀӏ]";
const LETTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]`;
const NO_AI = new RegExp(`(?<!${LETTER})${N}${O}[\\s\\p{Pd}\u2212_]*${A}${I}(?!${LETTER})`, "iu");
/** An encoded-word that was not decoded, or a replacement character: the subject cannot be read. */
const UNREAD_SUBJECT = /=\?[^?\s]+\?[bq]\?|\uFFFD/iu;

/**
 * Whether a subject says NO AI, or cannot be read (fail closed). Callers decode RFC 2047 first; an
 * encoded-word still present afterwards counts as unreadable.
 */
export function subjectIsPrivate(subject: unknown): boolean {
  if (typeof subject !== "string") return true;
  // As written and as decoded: decoding can add a letter that hides the words (`NO AI%50`), or show them (`NO&#32;AI`).
  return [subject, decoded(subject), withoutNames(withoutNumbers(subject))].some((form) => {
    const s = form.normalize("NFKC").replace(INVISIBLE, "");
    return UNREAD_SUBJECT.test(s) || NO_AI.test(s);
  });
}

/** Message-IDs named in In-Reply-To and References, without angle brackets, deduplicated. */
export function referencedIds(headers: Header[] | null | undefined): string[] {
  const wanted = new Set(LINK_HEADERS.map((n) => n.toLowerCase()));
  const ids = (headers ?? [])
    .filter((h) => wanted.has((h.name ?? "").toLowerCase()))
    .flatMap((h) => [...(h.value ?? "").matchAll(/<([^<>\s]+@[^<>\s]+)>/g)].map((m) => m[1]!));
  return [...new Set(ids)];
}

/**
 * `received`: the message's internalDate in epoch ms for a header check (NaN when unreadable), or
 * `undefined` for a text scan, which ignores cut-off addresses.
 */
function addressIsPrivate(candidate: string, list: PrivateAddresses, received?: number): boolean {
  const c = normalize(candidate);
  const at = c.lastIndexOf("@");
  const base = `${c.slice(0, at).split("+")[0]}${c.slice(at)}`;
  return list.entries.some((e) => {
    if (e.norm !== c && (e.tagged || e.norm !== base)) return false;
    if (e.before === undefined) return true;
    if (received === undefined) return false;
    return !Number.isFinite(received) || received <= 0 || received < e.before;
  });
}

/** Whether an address is on a list, in any of the forms that count as the same. */
export const isListed = (address: string, list: PrivateAddresses): boolean => addressIsPrivate(address, list);

/** The name of the pseudo header the ThreadSource adapters add to carry a message's internalDate. */
export const INTERNAL_DATE_HEADER = "X-Gmail-Internal-Date";

/** A message's headers plus its internalDate, for headersArePrivate (cut-off addresses). */
export function withInternalDate(headers: Header[] | null | undefined, internalDate: string | number | null | undefined): Header[] {
  return [...(headers ?? []), { name: INTERNAL_DATE_HEADER, value: internalDate === null || internalDate === undefined ? "" : String(internalDate) }];
}

function receivedAt(headers: Header[]): number {
  const v = headers.find((h) => h.name === INTERNAL_DATE_HEADER)?.value;
  return v ? Number(v) : Number.NaN;
}

/** Decode RFC 2047 encoded-words (B and Q) so an address hidden in an encoded display name is seen. */
export function decodeEncodedWords(value: string): string {
  // White space between two encoded words is no part of the text (RFC 2047, section 6.2).
  const joined = value.replace(/(=\?[^?\s]+\?[BbQq]\?[^?]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?[^?]*\?=)/g, "$1");
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _charset: string, enc: string, data: string) => {
    try {
      if (enc.toUpperCase() === "B") return Buffer.from(data, "base64").toString("utf-8");
      const bytes = data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
      return Buffer.from(bytes, "latin1").toString("utf-8");
    } catch {
      return data;
    }
  });
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", nbsp: " ", commat: "@", period: ".", plus: "+" };

/** Characters that a reader does not see, wherever they stand. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2061-\u2064]/gu;

/** `&#64;`, `&#x40;` or either with more zeros or without the semicolon, as browsers read them. No character: a space. */
const withoutNumbers = (text: string): string =>
  text.replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (_whole, hex?: string, dec?: string) => {
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
  });

/** Every name of the HTML standard as the characters it stands for; a few common ones also in other capitals. */
const withoutNames = (text: string): string =>
  text.replace(/&([a-z][a-z0-9]*)(;?)/gi, (whole, word: string, end: string) => {
    const found = entity(word, end === ";");
    if (found) return found.text + (found.used === word.length ? "" : word.slice(found.used) + end);
    return (end && NAMED_ENTITIES[word.toLowerCase()]) || whole;
  });

/**
 * A text for the rules that look for words: numbers and `%20` decoded, and every named entity a space, whatever
 * its name, because no spelling of a space may matter; `signs` names those that stand for a sign instead. Again
 * until nothing changes, for `&amp;nbsp;`.
 */
function decoded(text: string, signs: Record<string, string> = {}): string {
  let now = text;
  for (let round = 0, last = ""; now !== last && round < 5; round++) {
    last = now;
    now = withoutNumbers(now)
      .replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return " ";
        }
      })
      .replace(/&amp;/gi, "&")
      .replace(/&(?:([a-z][a-z0-9]*);|nbsp|shy)/gi, (_whole, name = "") => signs[name.toLowerCase()] ?? " ");
  }
  return now;
}

/** A text as a reader sees it, for the search for addresses: `&#64;` and `%40` are an at sign, and invisible characters are gone. */
function readable(text: string): string {
  return withoutNames(withoutNumbers(text))
    .replace(/%([2-7][0-9a-f])/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(INVISIBLE, "");
}

/**
 * The addresses an address candidate can stand for: itself, itself without the marks in front of it
 * (`*owner@…`, `'owner@…`), and the part after the last sign of a link (`?to=owner@…`). A letter or
 * digit in front is part of the address, so `coowner@…` and `co_owner@…` stay other addresses.
 */
function readings(candidate: string): string[] {
  const at = candidate.lastIndexOf("@");
  const afterSign = candidate.slice(candidate.slice(0, at).search(/[^=/?&|{}]*$/));
  return [candidate, ...[candidate, afterSign].map((c) => c.replace(/^[^A-Za-z0-9@]+/, ""))].filter((c) => !c.startsWith("@"));
}

/**
 * Tags that end the words before them: `br`, and the elements that the HTML standard's rendering section
 * (https://html.spec.whatwg.org/multipage/rendering.html) displays as a block, a list item or a part of a
 * table. Any other tag, known or not, joins the letters around it, as a browser shows them.
 */
const BOUNDARY_TAG =
  /<\/?(?:br|html|body|address|blockquote|center|dialog|div|figure|figcaption|footer|form|header|hr|legend|listing|main|p|plaintext|pre|search|xmp|article|aside|h[1-6]|hgroup|nav|section|dir|dd|dl|dt|menu|ol|ul|li|table|caption|colgroup|col|thead|tbody|tfoot|tr|td|th|fieldset|details|summary|option|optgroup)(?=[\s/>])[^<>]*>/gi;
const TAG = /<\/?[a-z!?][^<>]*>/gi;

/** Whether any address written anywhere in the text (headers, snippet, body) is on the list. */
export function textIsPrivate(text: string | null | undefined, list: PrivateAddresses | null | undefined, received?: number): boolean {
  if (!text || !list?.entries.length) return false;
  const written = decodeEncodedWords(text);
  // As written (attributes of tags included), as read, and as read without tags (`owner<b>@example.com</b>`).
  const forms = new Set([written.replace(/&(?:lt|gt|quot|#39|amp);/g, " "), readable(written), readable(written.replace(BOUNDARY_TAG, "\n").replace(TAG, ""))]);
  return [...forms].some((t) => addressesIn(t).some((a) => readings(a).some((c) => addressIsPrivate(c, list, received))));
}

/**
 * The line the owner puts at the top of a reply in a NO AI conversation. A later email that quotes it
 * (even under a new subject, with a broken line or "> " in front) is kept from agents like a NO AI
 * subject, in threads that involve a no-ai domain.
 */
export const REPLY_LINES = [
  "Please keep NO AI in the subject line",
  "请保留邮件主题中的 NO AI",
  "請保留郵件主旨中的 NO AI",
];
/** White space and invisible characters (U+2800 is the empty Braille cell): they may stand anywhere in the line. */
const GAP = String.raw`[\s\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u2800]*`;
/** The AI of the line is a whole word: `No AI-2026-123` is a ticket number. All other punctuation counts as written, so `No. AI` is no NO AI. */
const WORD_ENDS = String.raw`(?!${LETTER}|(?:<[^<>]*>|\u2060)*(?:\p{N}|[\p{Pd}\u2212_][\p{L}\p{N}]))`;
const LINES = REPLY_LINES.map((line) => new RegExp([...line.replaceAll(" ", "")].join(GAP).replace(`A${GAP}I`, `$&${WORD_ENDS}`), "iu"));
/** A tag that ends the words before it becomes a line end, any other an invisible joiner: `<b>No AI</b>-2026` reads `No AI-2026`. */
const withoutTags = (s: string) => s.replace(/<[^<>]*>/g, (tag) => (tag.search(BOUNDARY_TAG) === 0 ? "\n" : "\u2060"));
/** The marks that mail programs put in front of quoted lines. */
const withoutQuoteMarks = (s: string) => s.normalize("NFKC").replace(/^(?:[^\S\n]|\u2060)*>[\s\u2060>]*/gm, "");

/** Whether a message text (plain, or HTML) quotes the reply line. Decided in this process; nothing is printed. */
export function bodyIsPrivate(text: string | undefined | null): boolean {
  if (!text) return false;
  // With and without what looks like a tag, because a plain text can hold the line in angle brackets.
  const names = (t: string) => withoutNames(withoutNumbers(t));
  const read = [text, decoded(text, NAMED_ENTITIES), decoded(withoutTags(text), NAMED_ENTITIES), names(text), names(withoutTags(text))];
  const forms = read.flatMap((form) => [form, withoutTags(form)]).map(withoutQuoteMarks);
  return LINES.some((line) => forms.some((form) => line.test(form)));
}

export interface Header {
  name?: string | null;
  value?: string | null;
}

const LINKS = new Set(LINK_HEADERS.map((h) => h.toLowerCase()));
/** Headers scanned whole for a listed address: every screened header except the reply links, which hold message ids too. */
const SCREENED = new Set(SCREEN_HEADERS.map((h) => h.toLowerCase()).filter((h) => !LINKS.has(h)));
/** Headers that hold message ids, which look like addresses and are none. */
const ID_HEADER = /^(?:in-reply-to|references|content-id|(?:.*-)?message-id)$/i;
/** What the search for addresses reads of a header: all of it, but no message id in angle brackets where those belong. */
const searched = (h: Header): string => (ID_HEADER.test(h.name ?? "") ? (h.value ?? "").replace(/<[^<>\s]+@[^<>\s]+>/g, " ") : (h.value ?? ""));
/** Headers that say who a message involves, for the NO AI domain condition: SCREENED without Subject. */
const ADDRESS_HEADERS = new Set([...SCREENED].filter((h) => h !== "subject"));

/** Beside the search above, by the reader of address headers: it knows the comments and white space that may stand inside an address. It only closes more. */
const readerFinds = (value: string, list: PrivateAddresses, received: number): boolean =>
  mailboxes(value).addresses.some((a) => addressIsPrivate(a, list, received)) || textIsPrivate(withoutComments(value), list, received);

function involvesNoAiDomain(headers: Header[], domains: string[]): boolean {
  return headers.some((h) => {
    if (!ADDRESS_HEADERS.has((h.name ?? "").toLowerCase())) return false;
    const value = h.value ?? "";
    return [...addressesIn(decodeEncodedWords(value)), ...addressesIn(withoutComments(value)), ...mailboxes(value).addresses].some((a) => {
      const domain = a.slice(a.lastIndexOf("@") + 1).toLowerCase().replace(/\.+$/, "");
      return domains.some((d) => domain === d || domain.endsWith(`.${d}`));
    });
  });
}

/**
 * Whether one message is private: its headers name a listed address in a screened header, or it
 * involves a no-ai domain and its subject says NO AI. With screening on, empty or malformed headers
 * count as private (they cannot be cleared).
 */
export function headersArePrivate(headers: Header[] | null | undefined, list: PrivateAddresses | null | undefined): boolean {
  if (!screening(list)) return false;
  if (!Array.isArray(headers) || headers.length === 0) return true;
  if (headers.some((h) => !h || typeof h.name !== "string" || typeof h.value !== "string")) return true;
  if (headersName(headers, list)) return true;
  const domains = list.noAiDomains ?? [];
  if (!domains.length || !involvesNoAiDomain(headers, domains)) return false;
  return headers.some((h) => h.name!.toLowerCase() === "subject" && subjectIsPrivate(decodeEncodedWords(h.value!)));
}

/** Whether a screened header of one message names a listed address. */
function headersName(headers: Header[], list: PrivateAddresses): boolean {
  const received = receivedAt(headers);
  if (headers.some((h) => (SCREENED.has(h.name!.toLowerCase()) || LINKS.has(h.name!.toLowerCase())) && textIsPrivate(searched(h), list, received))) return true;
  return headers.some((h) => ADDRESS_HEADERS.has(h.name!.toLowerCase()) && readerFinds(h.value!, list, received));
}

/** A message of a thread answer, as far as the check asks for it. */
interface RawMessage {
  id?: string | null;
  snippet?: string | null;
  internalDate?: string | null;
  payload?: unknown;
}

/** The messages of a thread answer by id. No message, one without an id or the same id twice: the answer is incomplete. */
export function byMessage<T>(messages: RawMessage[] | null | undefined, value: (m: RawMessage) => T): Map<string, T> {
  if (!Array.isArray(messages) || messages.length === 0) throw new IncompleteAnswerError();
  const out = new Map<string, T>();
  for (const m of messages) {
    if (!m?.id || out.has(m.id)) throw new IncompleteAnswerError();
    out.set(m.id, value(m));
  }
  return out;
}

/** A message's headers with its internalDate, or none when Gmail sent none. */
export function headersOf(m: RawMessage): Header[] {
  const headers = (m.payload as { headers?: Header[] } | null | undefined)?.headers;
  return headers?.length ? withInternalDate(headers, m.internalDate) : [];
}

/** A text part larger than this is not fetched; its message counts as not checked. */
export const MAX_TEXT_PART_BYTES = 10 * 1024 * 1024;

interface TextPart {
  /** What Gmail says the content's size is, in bytes. */
  size?: number | null | undefined;
  data?: string | null | undefined;
  attachmentId?: string | null | undefined;
}

/**
 * Every text/* part of a payload: its content, or the id to fetch it by (Gmail sends large parts and
 * files that way). A payload that shows that something is missing throws, so it never passes as empty.
 */
export function textParts(payload: unknown): TextPart[] {
  const p = (payload ?? {}) as { mimeType?: unknown; parts?: unknown[] | null; body?: TextPart | null };
  if (typeof p.mimeType !== "string" || !p.mimeType) throw new IncompleteAnswerError();
  const type = p.mimeType.trim().toLowerCase();
  if (p.parts?.length) return p.parts.flatMap(textParts);
  if (type.startsWith("multipart/")) throw new IncompleteAnswerError();
  if (!type.startsWith("text/")) return [];
  if (!p.body || (!p.body.data && p.body.attachmentId && (p.body.size ?? 0) > MAX_TEXT_PART_BYTES)) throw new IncompleteAnswerError();
  return [p.body];
}

/** Every header of a payload and of its parts, without message ids: what the text rules read beside the text. */
function headerValues(payload: unknown): string[] {
  const p = (payload ?? {}) as { headers?: Header[] | null; parts?: unknown[] | null };
  return [...(p.headers ?? []).flatMap((h) => (h?.value ? [searched(h)] : [])), ...(p.parts ?? []).flatMap(headerValues)];
}

/**
 * The text in a part's base64url content. Judged by the content itself: it must be readable and at least
 * as long as Gmail said; more is no loss, since all of it is checked. Without the NULs of a UTF-16 file,
 * so that an address in one is seen.
 */
export function decodeText(data: string | null | undefined, size: number | null | undefined): string {
  const digits = (data ?? "").replace(/=+$/, "");
  const bytes = Buffer.from(digits, "base64url");
  if (/[^A-Za-z0-9+/_-]/.test(digits) || digits.length % 4 === 1 || bytes.length < (size ?? 1)) throw new IncompleteAnswerError();
  return bytes.toString("utf-8").replace(/\0/g, "");
}

/** A message as a list names it. */
export interface MessageRef {
  id?: string | null | undefined;
  threadId?: string | null | undefined;
}

/**
 * How a caller reaches Gmail for screening. Three adapters exist: `restThreadSource` here (for the raw
 * REST scripts), `clientThreadSource` in gmail.ts (for the googleapis client) and the one of a
 * `McpMailbox` in google-mcp.ts (for accounts on Google's MCP server). Every answer about a
 * thread is keyed by message id, so the check can see that all of them are about the same messages.
 */
export interface ThreadSource {
  /** How many steps of a check may run at the same time, for a connection that limits its requests itself; MAX_SCREEN_REQUESTS when not set. */
  slots?: number;
  /** Set when the account has closed labels. Then every answer about a thread is judged by them and throws ClosedLabelError. */
  closed?: ClosedLabels | undefined;
  /** Set when the account has drop rules: single messages that are not shown, judged by `notShown`. */
  drops?: DropRules | undefined;
  /** Set for a reader: the addresses whose conversations it sees. The rules in force follow from it (`rulesFor`). */
  reads?: readonly string[] | undefined;
  /** Only for a connection that hides headers: whether it hides some of this thread, so that an address can stand there. */
  hides?(threadId: string): Promise<boolean>;
  /** Only beside `hides`, for a reader: whether mail with hidden headers in this thread is its mail by who sent it. */
  bySender?(threadId: string): Promise<boolean>;
  /** Each message's screened headers, fetched with format=metadata and no snippet. */
  headers(threadId: string): Promise<Map<string, Header[]>>;
  /** Only for a connection that hides headers of some messages: called when those it shows passed; throws when a hidden one could make the thread private. */
  unseen?(threadId: string): Promise<void>;
  /** Only for a connection that cannot give a whole thread at once: the last step before `clear`; throws when the thread changed during the check. */
  unchanged?(threadId: string, clear: boolean): Promise<void>;
  /** Only beside `unchanged`: what to ask for the one fresh check after a ChangedError. */
  again?(): ThreadSource;
  /**
   * Only for a connection where every check is dear: whether an earlier full check of the same messages still holds
   * (`clear`, or `other` for a thread that is not a reader's mail), or the thread is only left out of a list, by a rule (`hidden`) or because it can never be checked
   * (`unseen`). Nothing: check in full.
   */
  recall?(threadId: string, asked: Iterable<string>): Promise<"clear" | "other" | "hidden" | "unseen" | undefined>;
  /** Told how each full check ended. */
  remember?(threadId: string, verdict: ThreadVerdict): void;
  /** Told when all threads of a list or a read are decided. */
  decided?(): void;
  /** Each message's snippet; called only after the headers passed. */
  snippets(threadId: string): Promise<Map<string, string>>;
  /** The thread a message belongs to (format=minimal, id and threadId only). */
  threadOf(messageId: string): Promise<string>;
  /**
   * One page of the messages whose Message-ID header is `rfcId` (search `rfc822msgid:`, ids only, Spam and
   * Trash included): Gmail's answer as it is, or NO_SUCH_MESSAGE for its 204. `threadId`: the thread that is judged.
   */
  linkedPage(rfcId: string, pageToken?: string, threadId?: string): Promise<unknown>;
  /** Each message's payload (format=full), kept in memory, never printed. Called once, and only for threads that passed every other check and need it. */
  payloads(threadId: string): Promise<Map<string, unknown>>;
  /** The content (base64url) of a text part that Gmail sent by id only. */
  attachment(messageId: string, attachmentId: string): Promise<string>;
}

// ── reaching Gmail for the check: one retry rule and one request limit for every path ──────────────

/** At most this many screening requests run at the same time in one run. */
export const MAX_SCREEN_REQUESTS = 8;
/** A screening request is sent at most this many times. */
export const MAX_ATTEMPTS = 4;
/** No retry starts later than this after the first failure of a run, however many checks and threads it has. */
export const RETRY_WINDOW_MS = 10_000;
const FIRST_RETRY_MS = 250;

/** A refused Gmail request from the raw REST scripts, with what the retry rule needs to know. */
export class GmailHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: string | null = null,
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "GmailHttpError";
  }
}

/** A 2xx answer that lacks something the check asked for. */
export class IncompleteAnswerError extends Error {
  /** `noContent`: Gmail said 204, which for a reply-link lookup means "no such message". */
  constructor(readonly noContent = false) {
    super("Gmail's answer was incomplete");
    this.name = "IncompleteAnswerError";
  }
}

/** Google hides headers of mail with files, and one of them could make the thread private. Asking again gives the same answer. */
export class HiddenHeadersError extends IncompleteAnswerError {}
/** A mail that the thread answers was not found, and nothing proves that the mailbox does not hold it. */
export class ParentNotFoundError extends IncompleteAnswerError {}

/** Something a verdict rests on changed while it was checked. */
export class ChangedError extends IncompleteAnswerError {}

/** The JSON of a REST answer that is ok. Its errors never quote the answer. */
export async function gmailJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new IncompleteAnswerError(res.status === 204);
  }
  if (!answer || typeof answer !== "object") throw new IncompleteAnswerError();
  return answer as Record<string, unknown>;
}

const RATE_LIMIT_REASON = /rateLimitExceeded/i;
const REASONS: Record<number, string> = {
  400: "the request was not accepted",
  401: "the sign-in was refused",
  403: "access was refused",
  404: "not found",
  413: "too large",
  429: "too many requests",
};

/** Why Gmail refused, in fixed words: its own answer can repeat a query or mail, so it is never passed on. */
export function httpReason(status: number, answer: unknown = ""): string {
  if (status === 403 && RATE_LIMIT_REASON.test(typeof answer === "string" ? answer : JSON.stringify(answer ?? ""))) return "too many requests";
  return REASONS[status] ?? (status >= 500 ? "Gmail or a proxy had a fault" : "refused");
}

/** The error for a REST response that is not ok: status and a fixed reason, no address of the request and no answer. */
export async function gmailHttpError(res: Response, method = "GET"): Promise<GmailHttpError> {
  const answer = await res.text().catch(() => "");
  return new GmailHttpError(`Gmail answered HTTP ${res.status} to a ${method}: ${httpReason(res.status, answer)}`, res.status, res.headers.get("retry-after"), RATE_LIMIT_REASON.test(answer));
}

interface Failure {
  status?: number;
  /** Whether the same request may succeed a moment later. */
  transient: boolean;
  /** How long Gmail asked us to wait, in ms. */
  waitMs?: number;
}

/** Read a failure from either client: a GmailHttpError, or the googleapis client's error. */
function failureOf(e: unknown): Failure {
  const x = (e ?? {}) as {
    status?: unknown;
    code?: unknown;
    retryAfter?: string | null;
    rateLimited?: boolean;
    response?: { status?: number; data?: unknown; headers?: { get?: (name: string) => string | null } };
  };
  const status = [x.status, x.response?.status].map(Number).find((n) => Number.isInteger(n) && n >= 100);
  // No answer at all (a broken connection) carries a code; a malformed answer carries neither and is not retried.
  if (status === undefined) return { transient: typeof x.code === "string" && x.code !== "" };
  const limited = x.rateLimited || RATE_LIMIT_REASON.test(JSON.stringify(x.response?.data ?? ""));
  const transient = status === 408 || status === 429 || status >= 500 || (status === 403 && limited);
  const raw = x.retryAfter ?? x.response?.headers?.get?.("retry-after");
  const seconds = raw ? Number(raw) : Number.NaN;
  const waitMs = raw ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now()) : Number.NaN;
  return { status, transient, ...(Number.isFinite(waitMs) ? { waitMs: Math.max(0, waitMs) } : {}) };
}

export type Send = <T>(request: () => Promise<T>) => Promise<T>;

/**
 * One run's sender: `slots` requests at a time, each retried by the rule above within one time budget. A
 * tool that checks more than once passes the same sender to every check. A waiting retry keeps its slot.
 */
export function screeningRun(slots = MAX_SCREEN_REQUESTS): Send {
  let free = slots;
  const queue: Array<() => void> = [];
  let retryUntil: number | undefined;
  return async (request) => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          return await request();
        } catch (e) {
          const { transient, waitMs } = failureOf(e);
          retryUntil ??= Date.now() + RETRY_WINDOW_MS;
          const wait = Math.max(waitMs ?? 0, FIRST_RETRY_MS * 2 ** (attempt - 1));
          // Never earlier than Gmail asked: a wait that does not fit ends the attempts instead.
          if (!transient || attempt >= MAX_ATTEMPTS || Date.now() + wait > retryUntil) throw e;
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (Date.now() > retryUntil) throw e; // the wait took longer than asked (a busy or sleeping machine)
        }
      }
    } finally {
      const next = queue.shift();
      if (next) next();
      else free++;
    }
  };
}

// ── the one decision for a thread ────────────────────────────────────────────────────────────────

/**
 * What the check says about a thread. Only `clear` may be shown. `unchecked` means a request failed, so
 * nobody knows whether the thread is private: it is refused too, but never called private. `hidden`: an earlier
 * check hid it for a reason that lasts, and a list leaves it out without asking again; `unseen`: the same, but no rule
 * hid it: it could not be checked and never will be.
 */
export type ThreadVerdict = { state: "clear" } | { state: "hidden" | "unseen" } | { state: "private"; rule: ThreadRule } | { state: "unchecked"; rule: ThreadRule; cause: unknown };

const CLEAR: ThreadVerdict = { state: "clear" };
const hiddenBy = (rule: ThreadRule): ThreadVerdict => ({ state: "private", rule });
/** What a failed step means: a closed label is an answer, anything else is none. */
const failedBy = (rule: ThreadRule, cause: unknown): ThreadVerdict => (cause instanceof ClosedLabelError ? hiddenBy("labels") : cause instanceof PrivateSnippetError ? hiddenBy("snippets") : cause instanceof ClosedSenderError ? hiddenBy("sender") : { state: "unchecked", rule, cause });

/** A later answer, when it is about exactly the messages of the first one. */
function sameMessages<T>(first: Map<string, unknown>, later: Map<string, T>): Map<string, T> {
  if (later.size !== first.size) throw new IncompleteAnswerError();
  return withAll(later, first.keys());
}

/** A thread's messages, when all of `ids` are among them. */
function withAll<T>(messages: Map<string, T>, ids: Iterable<string>): Map<string, T> {
  if ([...ids].some((id) => !messages.has(id))) throw new IncompleteAnswerError();
  return messages;
}

/** Fetch a thread's headers; the messages in `asked` must be among them. */
async function headersWith(src: ThreadSource, threadId: string, asked: Iterable<string>, send: Send): Promise<Map<string, Header[]>> {
  return withAll(await send(() => src.headers(threadId)), asked);
}

/** Message ids by thread. */
function byThread(refs: Iterable<MessageRef>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { id, threadId } of refs) {
    if (!threadId) continue;
    const ids = out.get(threadId) ?? new Set();
    if (id) ids.add(id);
    out.set(threadId, ids);
  }
  return out;
}

/** What a reader's check has seen of its addresses in one thread so far. */
interface Seen {
  mine: boolean;
  /** Headers of the thread, or of one it answers, are hidden: an address can stand there. */
  hides: boolean;
}

/** Whether a reply link from this thread leads to a thread that is private by its headers. */
async function linksVerdict(src: ThreadSource, threadId: string, messages: Map<string, Header[]>, list: PrivateAddresses, send: Send, seen: Seen): Promise<ThreadVerdict> {
  const linked = [...new Set([...messages.values()].flatMap((h) => referencedIds(h)))];
  if (linked.length === 0) return CLEAR;
  if (linked.length > MAX_REPLY_LINKS) return hiddenBy("links");
  // A reply link that cannot be followed cannot be cleared; a private one found beside it still decides.
  const failed: unknown[] = [];
  const found = await Promise.all(linked.map((id) => linkedMessages(src, id, threadId, send).catch((e: unknown) => (failed.push(e), []))));
  for (const [other, ids] of byThread(found.flat())) {
    try {
      const h = other === threadId ? withAll(messages, ids) : await headersWith(src, other, ids, send);
      if ([...h.values()].some((m) => headersArePrivate(m, list))) return hiddenBy("links");
      if (src.unseen && other !== threadId) await send(() => src.unseen!(other));
      if (list.reads && !seen.mine) {
        seen.mine = [...h.values()].some((m) => headersName(m, list.reads!));
        const hides = (await src.hides?.(other)) ?? false;
        seen.hides ||= hides;
        // An answer to such mail is closed for the others like the mail itself, so it is the reader's too.
        if (hides && !seen.mine) seen.mine = (await src.bySender?.(other)) ?? false;
      }
    } catch (e) {
      failed.push(e);
    }
  }
  return failed.length > 0 ? failedBy("links", failed.find((e) => e instanceof ClosedLabelError || e instanceof ClosedSenderError) ?? failed.find((e) => e instanceof HiddenHeadersError) ?? failed.find((e) => e instanceof ParentNotFoundError) ?? failed[0]) : CLEAR;
}

/** A message's whole text. Throws when a part of it did not arrive. */
async function messageText(src: ThreadSource, id: string, payload: unknown, send: Send): Promise<string> {
  const texts = await Promise.all(
    textParts(payload).map(async (p) => {
      const { data, attachmentId } = p;
      return decodeText(data || !attachmentId ? data : await send(() => src.attachment(id, attachmentId)), p.size);
    }),
  );
  return texts.join("\n");
}

/**
 * THE decision for one thread; every path in the plugin gets its answer here. The cheap checks come
 * first, a later one is asked only when the earlier ones passed, and the first private result ends it.
 * Every step must be about the same messages, those the caller asks about (`asked`) included: a thread
 * that changes while it is checked is checked anew once where `again` allows it, else unchecked. The answer names the kind of rule that decided, never
 * an address, a subject or a text.
 */
async function threadVerdict(src: ThreadSource, threadId: string, asked: Iterable<string>, list: PrivateAddresses, send: Send): Promise<ThreadVerdict> {
  let from = src;
  let changed = false;
  let closed = false;
  if (src.recall) {
    const known = await send(() => src.recall!(threadId, asked)).catch((e: unknown) => {
      if (e instanceof RunStoppedError) throw e;
      changed = e instanceof ChangedError;
      closed = e instanceof ClosedLabelError;
      return undefined; // what cannot be confirmed is checked in full
    });
    if (closed) return hiddenBy("labels");
    if (known === "other") return hiddenBy("reader");
    if (known) return { state: known };
  }
  let v: ThreadVerdict | undefined;
  if (!changed) {
    v = await wholeCheck(src, threadId, asked, list, send);
    changed = v.state === "unchecked" && v.cause instanceof ChangedError;
  }
  // After a change one fresh check, and no other: a second change leaves the thread unchecked.
  if (!v || (changed && src.again)) {
    from = src.again?.() ?? src;
    v = await wholeCheck(from, threadId, asked, list, send);
  }
  from.remember?.(threadId, v);
  return v;
}

async function wholeCheck(src: ThreadSource, threadId: string, asked: Iterable<string>, list: PrivateAddresses, send: Send): Promise<ThreadVerdict> {
  let v = await threadChecks(src, threadId, asked, list, send);
  const clear = v.state === "clear";
  // Also for what is not a reader's mail: that is kept only for exactly these messages.
  if ((clear || (v.state === "private" && v.rule === "reader")) && src.unchanged) {
    try {
      await send(() => src.unchanged!(threadId, clear));
    } catch (cause) {
      v = failedBy("headers", cause);
    }
  }
  if (v.state === "unchecked" && v.cause instanceof RunStoppedError) throw v.cause;
  return v;
}

/**
 * The rules that need no request, over what one answer shows of a whole thread. For a thread that an earlier check
 * cleared, whose headers are not all shown again: true sends it back to the full check.
 */
export function visiblyPrivate(messages: Array<{ headers: Header[]; texts: string[] }>, list: PrivateAddresses): boolean {
  const domains = list.noAiDomains ?? [];
  const company = domains.length > 0 && messages.some((m) => involvesNoAiDomain(m.headers, domains));
  return messages.some((m) => headersArePrivate(m.headers, list) || m.texts.some((t) => textIsPrivate(t, list) || (company && bodyIsPrivate(t))));
}

async function threadChecks(src: ThreadSource, threadId: string, asked: Iterable<string>, list: PrivateAddresses, send: Send): Promise<ThreadVerdict> {
  let rule: ThreadRule = "headers";
  try {
    const messages = await headersWith(src, threadId, asked, send);
    const all = [...messages.values()];
    if (all.some((h) => headersArePrivate(h, list))) return hiddenBy(rule);
    if (src.unseen) await send(() => src.unseen!(threadId));
    // A reader sees only a thread in which one of its addresses stands, wherever the same address would close it for others.
    const { reads } = list;
    const seen: Seen = { mine: !reads || all.some((h) => headersName(h, reads)), hides: !!reads && ((await src.hides?.(threadId)) ?? false) };
    // Reply links before snippets, so no snippet of a reply to private mail is fetched.
    const links = await linksVerdict(src, threadId, messages, list, send, seen);
    if (links.state !== "clear") return links;
    rule = "snippets";
    const snippets = sameMessages(messages, await send(() => src.snippets(threadId)));
    if ([...snippets.values()].some((s) => textIsPrivate(s, list))) return hiddenBy(rule);
    seen.mine ||= [...snippets.values()].some((s) => textIsPrivate(s, reads));
    // The text of every message, fetched once for both rules that need it, and only when one of them does:
    // an address without a cut-off, or the reply line in a thread that involves a no-ai domain.
    const domains = list.noAiDomains ?? [];
    const replyLine = domains.length > 0 && all.some((h) => involvesNoAiDomain(h, domains));
    if (seen.mine && !replyLine && list.entries.every((e) => e.before !== undefined)) return CLEAR;
    rule = "text";
    const payloads = sameMessages(messages, await send(() => src.payloads(threadId)));
    const texts = await Promise.all([...payloads].map(([id, p]) => messageText(src, id, p, send)));
    // Every header that came with the text too: an address can stand in one that SCREEN_HEADERS does not name.
    const everything = [...texts, ...[...payloads.values()].flatMap(headerValues)];
    if (everything.some((t) => textIsPrivate(t, list))) return hiddenBy(rule);
    if (replyLine && texts.some(bodyIsPrivate)) return hiddenBy("reply line");
    if (seen.mine || everything.some((t) => textIsPrivate(t, reads))) return CLEAR;
    if (seen.hides) {
      if (await src.bySender?.(threadId)) return CLEAR;
      throw new HiddenHeadersError();
    }
    return hiddenBy("reader");
  } catch (cause) {
    return failedBy(rule, cause);
  }
}

export interface ScreenedThreads {
  /** Private threads, each with the kind of rule that decided. */
  private: Map<string, ThreadRule>;
  /** Threads that could not be checked: never shown, and never reported as private. */
  unchecked: Map<string, Extract<ThreadVerdict, { state: "unchecked" }>>;
  /** Threads that an earlier check hid: left out of a list without another look. */
  hidden: Set<string>;
  /** Those of `hidden` that no rule hid: they could not be checked. */
  unseen: Set<string>;
}

/** Finds the closed labels once, before anything else is asked: without them nothing of the account is shown. */
async function closedLabelsKnown(src: ThreadSource, send: Send): Promise<void> {
  if (!src.closed) return;
  try {
    await send(() => src.closed!.find());
  } catch (e) {
    throw e instanceof RunStoppedError ? e : new ClosedLabelsError();
  }
}
/** The last request before something is shown: the names of the labels are read again. */
async function closedLabelsConfirmed(src: ThreadSource, send: Send): Promise<void> {
  try {
    await send(async () => src.closed?.confirm());
  } catch (e) {
    throw e instanceof RunStoppedError ? e : new ClosedLabelsError();
  }
}

type Shown = { id?: string | null | undefined; threadId?: string | null | undefined; labelIds?: unknown; snippet?: string | null | undefined; payload?: { headers?: unknown } | null | undefined } | null | undefined;
/**
 * For a route that asks for messages again to show them (one without `unchanged`): the snippets of those answers must
 * name no listed address, and they must carry no closed label, by the names as they are after the last of them. Says
 * for each message why it may not be shown. The drop rules of an account are judged here too, on both routes.
 */
export async function notShown(src: ThreadSource, messages: Shown[], list: PrivateAddresses | null | undefined): Promise<Array<PrivateMessageError | UncheckedThreadError | undefined>> {
  const dropped = (m: Shown) => {
    const verdict = src.drops?.judge(m) ?? "shown";
    return verdict === "shown" ? undefined : verdict === "dropped" ? new PrivateMessageError(m?.id ?? "", "drop") : new DropUncheckedError(m?.id ?? "");
  };
  if (src.unchanged) return messages.map(dropped);
  const { closed } = src;
  const rules = rulesFor(src, list);
  const out = await Promise.all(
    messages.map(async (m) => {
      if (textIsPrivate(m?.snippet, rules)) return new PrivateMessageError(m?.id ?? "", "snippets");
      if (!closed) return undefined;
      try {
        return (await closed.holds([m ?? {}])) ? new PrivateMessageError(m?.id ?? "", "labels") : undefined;
      } catch (e) {
        if (e instanceof RunStoppedError) throw e;
        return new UncheckedThreadError(m?.id ?? "", e);
      }
    }),
  );
  if (closed && out.includes(undefined)) await closedLabelsConfirmed(src, screeningRun());
  return out.map((why, i) => why ?? dropped(messages[i]));
}
/** The same for one message, which is then refused. */
export async function assertStillOpen(src: ThreadSource, message: Shown, list: PrivateAddresses | null | undefined): Promise<void> {
  const [why] = await notShown(src, [message], list);
  if (why) throw why;
}

/** Screen the threads of these messages, each once. A thread in neither result may be shown. */
export async function screenThreads(src: ThreadSource, refs: Iterable<MessageRef>, addresses: PrivateAddresses | null | undefined, send: Send = screeningRun(src.slots)): Promise<ScreenedThreads> {
  const list = rulesFor(src, addresses);
  const out: ScreenedThreads = { private: new Map(), unchecked: new Map(), hidden: new Set(), unseen: new Set() };
  if (!screening(list)) return out;
  const threads = byThread(refs);
  if (threads.size > 0) await closedLabelsKnown(src, send);
  await Promise.all(
    [...threads].map(async ([t, asked]) => {
      const v = await threadVerdict(src, t, asked, list, send);
      if (v.state === "private") out.private.set(t, v.rule);
      else if (v.state === "unchecked") out.unchecked.set(t, v);
      else if (v.state !== "clear") {
        out.hidden.add(t);
        if (v.state === "unseen") out.unseen.add(t);
      }
    }),
  );
  src.decided?.();
  if (threads.size > out.private.size + out.unchecked.size + out.hidden.size) await closedLabelsConfirmed(src, send);
  return out;
}

/**
 * The items of a list that may be shown, and how many were left out for each reason. Without a list: all, and no request.
 * With closed labels `withheld` counts conversations, else items. `unseen` counts those of `hidden` that no rule left out,
 * `files`, `approval` and `parent` those of `unchecked` that stay so, by their cause (uncheckedLine).
 */
export async function screenItems<T>(src: ThreadSource, items: T[], refOf: (item: T) => MessageRef, addresses: PrivateAddresses | null | undefined): Promise<{ shown: T[]; withheld: number; unchecked: number; hidden: number; unseen: number; files: number; approval: number; parent: number }> {
  const list = rulesFor(src, addresses);
  const out = { shown: [] as T[], withheld: 0, unchecked: 0, hidden: 0, unseen: 0, files: 0, approval: 0, parent: 0 };
  if (!screening(list)) return { ...out, shown: items };
  const s = await screenThreads(src, items.map(refOf), list);
  for (const item of items) {
    const { id, threadId } = refOf(item);
    if (!id || !threadId || s.unchecked.has(threadId)) {
      out.unchecked++;
      const cause = causeOf(s.unchecked.get(threadId ?? ""));
      if (cause !== "passing") out[cause]++;
    } else if (s.private.has(threadId)) out.withheld++;
    else if (s.hidden.has(threadId)) {
      out.hidden++;
      if (s.unseen.has(threadId)) out.unseen++;
    } else out.shown.push(item);
  }
  if (src.closed) out.withheld = s.private.size;
  return out;
}

/** The private threads among those of these messages, for a tool that compares or deletes: one that could not be checked stops it. */
export async function privateThreadsOrThrow(src: ThreadSource, refs: MessageRef[], list: PrivateAddresses | null | undefined, send?: Send): Promise<Set<string>> {
  if (!screening(rulesFor(src, list))) return new Set();
  const s = await screenThreads(src, refs, list, send);
  const open = s.unchecked.size + s.hidden.size + refs.filter((r) => !r.id || !r.threadId).length;
  if (open > 0) {
    if (src.reads) throw new Error("a draft could not be checked. Try again in a minute; if it stays, the owner can look in Gmail.");
    // One cause for all: the one that lasts, since trying again cannot help then.
    const causes = [...s.unchecked.values()].map(causeOf);
    throw new Error(uncheckedLine(open, "draft thread", s.unseen.size > 0 ? "files" : (LASTING.find((c) => causes.includes(c)) ?? "passing")));
  }
  return new Set(s.private.keys());
}

/**
 * The threads to leave out, as one set. Kept for callers outside this plugin (a digest), which know no
 * third answer: a failed link or text lookup and an incomplete answer count as private, any other failure throws.
 */
export async function privateThreads(
  src: ThreadSource,
  threadIds: Iterable<string>,
  list: PrivateAddresses | null | undefined,
  concurrency = MAX_SCREEN_REQUESTS,
): Promise<Set<string>> {
  const s = await screenThreads(src, [...threadIds].map((threadId) => ({ threadId })), list, screeningRun(concurrency));
  const hidden = new Set([...s.private.keys(), ...s.hidden]);
  for (const [t, v] of s.unchecked) {
    if ((v.rule === "headers" || v.rule === "snippets") && !(v.cause instanceof IncompleteAnswerError)) throw v.cause;
    hidden.add(t);
  }
  return hidden;
}

/**
 * Refuse a direct read of `messageId` unless its thread is clear. Returns the thread id. Throws
 * PrivateMessageError when the thread is private and UncheckedThreadError when that is not known.
 */
export async function assertMessageNotPrivate(src: ThreadSource, messageId: string, addresses: PrivateAddresses | null | undefined, send: Send = screeningRun()): Promise<string | undefined> {
  const list = rulesFor(src, addresses);
  if (!screening(list)) return undefined;
  await closedLabelsKnown(src, send);
  let threadId: string;
  try {
    threadId = await send(() => src.threadOf(messageId));
  } catch (e) {
    if (e instanceof RunStoppedError) throw e;
    // "No such message" is an answer about the id; anything else means that the check could not finish.
    if (failureOf(e).status !== 404) throw new UncheckedThreadError(messageId, e);
    throw list.reads ? new PrivateMessageError(messageId, "reader") : e; // a reader is not told whether other mail exists
  }
  const v = await threadVerdict(src, threadId, [messageId], list, send);
  src.decided?.();
  if (v.state === "hidden" || v.state === "unseen") throw new UncheckedThreadError(messageId, new IncompleteAnswerError());
  // One sentence for a reader, whatever the reason: another one would say something about mail that is not its own.
  if (v.state === "private") throw new PrivateMessageError(messageId, list.reads ? "reader" : v.rule);
  if (v.state === "unchecked") throw new UncheckedThreadError(messageId, v.cause);
  await closedLabelsConfirmed(src, send);
  return threadId;
}

/**
 * Before a draft is deleted or replaced by its id: a reader does that only with drafts in its own conversations, and nobody
 * with one that the drop list leaves out. `get` asks for the draft's message with its headers. A reader is told the same
 * whether another draft exists or not, and no message id.
 */
export async function assertDraftMayGo(src: ThreadSource, draftId: string, get: () => Promise<Shown>, addresses: PrivateAddresses | null): Promise<void> {
  if (!src.reads && !src.drops) return;
  let message: Shown;
  try {
    message = await get();
    if (src.reads) await assertMessageNotPrivate(src, message?.id ?? "", addresses);
  } catch (e) {
    if (src.reads && (e instanceof PrivateMessageError || failureOf(e).status === 404)) throw new PrivateMessageError(draftId, "reader");
    throw e;
  }
  const verdict = src.drops?.judge(message) ?? "shown";
  if (verdict === "dropped") throw new PrivateMessageError(draftId, "drop");
  if (verdict === "unchecked") throw new DropUncheckedError(draftId);
}

/** Why a thread stayed unchecked: headers that Google hides beside files, an approval that is missing, a parent that was not found; or a passing fault. */
export const LASTING = ["files", "approval", "parent"] as const;
export type UncheckedCause = "passing" | (typeof LASTING)[number];
const causeOf = (v: { cause: unknown } | undefined): UncheckedCause => (v?.cause instanceof HiddenHeadersError ? "files" : v?.cause instanceof ApprovalNeededError ? "approval" : v?.cause instanceof ParentNotFoundError ? "parent" : "passing");
const WHY_UNCHECKED: Record<UncheckedCause, string> = {
  passing: "Gmail did not answer every check. Try again in a minute.",
  files: "Google hides headers of mail with files. This lasts, and trying again does not help. Reading one of them says why.",
  approval: "Google wants a person's approval, or an administrator forbids it. Trying again does not help. Reading one of them says which.",
  parent: PARENT_NOT_FOUND,
};
/** The line about threads that could not be checked, one for each cause: a count, and no claim that they are private. */
export function uncheckedLine(count: number, noun = "message", cause: UncheckedCause = "passing"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: could not be checked for private addresses, because ${WHY_UNCHECKED[cause]}`;
}

/** The one line a list or search prints about what it left out: a count, never a subject or sender. */
export function withheldLine(count: number, noun = "message", closed = false): string {
  // With closed labels the line does not say which rule decided.
  if (closed) return `${count} ${noun}${count === 1 ? "" : "s"} left out: only the owner reads ${count === 1 ? "it" : "them"}.`;
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: in a conversation that involves a private address (only the owner reads them).`;
}

/** What every list of a reader says, whether something was left out or not, so that it tells nothing about other mail. */
export const READER_LINE = "Only conversations with the addresses of this reader are shown, out of the newest messages that were asked for. Whether there is other mail is not said.";

/** The one line about what a list left out because an earlier check hid it. Why is not kept, so it is not said. */
export function hiddenLine(count: number, noun = "message"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: an earlier check hid the conversation, and that lasts. Reading one of them says why.`;
}

type RestGet = (path: string) => Promise<Record<string, unknown>>;

/** At most this many pages of a reply-link lookup are read; a lookup with more is not finished. */
export const MAX_LINK_PAGES = 5;
/** The fields a reply-link lookup asks for. */
export const LINK_FIELDS = "nextPageToken,messages(id,threadId)";

/** Stands for Gmail's 204 to a reply-link lookup: this mailbox does not hold the message. No JSON can be mistaken for it. */
export const NO_SUCH_MESSAGE = Symbol("no such message");

/**
 * All messages a reply-link lookup finds, page by page; only a page that fails is asked for again. That
 * the mailbox does not hold the message is common and hides nothing. Anything else that is not a
 * complete list of messages with their ids, within MAX_LINK_PAGES, fails the lookup.
 */
async function linkedMessages(src: ThreadSource, rfcId: string, threadId: string, send: Send): Promise<MessageRef[]> {
  const found: MessageRef[] = [];
  let token: string | undefined;
  for (const _page of Array(MAX_LINK_PAGES)) {
    const pageToken = token;
    const answer = await send(() => src.linkedPage(rfcId, pageToken, threadId));
    if (answer === NO_SUCH_MESSAGE && !pageToken) return [];
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new IncompleteAnswerError();
    const { messages = [], nextPageToken } = answer as { messages?: MessageRef[]; nextPageToken?: string };
    if (!Array.isArray(messages) || messages.some((m) => !m?.id || !m.threadId)) throw new IncompleteAnswerError();
    found.push(...messages);
    if (!nextPageToken) return found;
    token = nextPageToken;
  }
  throw new IncompleteAnswerError();
}

/** The messages of a thread answer, when none of them carries a closed label. */
export async function openMessages<T extends Labelled>(closed: ClosedLabels | undefined, messages: T[] | null | undefined): Promise<T[] | null | undefined> {
  if (closed && Array.isArray(messages) && (await closed.holds(messages))) throw new ClosedLabelError();
  return messages;
}

/** A ThreadSource over Gmail's REST API; `get` takes a path under /gmail/v1/users/me/. `closed`, `drops` and `reads`: the settings of the account. */
export function restThreadSource(get: RestGet, closed?: ClosedLabels, drops?: DropRules, reads?: readonly string[]): ThreadSource {
  const headerParams = SCREEN_HEADERS.map((h) => `metadataHeaders=${encodeURIComponent(h)}`).join("&");
  const thread = async (threadId: string, query: string, fields: string) =>
    openMessages(closed, (await get(`threads/${threadId}?${query}&fields=${encodeURIComponent(`messages(${closed ? "labelIds," : ""}${fields})`)}`)).messages as Array<RawMessage & Labelled> | undefined);
  return {
    closed,
    drops,
    reads,
    headers: async (threadId) => byMessage(await thread(threadId, `format=metadata&${headerParams}`, "id,internalDate,payload/headers"), headersOf),
    snippets: async (threadId) => byMessage(await thread(threadId, "format=minimal", "id,snippet"), (m) => m.snippet ?? ""),
    payloads: async (threadId) => byMessage(await thread(threadId, "format=full", "id,payload"), (m) => m.payload),
    async attachment(messageId, attachmentId) {
      return String((await get(`messages/${messageId}/attachments/${attachmentId}?fields=data`)).data ?? "");
    },
    async threadOf(messageId) {
      const m = await get(`messages/${messageId}?format=minimal&fields=${encodeURIComponent("id,threadId")}`);
      if (!m.threadId) throw new IncompleteAnswerError();
      return String(m.threadId);
    },
    async linkedPage(rfcId, pageToken) {
      const q = `q=${encodeURIComponent(`rfc822msgid:${rfcId}`)}&includeSpamTrash=true&maxResults=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
      try {
        return await get(`messages?${q}&fields=${encodeURIComponent(LINK_FIELDS)}`);
      } catch (e) {
        if (e instanceof IncompleteAnswerError && e.noContent) return NO_SUCH_MESSAGE;
        throw e;
      }
    },
  };
}

/** A Message-ID as the `exists` probe accepts it: `local@domain`, optional angle brackets, nothing that alters a query. */
export function probeMessageId(raw: string): string | null {
  const id = raw.trim().replace(/^<(.*)>$/, "$1");
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`|~-]+@[A-Za-z0-9.-]+$/.test(id) && !id.includes("..") ? id : null;
}
