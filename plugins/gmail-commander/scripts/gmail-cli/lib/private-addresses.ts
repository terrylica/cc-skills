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
 *                   line, a forwarded copy, a signature) and for the reply line
 * The first private result ends it, so no text of a thread is fetched that its headers already hide.
 * One message that names a listed address anywhere hides the whole thread (owner, 2026-12-28).
 *
 * THIS IS A RULE IN THE TOOL, NOT A LOCK. The OAuth token can read every message; this module only
 * makes the plugin's own tools refuse. Anything that calls the Gmail API another way is not stopped
 * by it.
 *
 * THE FILE
 *   ~/.claude/tools/gmail-private-addresses.txt, or the path in GMAIL_PRIVATE_ADDRESSES_FILE (for
 *   tests only). One address per line, bare (`owner@example.com`, not `Name <owner@example.com>`).
 *   Blank lines and lines starting with `#` are ignored; case does not matter.
 *     - absent              → no screening; every tool behaves as before
 *     - present, readable   → screening on (a file with no addresses screens nothing)
 *     - present, unreadable or a line that is not one address → every read refuses (exit 6)
 *   A line `no-ai-domain example.com` (case-insensitive, one domain per line) names a company domain
 *   for the NO AI rule below. Versions before this rule reject that line and so refuse every read
 *   (exit 6): an old install fails closed instead of showing such mail. A domain line alone turns
 *   screening on.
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
 *   encoded-words are decoded, so `"owner@example.com via List" <list@example.org>` matches.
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
 *   ordinary threads that `read` showed (2026-12-28). An empty or shorter answer about the message or a
 *   thread itself is different: something is missing, so the thread is unchecked.
 *
 * This file imports only Node built-ins, so `gmail-draft.ts` and `lingering-drafts.ts` can import it
 * and still run with bare `bun`.
 */

import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Exit code of a direct read (or reply) refused because the message is private. */
export const PRIVATE_EXIT = 5;
/** Exit code when the private-address file exists but cannot be read or parsed. */
export const PRIVATE_LIST_EXIT = 6;
/** Exit code of a direct read (or reply) refused because its thread could not be checked. */
export const UNCHECKED_EXIT = 7;

export const PRIVATE_ADDRESSES_ENV = "GMAIL_PRIVATE_ADDRESSES_FILE";
export const DEFAULT_PRIVATE_ADDRESSES_FILE = join(homedir(), ".claude", "tools", "gmail-private-addresses.txt");
/** Added to the list's full path: the file that names the lines the list must hold. */
export const REQUIRED_SUFFIX = ".required";

export function privateAddressesPath(): string {
  return process.env[PRIVATE_ADDRESSES_ENV] || DEFAULT_PRIVATE_ADDRESSES_FILE;
}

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
  // Reply links, followed to the thread they answer (never scanned for addresses).
  "In-Reply-To",
  "References",
];

/** Reply-link headers: fetched with the screened headers, used only to find the thread a reply answers. */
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

/** The check that decided about a thread, in the order they run. */
export type ThreadRule = "headers" | "links" | "snippets" | "text" | "reply line";

export class PrivateMessageError extends Error {
  readonly exitCode = PRIVATE_EXIT;
  constructor(
    readonly messageId: string,
    /** The kind of rule that decided, for tests and callers; never printed. */
    readonly rule: ThreadRule,
  ) {
    super(`Refused: message ${messageId} is in a thread with a private address; only the owner reads it.`);
    this.name = "PrivateMessageError";
  }
}

/** The thread could not be checked, so it is not shown. Says only the HTTP status, never what was asked. */
export class UncheckedThreadError extends Error {
  readonly exitCode = UNCHECKED_EXIT;
  constructor(readonly messageId: string, cause: unknown) {
    const { status } = failureOf(cause);
    super(
      `Not shown: message ${messageId} could not be checked for private addresses (${status ? `Gmail answered HTTP ${status}` : "a request to Gmail failed"}). ` +
        `This does not say that it is private. Try again in a minute.`,
    );
    this.name = "UncheckedThreadError";
  }
}

interface Listed {
  /** Normalized full address. */
  norm: string;
  /** Whether the listed local part carries a +tag (then only an exact match counts). */
  tagged: boolean;
  /** Epoch ms: when set, the address is private only for mail Gmail received before this time. */
  before?: number;
}

