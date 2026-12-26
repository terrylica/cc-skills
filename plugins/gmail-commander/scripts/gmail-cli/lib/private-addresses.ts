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
 *
 * MATCHING
 *   Case-insensitive. A listed address without `+` also matches its plus-addressed forms
 *   (`owner@example.com` matches `owner+news@example.com`); a listed address with `+` matches only
 *   itself. At gmail.com and googlemail.com, dots in the local part are ignored (Gmail ignores them).
 *   Addresses are found anywhere in a header value, display names included, after RFC 2047
 *   encoded-words are decoded, so `"owner@example.com via List" <list@example.org>` matches.
 *
 * This file imports only Node built-ins, so `gmail-draft.ts` and `lingering-drafts.ts` can import it
 * and still run with bare `bun`.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Exit code of a direct read (or reply) refused because the message is private. */
export const PRIVATE_EXIT = 5;
/** Exit code when the private-address file exists but cannot be read or parsed. */
export const PRIVATE_LIST_EXIT = 6;

export const PRIVATE_ADDRESSES_ENV = "GMAIL_PRIVATE_ADDRESSES_FILE";
export const DEFAULT_PRIVATE_ADDRESSES_FILE = join(homedir(), ".claude", "tools", "gmail-private-addresses.txt");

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
];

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
}

export interface PrivateAddresses {
  path: string;
  entries: Listed[];
}

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
const BARE_ADDRESS = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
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
  text.split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    if (!BARE_ADDRESS.test(line)) {
      throw new PrivateListError(`${path}: line ${i + 1} is not one bare email address; every read refuses until it is fixed`);
    }
    const norm = normalize(line);
    entries.push({ norm, tagged: norm.slice(0, norm.lastIndexOf("@")).includes("+") });
  });
  return { path, entries };
}

/**
 * Load the list. `null` when the file does not exist (screening off). Throws PrivateListError when
 * it exists but cannot be read or parsed.
 */
export function loadPrivateAddresses(path = privateAddressesPath()): PrivateAddresses | null {
  try {
    statSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new PrivateListError(`${path}: cannot be checked (${(e as NodeJS.ErrnoException).code ?? "error"}); every read refuses`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    throw new PrivateListError(`${path}: exists but cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); every read refuses`);
  }
  return parsePrivateAddresses(text, path);
}

/** Whether a list is in force and holds at least one address. */
export const screening = (list: PrivateAddresses | null | undefined): list is PrivateAddresses => !!list && list.entries.length > 0;

function addressIsPrivate(candidate: string, list: PrivateAddresses): boolean {
  const c = normalize(candidate);
  const at = c.lastIndexOf("@");
  const base = `${c.slice(0, at).split("+")[0]}${c.slice(at)}`;
  return list.entries.some((e) => e.norm === c || (!e.tagged && e.norm === base));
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
export function textIsPrivate(text: string | null | undefined, list: PrivateAddresses | null | undefined): boolean {
  if (!text || !screening(list)) return false;
  const decoded = decodeEncodedWords(text).replace(/&lt;|&gt;|&quot;|&#39;|&amp;/g, " ");
  return (decoded.match(ADDRESS_IN_TEXT) ?? []).some((a) => addressIsPrivate(a, list));
}

export interface Header {
  name?: string | null;
  value?: string | null;
}

const SCREENED = new Set(SCREEN_HEADERS.map((h) => h.toLowerCase()));

/** Whether one message's headers name a listed address in any screened header. */
export function headersArePrivate(headers: Header[] | null | undefined, list: PrivateAddresses | null | undefined): boolean {
  if (!headers || !screening(list)) return false;
  return headers.some((h) => SCREENED.has((h.name ?? "").toLowerCase()) && textIsPrivate(h.value, list));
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
}

/** Whether the thread holds any message to, from or forwarded from a listed address. */
export async function threadIsPrivate(src: ThreadSource, threadId: string, list: PrivateAddresses | null | undefined): Promise<boolean> {
  if (!screening(list)) return false;
  const all = await src.headers(threadId);
  if (all.some((h) => headersArePrivate(h, list))) return true;
  return (await src.snippets(threadId)).some((s) => textIsPrivate(s, list));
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
  type Msgs = { messages?: Array<{ snippet?: string; payload?: { headers?: Header[] } }> };
  return {
    async headers(threadId) {
      const t = (await get(`threads/${threadId}?format=metadata&${headerParams}&fields=${encodeURIComponent("messages(id,payload/headers)")}`)) as Msgs;
      return (t.messages ?? []).map((m) => m.payload?.headers ?? []);
    },
    async snippets(threadId) {
      const t = (await get(`threads/${threadId}?format=minimal&fields=${encodeURIComponent("messages(id,snippet)")}`)) as Msgs;
      return (t.messages ?? []).map((m) => m.snippet ?? "");
    },
    async threadOf(messageId) {
      const m = (await get(`messages/${messageId}?format=minimal&fields=${encodeURIComponent("id,threadId")}`)) as { threadId?: string };
      if (!m.threadId) throw new Error(`message ${messageId} has no thread id; cannot screen it, so it is not shown`);
      return m.threadId;
    },
  };
}
