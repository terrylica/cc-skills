/**
 * Private addresses: mail to, from or forwarded from a listed address is never shown to an agent.
 *
 * The owner keeps a private, local list of addresses whose mail only the owner reads. Every read
 * path in this plugin (the gmail CLI, gmail-draft.ts --reply-to, the lingering-drafts check and
 * audit, attribution-parse.ts --id, and the bot through the CLI) asks this module before it shows a
 * message, and decides from METADATA first: the headers below are fetched without a body or
 * snippet, and only a thread that passes has its snippets (and, for a direct read, its body)
 * fetched and scanned for a forwarded copy.
 *
 * A thread holding one such message is skipped whole.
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
 *   but what arrived before stays private. A cut-off address is judged by headers only: snippet and
 *   body scans for forwarded copies ignore it, since their dates are not the original's. A bad time
 *   refuses every read (exit 6), and versions before this rule refuse the line form too: update the
 *   plugin before adding such a line.
 *
 * THE REPLY LINE
 *   In a thread that involves a no-ai domain, a message is also private when any of its text parts
 *   (text/plain or text/html) quotes one of REPLY_LINES, the line the owner puts at the top of a
 *   reply in a NO AI conversation, even under a new subject. The parts are fetched (format=full) and
 *   decoded in memory only, after the header, reply-link and snippet checks passed, and never printed.
 *   The match ignores all whitespace, quote markers at line starts, HTML tags and case, so a mail
 *   client that breaks the line or puts "> " in front cannot defeat it. A thread that does not involve
 *   a no-ai domain never has its bodies fetched; a body fetch that fails makes the thread private.
 *
 * FAIL CLOSED AND REPLY LINKS
 *   With screening on, a message whose headers come back empty or malformed is private, and so is a
 *   thread with no messages. Gmail starts a new thread when a reply changes its subject, so a thread
 *   that passes is also checked through its In-Reply-To and References headers: each named
 *   Message-ID is looked up (`rfc822msgid:`), and a linked thread that is private by its headers
 *   makes this one private. One level deep (References carries the whole chain); more than
 *   MAX_REPLY_LINKS ids, or a lookup that fails, makes the thread private.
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

export class PrivateMessageError extends Error {
  readonly exitCode = PRIVATE_EXIT;
  constructor(readonly messageId: string) {
    super(`Refused: message ${messageId} is in a thread with a private address; only the owner reads it.`);
    this.name = "PrivateMessageError";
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

/** Every text/* part of a Gmail payload, decoded and joined, for the forwarded-copy scan. */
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
   * Each message's text parts (format=full), decoded and joined, for the reply-line rule; kept in memory, never printed.
   * Called only for threads that passed every other check and involve a no-ai domain. Missing: such threads are private.
   */
  bodies?(threadId: string): Promise<string[]>;
}

/** Whether a reply link from this thread leads to a thread that is private by its headers. */
async function linksArePrivate(src: ThreadSource, threadId: string, all: Header[][], list: PrivateAddresses): Promise<boolean> {
  const linked = [...new Set(all.flatMap((h) => referencedIds(h)))];
  if (linked.length === 0) return false;
  if (linked.length > MAX_REPLY_LINKS) return true;
  try {
    const others = new Set((await Promise.all(linked.map((id) => src.threadsOfMessageId(id)))).flat().filter((t) => t !== threadId));
    for (const other of others) {
      const h = await src.headers(other);
      if (h.length === 0 || h.some((m) => headersArePrivate(m, list))) return true;
    }
  } catch {
    // A reply link that cannot be followed cannot be cleared.
    return true;
  }
  return false;
}

/** Whether the thread holds any message to, from or forwarded from a listed address. */
export async function threadIsPrivate(src: ThreadSource, threadId: string, list: PrivateAddresses | null | undefined): Promise<boolean> {
  if (!screening(list)) return false;
  const all = await src.headers(threadId);
  if (all.length === 0 || all.some((h) => headersArePrivate(h, list))) return true;
  // Reply links before snippets, so no snippet of a reply to private mail is fetched.
  if (await linksArePrivate(src, threadId, all, list)) return true;
  if ((await src.snippets(threadId)).some((s) => textIsPrivate(s, list))) return true;
  const domains = list.noAiDomains ?? [];
  if (!domains.length || !all.some((h) => involvesNoAiDomain(h, domains))) return false;
  // The reply line, quoted part included: read into this process only, after every metadata check passed.
  if (!src.bodies) return true;
  try {
    return (await src.bodies(threadId)).some(bodyIsPrivate);
  } catch {
    return true;
  }
}

/** Screen many threads (each once, `concurrency` at a time). Returns the set of private thread ids. */
export async function privateThreads(
  src: ThreadSource,
  threadIds: Iterable<string>,
  list: PrivateAddresses | null | undefined,
  concurrency = 8,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!screening(list)) return out;
  const ids = [...new Set([...threadIds].filter(Boolean))];
  for (let i = 0; i < ids.length; i += concurrency) {
    const batch = ids.slice(i, i + concurrency);
    const flags = await Promise.all(batch.map((t) => threadIsPrivate(src, t, list)));
    batch.forEach((t, j) => {
      if (flags[j]) out.add(t);
    });
  }
  return out;
}

/** Refuse a direct read of `messageId` when its thread is private. Returns the thread id. */
export async function assertMessageNotPrivate(src: ThreadSource, messageId: string, list: PrivateAddresses | null | undefined): Promise<string | undefined> {
  if (!screening(list)) return undefined;
  const threadId = await src.threadOf(messageId);
  if (await threadIsPrivate(src, threadId, list)) throw new PrivateMessageError(messageId);
  return threadId;
}

/** The one line a list or search prints about what it left out: a count, never a subject or sender. */
export function withheldLine(count: number, noun = "message"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"} left out: to, from or forwarded from a private address (only the owner reads them).`;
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
      if (!Array.isArray(t.messages) || t.messages.length === 0) throw new Error("no messages");
      return t.messages.map((m) => payloadText(m.payload));
    },
    async threadOf(messageId) {
      const m = (await get(`messages/${messageId}?format=minimal&fields=${encodeURIComponent("id,threadId")}`)) as { threadId?: string };
      if (!m.threadId) throw new Error(`message ${messageId} has no thread id; cannot screen it, so it is not shown`);
      return m.threadId;
    },
    async threadsOfMessageId(rfcId) {
      const q = encodeURIComponent(`rfc822msgid:${rfcId}`);
      const r = (await get(`messages?q=${q}&includeSpamTrash=true&maxResults=10&fields=${encodeURIComponent("messages(id,threadId)")}`)) as {
        messages?: Array<{ threadId?: string }>;
      };
      return threadIdsOf(r.messages);
    },
  };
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