export interface PrivateAddresses {
  path: string;
  entries: Listed[];
  /** Company domains for the NO AI rule, lowercased, without a leading dot. */
  noAiDomains?: string[];
}

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
const BARE_ADDRESS = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
const NO_AI_DOMAIN_LINE = /^no-ai-domain(?:\s+(.*))?$/i;
const BEFORE_LINE = /^(\S+)\s+before\s+(\S+)$/i;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ADDRESS_IN_TEXT = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

function normalize(address: string): string {
  const a = address.trim().toLowerCase().replace(/\.+$/, "");
  const at = a.lastIndexOf("@");
  if (at < 1) return a;
  let local = a.slice(0, at);
  let domain = a.slice(at + 1);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** Parse the file's text. Throws PrivateListError naming the line number (never the line). */
export function parsePrivateAddresses(text: string, path = "(text)"): PrivateAddresses {
  const entries: Listed[] = [];
  const noAiDomains: string[] = [];
  text.split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const domainLine = NO_AI_DOMAIN_LINE.exec(line);
    if (domainLine) {
      const domain = (domainLine[1] ?? "").trim().toLowerCase().replace(/\.$/, "");
      if (!DOMAIN.test(domain)) {
        throw new PrivateListError(`${path}: line ${i + 1} is not one domain after no-ai-domain; every read refuses until it is fixed`);
      }
      if (!noAiDomains.includes(domain)) noAiDomains.push(domain);
      return;
    }
    const cut = BEFORE_LINE.exec(line);
    const address = cut ? cut[1]! : line;
    let before: number | undefined;
    if (cut) {
      before = Date.parse(cut[2]!);
      if (!UTC_TIME.test(cut[2]!) || !Number.isFinite(before)) {
        throw new PrivateListError(`${path}: line ${i + 1} has a cut-off that is not an ISO-8601 UTC time; every read refuses until it is fixed`);
      }
    }
    if (!BARE_ADDRESS.test(address)) {
      throw new PrivateListError(`${path}: line ${i + 1} is not one bare email address; every read refuses until it is fixed`);
    }
    const norm = normalize(address);
    entries.push({ norm, tagged: norm.slice(0, norm.lastIndexOf("@")).includes("+"), ...(before !== undefined ? { before } : {}) });
  });
  return { path, entries, noAiDomains };
}

const errorCode = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "error";

/** The lines of a file that say something, with their line numbers, ready to compare. */
function comparableLines(text: string): Array<{ line: string; at: number }> {
  return text
    .split(/\r\n|\r|\n/)
    .map((raw, i) => ({ line: raw.trim().replace(/\s+/g, " ").toLowerCase(), at: i + 1 }))
    .filter(({ line }) => line && !line.startsWith("#"));
}

/** The lines the list at `path` must hold, or `null` when no required-lines file stands beside it. */
function loadRequiredLines(path: string): Array<{ line: string; at: number }> | null {
  const file = `${path}${REQUIRED_SUFFIX}`;
  let text: string;
  try {
    lstatSync(file); // not statSync: a dangling link is a file that is there and cannot be read
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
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

/**
 * Load the list. `null` when the file does not exist (screening off). Throws PrivateListError when
 * it exists but cannot be read or parsed, and when a required-lines file stands beside it and the
 * list is missing or lacks one of those lines (named by its line number, never by its text).
 */
export function loadPrivateAddresses(path = privateAddressesPath()): PrivateAddresses | null {
  const required = loadRequiredLines(path);
  try {
    statSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      if (!required) return null;
      throw new PrivateListError(`${path}: does not exist, but ${path}${REQUIRED_SUFFIX} says it must; every read refuses until it is back`);
    }
    throw new PrivateListError(`${path}: cannot be checked (${(e as NodeJS.ErrnoException).code ?? "error"}); every read refuses`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    throw new PrivateListError(`${path}: exists but cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); every read refuses`);
  }
  const list = parsePrivateAddresses(text, path);
  if (required) {
    const held = new Set(comparableLines(text).map(({ line }) => line));
    const missing = required.find(({ line }) => !held.has(line));
    if (missing) {
      throw new PrivateListError(`${path}: lacks the line that line ${missing.at} of ${path}${REQUIRED_SUFFIX} requires; every read refuses until it is back`);
    }
  }
  return list;
}

/** Whether a list is in force and holds at least one address. */
export const screening = (list: PrivateAddresses | null | undefined): list is PrivateAddresses =>
  !!list && (list.entries.length > 0 || (list.noAiDomains?.length ?? 0) > 0);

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
  const s = subject.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return UNREAD_SUBJECT.test(s) || NO_AI.test(s);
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
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _charset: string, enc: string, data: string) => {
    try {
      if (enc.toUpperCase() === "B") return Buffer.from(data, "base64").toString("utf-8");
      const bytes = data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
      return Buffer.from(bytes, "latin1").toString("utf-8");
    } catch {
      return data;
    }
  });
}

/** Whether any address written anywhere in the text (headers, snippet, body) is on the list. */
export function textIsPrivate(text: string | null | undefined, list: PrivateAddresses | null | undefined, received?: number): boolean {
  if (!text || !screening(list)) return false;
  const decoded = decodeEncodedWords(text).replace(/&lt;|&gt;|&quot;|&#39;|&amp;/g, " ");
  return (decoded.match(ADDRESS_IN_TEXT) ?? []).some((a) => addressIsPrivate(a, list, received));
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
const squash = (s: string) => s.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/(^|\n)[\s>]+/g, "\n").replace(/\s+/g, "").toLowerCase();
const LINE_KEYS = REPLY_LINES.map(squash);

/** Whether a message text (plain, or HTML) quotes the reply line. Decided in this process; nothing is printed. */
export function bodyIsPrivate(text: string | undefined | null): boolean {
  if (!text) return false;
  const plain = text.replace(/<br\s*\/?>|<\/(p|div|blockquote|li)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&gt;/gi, ">").replace(/&lt;/gi, "<").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&");
  const flat = squash(plain);
  return LINE_KEYS.some((k) => flat.includes(k));
}

export interface Header {
  name?: string | null;
  value?: string | null;
}

const LINKS = new Set(LINK_HEADERS.map((h) => h.toLowerCase()));
/** Headers scanned for a listed address: every screened header except the reply links. */
const SCREENED = new Set(SCREEN_HEADERS.map((h) => h.toLowerCase()).filter((h) => !LINKS.has(h)));
/** Headers that say who a message involves, for the NO AI domain condition: SCREENED without Subject. */
const ADDRESS_HEADERS = new Set([...SCREENED].filter((h) => h !== "subject"));

function involvesNoAiDomain(headers: Header[], domains: string[]): boolean {
  return headers.some((h) => {
    if (!ADDRESS_HEADERS.has((h.name ?? "").toLowerCase())) return false;
    const found = decodeEncodedWords(h.value ?? "").match(ADDRESS_IN_TEXT) ?? [];
    return found.some((a) => {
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
  const received = receivedAt(headers);
  if (headers.some((h) => SCREENED.has(h.name!.toLowerCase()) && textIsPrivate(h.value, list, received))) return true;
  const domains = list.noAiDomains ?? [];
  if (!domains.length || !involvesNoAiDomain(headers, domains)) return false;
  return headers.some((h) => h.name!.toLowerCase() === "subject" && subjectIsPrivate(decodeEncodedWords(h.value!)));
}

/** Every text/* part of a Gmail payload, decoded and joined, for the text checks. */
export function payloadText(payload: unknown): string {
  const out: string[] = [];
  const walk = (p: { mimeType?: string | null; body?: { data?: string | null } | null; parts?: unknown[] | null } | null | undefined): void => {
    if (!p) return;
    if (p.mimeType?.startsWith("text/") && p.body?.data) out.push(Buffer.from(p.body.data, "base64url").toString("utf-8"));
    for (const c of p.parts ?? []) walk(c as typeof p);
  };
  walk(payload as Parameters<typeof walk>[0]);
  return out.join("\n");
}

/** The text of each message of a thread. A message without a payload was not delivered, so it cannot be checked. */
export function messageTexts(messages: Array<{ payload?: unknown }> | null | undefined): string[] {
  if (!messages?.length || messages.some((m) => !m.payload)) throw new EmptyAnswerError();
  return messages.map((m) => payloadText(m.payload));
}

/**
 * How a caller reaches Gmail for screening. Two adapters exist: `restThreadSource` here (for the raw
 * REST scripts) and `clientThreadSource` in gmail.ts (for the googleapis client).
 */
export interface ThreadSource {
  /** Each message's screened headers, fetched with format=metadata and no snippet. */
  headers(threadId: string): Promise<Header[][]>;
  /** Each message's snippet; called only after the headers passed. */
  snippets(threadId: string): Promise<string[]>;
  /** The thread a message belongs to (format=minimal, id and threadId only). */
  threadOf(messageId: string): Promise<string>;
  /** The threads holding messages whose Message-ID header is `rfcId` (search `rfc822msgid:`, ids only, Spam and Trash included). */
  threadsOfMessageId(rfcId: string): Promise<string[]>;
  /**
   * Each message's text parts (format=full), decoded and joined; kept in memory, never printed. Called once,
   * and only for threads that passed every other check and need it. Missing: such threads are unchecked.
   */
  bodies?(threadId: string): Promise<string[]>;
}

// ── reaching Gmail for the check: one retry rule and one request limit for every path ──────────────

/** At most this many screening requests run at the same time in one run. */
export const MAX_SCREEN_REQUESTS = 8;
/** A screening request is sent at most this many times. */
export const MAX_ATTEMPTS = 4;
/** No retry starts later than this after the first failure of a run, however many threads it checks. */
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

/** A 2xx answer with nothing in it. Only a reply-link lookup may be empty; anywhere else something is missing. */
export class EmptyAnswerError extends Error {
  constructor() {
    super("Gmail answered without content");
    this.name = "EmptyAnswerError";
  }
}

/** The JSON of a REST answer that is ok. Gmail sends 204 and no body when a `fields` mask leaves nothing to say. */
export async function gmailJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text.trim()) throw new EmptyAnswerError();
  return JSON.parse(text) as Record<string, unknown>;
}

const RATE_LIMIT_REASON = /rateLimitExceeded/i;

/** The error for a REST response that is not ok. `text` is its body. */
export function gmailHttpError(message: string, res: { status: number; headers: Headers }, text: string): GmailHttpError {
  return new GmailHttpError(message, res.status, res.headers.get("retry-after"), RATE_LIMIT_REASON.test(text));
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

type Send = <T>(request: () => Promise<T>) => Promise<T>;

/** One run's sender: `slots` requests at a time, each retried by the rule above. A waiting retry keeps its slot. */
function sender(slots = MAX_SCREEN_REQUESTS): Send {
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
 * nobody knows whether the thread is private: it is refused too, but never called private.
 */
export type ThreadVerdict = { state: "clear" } | { state: "private"; rule: ThreadRule } | { state: "unchecked"; rule: ThreadRule; cause: unknown };

const CLEAR: ThreadVerdict = { state: "clear" };
const hiddenBy = (rule: ThreadRule): ThreadVerdict => ({ state: "private", rule });

/** Whether a reply link from this thread leads to a thread that is private by its headers. */
async function linksVerdict(src: ThreadSource, threadId: string, all: Header[][], list: PrivateAddresses, send: Send): Promise<ThreadVerdict> {
  const linked = [...new Set(all.flatMap((h) => referencedIds(h)))];
  if (linked.length === 0) return CLEAR;
  if (linked.length > MAX_REPLY_LINKS) return hiddenBy("links");
  // A reply link that cannot be followed cannot be cleared; a private one found beside it still decides.
  const failed: unknown[] = [];
  const found = await Promise.all(linked.map((id) => send(() => src.threadsOfMessageId(id)).catch((e: unknown) => (failed.push(e), []))));
  for (const other of new Set(found.flat().filter((t) => t !== threadId))) {
    try {
      const h = await send(() => src.headers(other));
      if (h.length === 0) throw new EmptyAnswerError();
      if (h.some((m) => headersArePrivate(m, list))) return hiddenBy("links");
    } catch (e) {
      failed.push(e);
    }
  }
  return failed.length > 0 ? { state: "unchecked", rule: "links", cause: failed[0] } : CLEAR;
}

/**
 * THE decision for one thread; every path in the plugin gets its answer here. The cheap checks come
 * first, a later one is asked only when the earlier ones passed, and the first private result ends it.
 * The answer names the kind of rule that decided, never an address, a subject or a text.
 */
async function threadVerdict(src: ThreadSource, threadId: string, list: PrivateAddresses, send: Send): Promise<ThreadVerdict> {
  let rule: ThreadRule = "headers";
  try {
    const all = await send(() => src.headers(threadId));
    if (all.length === 0) throw new EmptyAnswerError();
    if (all.some((h) => headersArePrivate(h, list))) return hiddenBy(rule);
    // Every message must be in the later answers too, or part of the thread was not checked.
    const whole = (texts: string[]): string[] => {
      if (texts.length < all.length) throw new EmptyAnswerError();
      return texts;
    };
    // Reply links before snippets, so no snippet of a reply to private mail is fetched.
    const links = await linksVerdict(src, threadId, all, list, send);
    if (links.state !== "clear") return links;
    rule = "snippets";
    if (whole(await send(() => src.snippets(threadId))).some((s) => textIsPrivate(s, list))) return hiddenBy(rule);
    // The text of every message, fetched once for both rules that need it, and only when one of them does:
    // an address without a cut-off, or the reply line in a thread that involves a no-ai domain.
    const domains = list.noAiDomains ?? [];
    const replyLine = domains.length > 0 && all.some((h) => involvesNoAiDomain(h, domains));
    if (!replyLine && list.entries.every((e) => e.before !== undefined)) return CLEAR;
    rule = "text";
    if (!src.bodies) throw new Error("this source cannot read bodies");
    const texts = whole(await send(() => src.bodies!(threadId)));
    if (texts.some((t) => textIsPrivate(t, list))) return hiddenBy(rule);
    return replyLine && texts.some(bodyIsPrivate) ? hiddenBy("reply line") : CLEAR;
  } catch (cause) {
    return { state: "unchecked", rule, cause };
  }
}

export interface ScreenedThreads {
  /** Private threads, each with the kind of rule that decided. */
  private: Map<string, ThreadRule>;
  /** Threads that could not be checked: never shown, and never reported as private. */
  unchecked: Map<string, Extract<ThreadVerdict, { state: "unchecked" }>>;
}

/** Screen many threads, each once. A thread in neither result may be shown. */
export async function screenThreads(
  src: ThreadSource,
  threadIds: Iterable<string>,
  list: PrivateAddresses | null | undefined,
  concurrency = MAX_SCREEN_REQUESTS,
): Promise<ScreenedThreads> {
  const out: ScreenedThreads = { private: new Map(), unchecked: new Map() };
  if (!screening(list)) return out;
  const send = sender(concurrency);
  await Promise.all(
    [...new Set([...threadIds].filter(Boolean))].map(async (t) => {
      const v = await threadVerdict(src, t, list, send);
      if (v.state === "private") out.private.set(t, v.rule);
      else if (v.state === "unchecked") out.unchecked.set(t, v);
    }),
  );
  return out;
}

/** The private ones among these threads, for a tool that compares or deletes: any thread that could not be checked stops it. */
export async function privateThreadsOrThrow(src: ThreadSource, threadIds: Iterable<string>, list: PrivateAddresses | null | undefined): Promise<Set<string>> {
  const s = await screenThreads(src, threadIds, list);
  if (s.unchecked.size > 0) throw new Error(uncheckedLine(s.unchecked.size, "draft thread"));
  return new Set(s.private.keys());
}

/**
 * The threads to leave out, as one set. Kept for callers outside this plugin (a digest), which know no
 * third answer: a failed link or body lookup and an empty answer count as private, any other failure throws.
 */
export async function privateThreads(
  src: ThreadSource,
  threadIds: Iterable<string>,
  list: PrivateAddresses | null | undefined,
  concurrency = MAX_SCREEN_REQUESTS,
): Promise<Set<string>> {
  const s = await screenThreads(src, threadIds, list, concurrency);
  const hidden = new Set(s.private.keys());
  for (const [t, v] of s.unchecked) {
    if ((v.rule === "headers" || v.rule === "snippets") && !(v.cause instanceof EmptyAnswerError)) throw v.cause;
    hidden.add(t);
  }
  return hidden;
}

/**
 * Refuse a direct read of `messageId` unless its thread is clear. Returns the thread id. Throws
 * PrivateMessageError when the thread is private and UncheckedThreadError when that is not known.
 */
export async function assertMessageNotPrivate(src: ThreadSource, messageId: string, list: PrivateAddresses | null | undefined): Promise<string | undefined> {
  if (!screening(list)) return undefined;
  const send = sender();
  let threadId: string;
  try {
    threadId = await send(() => src.threadOf(messageId));
  } catch (e) {
    // A lasting refusal by Gmail (no such message, no access) says more as it is; nothing has been read either way.
    const { status, transient } = failureOf(e);
    throw status === undefined || transient ? new UncheckedThreadError(messageId, e) : e;
  }
  const v = await threadVerdict(src, threadId, list, send);
  if (v.state === "private") throw new PrivateMessageError(messageId, v.rule);
  if (v.state === "unchecked") throw new UncheckedThreadError(messageId, v.cause);
  return threadId;
}

/** The one line about threads that could not be checked: a count, and no claim that they are private. */
export function uncheckedLine(count: number, noun = "message"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: could not be checked for private addresses, because Gmail did not answer every check. Try again in a minute.`;
}

/** The one line a list or search prints about what it left out: a count, never a subject or sender. */
export function withheldLine(count: number, noun = "message"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: in a conversation that involves a private address (only the owner reads them).`;
}

type RestGet = (path: string) => Promise<Record<string, unknown>>;

/** A ThreadSource over Gmail's REST API; `get` takes a path under /gmail/v1/users/me/. */
export function restThreadSource(get: RestGet): ThreadSource {
  const headerParams = SCREEN_HEADERS.map((h) => `metadataHeaders=${encodeURIComponent(h)}`).join("&");
  type Msgs = { messages?: Array<{ snippet?: string; internalDate?: string; payload?: { headers?: Header[] } }> };
  return {
    async headers(threadId) {
      const t = (await get(`threads/${threadId}?format=metadata&${headerParams}&fields=${encodeURIComponent("messages(id,internalDate,payload/headers)")}`)) as Msgs;
      return (t.messages ?? []).map((m) => (m.payload?.headers?.length ? withInternalDate(m.payload.headers, m.internalDate) : []));
    },
    async snippets(threadId) {
      const t = (await get(`threads/${threadId}?format=minimal&fields=${encodeURIComponent("messages(id,snippet)")}`)) as Msgs;
      return (t.messages ?? []).map((m) => m.snippet ?? "");
    },
    async bodies(threadId) {
      const t = (await get(`threads/${threadId}?format=full&fields=${encodeURIComponent("messages(id,payload)")}`)) as { messages?: Array<{ payload?: unknown }> };
      return messageTexts(t.messages);
    },
    async threadOf(messageId) {
      const m = (await get(`messages/${messageId}?format=minimal&fields=${encodeURIComponent("id,threadId")}`)) as { threadId?: string };
      if (!m.threadId) throw new Error(`message ${messageId} has no thread id; cannot screen it, so it is not shown`);
      return m.threadId;
    },
    async threadsOfMessageId(rfcId) {
      const q = encodeURIComponent(`rfc822msgid:${rfcId}`);
      try {
        return linkedThreadIds(await get(`messages?q=${q}&includeSpamTrash=true&maxResults=10&fields=${encodeURIComponent("messages(id,threadId)")}`));
      } catch (e) {
        if (e instanceof EmptyAnswerError) return [];
        throw e;
      }
    },
  };
}

/**
 * The threads a reply-link lookup found. No content (Gmail's 204) means that this mailbox does not hold
 * the message, which is common and hides nothing; an answer that cannot be read fails the lookup.
 */
export function linkedThreadIds(answer: unknown): string[] {
  if (answer === undefined || answer === null || answer === "") return [];
  if (typeof answer !== "object") throw new Error("malformed message list; cannot follow the reply link");
  return threadIdsOf((answer as { messages?: Array<{ threadId?: string | null }> }).messages);
}

/** Thread ids of a message list; a message without one cannot be screened, so the lookup fails. */
export function threadIdsOf(messages: Array<{ threadId?: string | null }> | null | undefined): string[] {
  if (messages != null && !Array.isArray(messages)) throw new Error("malformed message list; cannot follow the reply link");
  return (messages ?? []).map((m) => {
    if (!m?.threadId) throw new Error("a linked message has no thread id; cannot follow the reply link");
    return m.threadId;
  });
}

/** A Message-ID as the `exists` probe accepts it: `local@domain`, optional angle brackets, nothing that alters a query. */
export function probeMessageId(raw: string): string | null {
  const id = raw.trim().replace(/^<(.*)>$/, "$1");
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`|~-]+@[A-Za-z0-9.-]+$/.test(id) && !id.includes("..") ? id : null;
}
