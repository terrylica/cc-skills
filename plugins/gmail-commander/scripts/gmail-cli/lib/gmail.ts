/**
 * Gmail API client wrapper — read-side core (list / search / read / export).
 *
 * Split history (task #27 v1.7 polish):
 *   - Inline image *download* lives in `gmail-images.ts` (heavyweight
 *     fetch-to-disk path). The light `extractInlineImages` summary helper
 *     stays here because `formatMessage` calls it on every read to
 *     populate `Email.inlineImages`.
 *   - Draft create / list / update / delete + the multipart/mixed MIME
 *     builder live in `gmail-drafts.ts`.
 *
 * Public re-exports of all three modules live in `lib/index.ts`.
 *
 * Uses @googleapis/gmail for lighter dependency footprint.
 */

import { writeFile } from "node:fs/promises";

import { gmail } from "../vendor/googleapis-gmail.js";
import type { gmail_v1 } from "@googleapis/gmail";
import { ClosedLabels } from "./closed-labels.ts";
import { checkOutgoing, guardedGmail, shownOf, type Rest, type ShownEnvelope } from "./sender-rules.ts";
import { DropRules, withDropHeaders } from "./drop-rules.ts";
import { getAuthClient, type AuthClientOptions } from "./auth.ts";
import { getOpUuid, useSignIn } from "./config.ts";
import { RouteCannotError, mailboxOf, openMcpMailbox } from "./google-mcp.ts";
import { closedLabelsOf, dropsOf, readsOf, routeOf, signInOf } from "./route.ts";
import {
  DropUncheckedError,
  IncompleteAnswerError,
  LINK_FIELDS,
  NO_SUCH_MESSAGE,
  SCREEN_HEADERS,
  UncheckedThreadError,
  PrivateMessageError,
  READER_LINE,
  ReaderError,
  forReader,
  assertMessageNotPrivate,
  assertStillOpen,
  byMessage,
  headersOf,
  loadPrivateAddresses,
  notShown,
  openMessages,
  probeMessageId,
  rulesFor,
  screenItems,
  screening,
  uncheckedLine,
  LASTING,
  hiddenLine,
  withheldLine,
  type PrivateAddresses,
  type ThreadSource,
} from "./private-addresses.ts";
import type { Attachment, Email, InlineImage, ListOptions, SearchOptions, ExportOptions } from "./types.ts";

/** The client's own retries are off for the screen: private-addresses.ts retries, by one rule for every path. */
const ONE_TRY = { retry: false };

/** The closed labels of an account on the direct route, by its client; one for a run, so that the labels are asked for once. */
const CLOSED = new WeakMap<object, ClosedLabels>();
export function closeLabels(client: gmail_v1.Gmail, names: readonly string[]): gmail_v1.Gmail {
  if (names.length === 0) return client;
  const all = async () => ((await client.users.labels.list({ userId: "me", fields: "labels(id,name)" }, ONE_TRY)).data.labels ?? []).map(({ id, name }) => ({ id, name }));
  const sent = async () => {
    const [m] = (await client.users.messages.list({ userId: "me", labelIds: ["SENT"], includeSpamTrash: true, maxResults: 1, fields: "messages(id)" }, ONE_TRY)).data.messages ?? [];
    return m?.id ? [(await client.users.messages.get({ userId: "me", id: m.id, format: "minimal", fields: "id,labelIds" }, ONE_TRY)).data] : [];
  };
  CLOSED.set(client, new ClosedLabels(names, { all, sent }));
  return client;
}

/** The drop rules of an account on the direct route, by its client. */
const DROPS = new WeakMap<object, DropRules>();
/** The addresses of a reader on the direct route, by its client. */
const READS = new WeakMap<object, readonly string[]>();

/**
 * A ThreadSource over the googleapis client, for the private-address screen. The header call asks
 * for format=metadata with only the screened headers and, through `fields`, no snippet, so a
 * private message's snippet never reaches this process.
 */
export function clientThreadSource(client: gmail_v1.Gmail): ThreadSource {
  const closed = CLOSED.get(client);
  const thread = async (id: string, format: string, fields: string, more: { metadataHeaders?: string[] } = {}) =>
    openMessages(closed, (await client.users.threads.get({ userId: "me", id, format, fields: `messages(${closed ? "labelIds," : ""}${fields})`, ...more }, ONE_TRY)).data.messages);
  return {
    closed,
    drops: DROPS.get(client),
    reads: READS.get(client),
    headers: async (id) => byMessage(await thread(id, "metadata", "id,internalDate,payload/headers", { metadataHeaders: SCREEN_HEADERS }), headersOf),
    snippets: async (id) => byMessage(await thread(id, "minimal", "id,snippet"), (m) => m.snippet ?? ""),
    payloads: async (id) => byMessage(await thread(id, "full", "id,payload"), (m) => m.payload),
    async attachment(messageId, id) {
      return (await client.users.messages.attachments.get({ userId: "me", messageId, id, fields: "data" }, ONE_TRY)).data.data ?? "";
    },
    async threadOf(id) {
      const { threadId } = (await client.users.messages.get({ userId: "me", id, format: "minimal", fields: "id,threadId" }, ONE_TRY)).data;
      if (!threadId) throw new IncompleteAnswerError();
      return threadId;
    },
    async linkedPage(rfcId, pageToken) {
      const res = await client.users.messages.list(
        { userId: "me", q: `rfc822msgid:${rfcId}`, includeSpamTrash: true, maxResults: 100, fields: LINK_FIELDS, ...(pageToken ? { pageToken } : {}) },
        ONE_TRY,
      );
      return res.status === 204 ? NO_SUCH_MESSAGE : res.data;
    },
  };
}

/** The check's way to Gmail for a client: the MCP mailbox behind it, or the Google client itself. */
export const threadSourceOf = (client: gmail_v1.Gmail): ThreadSource => mailboxOf(client)?.source ?? clientThreadSource(client);

/** Labels the `exists` probe may name: these system labels, plus user labels the caller allows by exact name. */
export const PROBE_SYSTEM_LABELS = ["INBOX", "SPAM", "TRASH", "SENT"];

export class ProbeUsageError extends Error {
  readonly exitCode = 2;
}

export interface ExistsResult {
  messageId: string;
  found: number;
  labels: string[];
}

/**
 * Whether messages with this RFC 822 Message-ID exist, and which allowed labels they carry. For
 * tests of real mail delivery: it bypasses the private-address screen on purpose, because the caller
 * names one Message-ID (real ones are not guessable) and it never fetches or prints a subject,
 * sender, snippet or body, only ids and label ids.
 */
export async function messageExists(client: gmail_v1.Gmail, rawId: string, allowLabels: string[] = []): Promise<ExistsResult> {
  if (threadSourceOf(client).reads) throw new ReaderError("A reader cannot ask whether a message exists, because the answer would tell about other mail.");
  const messageId = probeMessageId(rawId);
  if (!messageId) throw new ProbeUsageError("exists: --message-id must look like local@domain (angle brackets optional)");
  if (mailboxOf(client)) throw new RouteCannotError("tell whether a message was delivered", "It never shows Spam, so its answer would mislead. Look in Gmail.");
  const res = await client.users.messages.list({
    userId: "me",
    q: `rfc822msgid:${messageId}`,
    includeSpamTrash: true,
    maxResults: 10,
    fields: "messages(id,threadId)",
  });
  const refs = (res.data.messages ?? []).filter((m) => m.id);
  const labelIds = new Set<string>();
  for (const ref of refs) {
    const m = await client.users.messages.get({ userId: "me", id: ref.id!, format: "minimal", fields: "id,labelIds" });
    for (const l of m.data.labelIds ?? []) labelIds.add(l);
  }
  const names = new Set<string>(PROBE_SYSTEM_LABELS.filter((l) => labelIds.has(l)));
  if (allowLabels.length && labelIds.size) {
    const all = await client.users.labels.list({ userId: "me", fields: "labels(id,name)" });
    for (const l of all.data.labels ?? []) {
      if (l.id && l.name && labelIds.has(l.id) && allowLabels.includes(l.name)) names.add(l.name);
    }
  }
  return { messageId, found: refs.length, labels: [...names].sort() };
}

/** Default report of what a list left out (`unchecked` without those in `lasting`, which trying again does not change): one count line on stderr per reason, never a subject or sender. */
export function reportWithheld(count: number, unchecked = 0, noun = "message", hidden = 0, closed = false, lasting = { files: 0, approval: 0, parent: 0 }): void {
  if (count > 0) console.error(withheldLine(count, closed ? "conversation" : noun, closed));
  const counts = { passing: unchecked, ...lasting };
  for (const cause of ["passing", ...LASTING] as const) if (counts[cause] > 0) console.error(uncheckedLine(counts[cause], noun, cause));
  if (hidden > 0) console.error(hiddenLine(hidden, noun));
}

/** What trying again does not change, by cause: found now, or by an earlier check. */
export const lastingOf = (s: { files: number; approval: number; parent: number; unseen: number }) => ({ files: s.files + s.unseen, approval: s.approval, parent: s.parent });
export const passingOf = (unchecked: number, s: { files: number; approval: number; parent: number }) => unchecked - s.files - s.approval - s.parent;
const report = (options: Pick<ListOptions, "onWithheld">, s: Awaited<ReturnType<typeof screenItems>>, src: ThreadSource) =>
  src.reads ? console.error(READER_LINE) : options.onWithheld ? options.onWithheld(s.withheld, s.unchecked, s.hidden) : reportWithheld(s.withheld, passingOf(s.unchecked, s), "message", s.hidden - s.unseen, !!src.closed, lastingOf(s));

/**
 * The parts of a list that were asked for after the check, without the conversations in which one of them may not be
 * shown after all (notShown). `left` is told how many those are, counted as screenItems does. A message that the drop
 * rules leave out goes alone, and those rules count it.
 */
export async function stillOpen<T>(src: ThreadSource, items: T[], messageOf: (item: T) => gmail_v1.Schema$Message | null | undefined, left: { withheld: number; unchecked: number }, list: PrivateAddresses | null): Promise<T[]> {
  const why = await notShown(src, items.map(messageOf), list);
  if (!why.some(Boolean)) return items;
  const threadOf = (item: T) => messageOf(item)?.threadId;
  const alone = why.map((w) => (w instanceof PrivateMessageError && w.rule === "drop" ? "dropped" : w instanceof DropUncheckedError ? "unchecked" : undefined));
  const closed = new Set(items.filter((_, i) => !alone[i] && why[i] instanceof PrivateMessageError).map(threadOf));
  const unchecked = new Set(items.filter((item, i) => why[i] && !alone[i] && !closed.has(threadOf(item))).map(threadOf));
  left.withheld += src.closed ? closed.size : items.filter((item) => closed.has(threadOf(item))).length;
  left.unchecked += items.filter((item) => unchecked.has(threadOf(item))).length;
  return items.filter((item, i) => {
    if (closed.has(threadOf(item)) || unchecked.has(threadOf(item))) return false;
    if (alone[i]) src.drops![alone[i]]++;
    return !alone[i];
  });
}

/** What the lists of a run left out although no rule says so, by client. */
const GAPS = new WeakMap<object, number>();
export function noteGaps(client: object, left: { unchecked: number; unseen: number }): void {
  GAPS.set(client, (GAPS.get(client) ?? 0) + left.unchecked + left.unseen);
}
/** Why the lists of this run cannot be called complete, or nothing. Mail that a rule leaves out is no reason: that is counted and said. */
export function incompleteOf(client: object): string | undefined {
  const gaps = (GAPS.get(client) ?? 0) + (threadSourceOf(client as gmail_v1.Gmail).drops?.unchecked ?? 0);
  const reader = threadSourceOf(client as gmail_v1.Gmail).reads !== undefined;
  const why = [...(gaps > 0 && reader ? ["Something could not be checked and is missing here, so this is not complete."] : gaps > 0 ? [`${gaps} item${gaps === 1 ? "" : "s"} could not be checked and ${gaps === 1 ? "is" : "are"} missing here, so this is not complete.`] : []), ...[mailboxOf(client)?.incomplete() ?? []].flat()];
  return why.length > 0 ? why.join(" ") : undefined;
}

/** The messages a list names. */
const listed = (messages: gmail_v1.Schema$Message[] | undefined) => (messages ?? []).filter((m) => m.id);

/**
 * The client with the sender rules at its last step (sender-rules.ts): every draft it makes goes through them, and its other
 * ways to write or send a message are closed, because nothing here uses one.
 */
function withSenderRules(client: gmail_v1.Gmail, rest: Rest): gmail_v1.Gmail {
  const guarded = guardedGmail(rest);
  const closed = (path: string) => () => guarded(path, "POST");
  const { drafts, messages } = client.users as unknown as Record<"drafts" | "messages", Record<string, unknown>>;
  drafts.create = async (p: { requestBody?: unknown }) => ({ data: await guarded("drafts", "POST", p.requestBody), status: 200 });
  for (const name of ["update", "send"]) drafts[name] = closed(`drafts/${name}`);
  for (const name of ["send", "insert", "import"]) messages[name] = closed(`messages/${name}`);
  CHECKS.set(client, async (message) => shownOf(await checkOutgoing(rest, message)));
  return client;
}
type Check = (message: { raw?: string | null; threadId?: string | null }) => Promise<ShownEnvelope>;
const CHECKS = new WeakMap<object, Check>();
/** What making this draft would check, without making it. */
export const tryDraft: (client: gmail_v1.Gmail, message: Parameters<Check>[0]) => Promise<ShownEnvelope> = (client, message) => {
  const mailbox = mailboxOf(client);
  const check = mailbox ? async (m: typeof message) => mailbox.tryDraft(m) : CHECKS.get(client);
  if (!check) throw new Error("this client cannot try a draft");
  return check(message);
};

/** Create the Gmail client of the signed-in account, over the route its settings name (route.ts). */
export async function createGmailClient(options: Pick<AuthClientOptions, "readOnly" | "writes"> = {}): Promise<gmail_v1.Gmail> {
  const account = getOpUuid();
  const route = routeOf(account);
  const reads = readsOf(account);
  forReader(loadPrivateAddresses(), reads); // a reader that does not fit the list stops here, before the sign-in
  useSignIn(signInOf(account));
  const auth = await getAuthClient({ ...options, account });
  if (route === "google-mcp") {
    const token = async () => (await auth.getAccessToken()).token ?? "";
    return openMcpMailbox(account, token, loadPrivateAddresses()).client();
  }
  const client = withSenderRules(closeLabels(gmail({ version: "v1", auth }), closedLabelsOf(account)), async (path, method = "GET", body) => {
    const { data } = await auth.request({ url: `https://gmail.googleapis.com/gmail/v1/users/me/${path}`, method: method as "GET", ...(body === undefined ? {} : { data: body }) });
    return (data ?? {}) as Record<string, any>;
  });
  const drops = dropsOf(account);
  if (drops) DROPS.set(client, new DropRules(drops));
  if (reads) READS.set(client, reads);
  return client;
}

/**
 * Extract header value from message headers
 */
function getHeader(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  if (!headers) return "";
  const header = headers.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return header?.value ?? "";
}

/**
 * Recursively parse email body from MIME payload
 */
function parseBody(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return "";

  // Direct body data
  if (payload.body?.data) {
    return Buffer.from(payload.body.data, "base64url").toString("utf-8");
  }

  // Multipart message - prefer text/plain, fallback to text/html
  if (payload.parts) {
    const textPart = payload.parts.find((p) => p.mimeType === "text/plain");
    if (textPart) return parseBody(textPart);

    const htmlPart = payload.parts.find((p) => p.mimeType === "text/html");
    if (htmlPart) return parseBody(htmlPart);

    // Recurse into nested multipart
    for (const part of payload.parts) {
      const body = parseBody(part);
      if (body) return body;
    }
  }

  return "";
}

/**
 * Extract inline images from MIME payload.
 *
 * Walks the MIME tree, identifying image/* parts with attachmentId references.
 * Copy-pasted screenshots in compose typically appear as image/png parts
 * with attachmentId set, even though they're not "real" attachments in the
 * UI sense.
 */
function extractInlineImages(payload: gmail_v1.Schema$MessagePart | undefined): InlineImage[] {
  const images: InlineImage[] = [];
  if (!payload) return images;

  function walk(part: gmail_v1.Schema$MessagePart): void {
    if (part.mimeType?.startsWith("image/") && part.body?.attachmentId) {
      images.push({
        attachmentId: part.body.attachmentId,
        mimeType: part.mimeType,
        filename: part.filename || `image.${mimeToExt(part.mimeType)}`,
        contentId: getHeader(part.headers, "Content-Id").replace(/^<|>$/g, ""),
        size: part.body.size ?? 0,
        partId: part.partId ?? "",
      });
    }
    if (part.parts) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  }

  walk(payload);
  return images;
}

/**
 * Extract real file attachments from MIME payload.
 *
 * A "real" attachment is a part with a non-empty `filename` + `attachmentId`
 * whose MIME type is NOT image/* (those are reported via inlineImages, so the
 * two lists stay disjoint). This is what surfaces PDFs, .docx, .csv, etc. —
 * the content that `extractInlineImages` deliberately ignores.
 *
 * Like inlineImages this is a *summary* only (id + filename + size); the bytes
 * are fetched on demand by `saveAttachments` (gmail-images.ts) when the caller
 * passes --save-attachments.
 */
function extractAttachments(payload: gmail_v1.Schema$MessagePart | undefined): Attachment[] {
  const attachments: Attachment[] = [];
  if (!payload) return attachments;

  function walk(part: gmail_v1.Schema$MessagePart): void {
    const filename = part.filename ?? "";
    const isImage = part.mimeType?.startsWith("image/") ?? false;
    if (filename && part.body?.attachmentId && !isImage) {
      attachments.push({
        attachmentId: part.body.attachmentId,
        mimeType: part.mimeType ?? "application/octet-stream",
        filename,
        size: part.body.size ?? 0,
        partId: part.partId ?? "",
      });
    }
    if (part.parts) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  }

  walk(payload);
  return attachments;
}

/**
 * Map MIME type to file extension
 */
function mimeToExt(mimeType: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
    "image/tiff": "tiff",
  };
  return map[mimeType] ?? "bin";
}

/**
 * Transform Gmail API message to Email type
 */
function formatMessage(msg: gmail_v1.Schema$Message, includeBody = false): Email {
  const headers = msg.payload?.headers;

  return {
    id: msg.id ?? "",
    threadId: msg.threadId ?? "",
    snippet: msg.snippet ?? "",
    from: getHeader(headers, "From"),
    to: getHeader(headers, "To"),
    cc: getHeader(headers, "Cc"),
    subject: getHeader(headers, "Subject"),
    date: getHeader(headers, "Date"),
    labels: msg.labelIds ?? [],
    ...(includeBody && { body: parseBody(msg.payload) }),
    ...(includeBody && { inlineImages: extractInlineImages(msg.payload) }),
    ...(includeBody && { attachments: extractAttachments(msg.payload) }),
  };
}

/**
 * Fetch full message details for a list of message IDs (parallel)
 */
async function fetchMessages(
  client: gmail_v1.Gmail,
  messageIds: string[],
  includeBody = false
): Promise<gmail_v1.Schema$Message[]> {
  const metadataHeaders = withDropHeaders(["From", "To", "Cc", "Subject", "Date"], threadSourceOf(client).drops);
  return Promise.all(
    messageIds.map(async (id) => {
      const res = await client.users.messages.get({
        userId: "me",
        id,
        format: includeBody ? "full" : "metadata",
        metadataHeaders,
      });
      return res.data;
    })
  );
}

/** The messages of a list that may be shown, and the report of what was left out. */
async function shownEmails(client: gmail_v1.Gmail, messages: gmail_v1.Schema$Message[], options: Pick<ListOptions, "onWithheld">, list: PrivateAddresses | null): Promise<Email[]> {
  const src = threadSourceOf(client);
  const screened = await screenItems(src, messages, (m) => m, list);
  const read = await stillOpen(src, await fetchMessages(client, screened.shown.map((m) => m.id!)), (m) => m, screened, list);
  noteGaps(client, screened);
  report(options, screened, src);
  return read.map((m) => formatMessage(m));
}

/**
 * List recent emails
 */
export async function listEmails(client: gmail_v1.Gmail, options: ListOptions): Promise<Email[]> {
  const list = loadPrivateAddresses();
  const res = await client.users.messages.list({
    userId: "me",
    maxResults: options.maxResults,
    ...(options.labelIds ? { labelIds: options.labelIds } : {}),
  });

  return shownEmails(client, listed(res.data.messages), options, list);
}

/**
 * Search emails using Gmail query syntax
 */
export async function searchEmails(client: gmail_v1.Gmail, options: SearchOptions): Promise<Email[]> {
  const list = loadPrivateAddresses();
  const res = await client.users.messages.list({
    userId: "me",
    q: options.query,
    maxResults: options.maxResults,
  });

  return shownEmails(client, listed(res.data.messages), options, list);
}

/**
 * Read single email with full body.
 *
 * Errors (404 for missing IDs, 401 for expired tokens, network failures)
 * propagate to the CLI's top-level error handler where they're rendered
 * with HTTP status + URL + actionable hint. Previously this function
 * swallowed errors and returned null, which forced the CLI to render
 * a generic "Email not found" regardless of the real cause.
 */
export async function readEmail(client: gmail_v1.Gmail, messageId: string): Promise<Email | null> {
  // Private addresses: the thread is checked before the message is fetched for display. Throws
  // PrivateMessageError, or UncheckedThreadError when the thread could not be checked.
  const list = loadPrivateAddresses();
  const src = threadSourceOf(client);
  await assertMessageNotPrivate(src, messageId, list);
  const res = await client.users.messages.get({
    userId: "me",
    id: messageId,
    format: "full",
  });
  if (screening(rulesFor(src, list)) && (!res.data.payload || res.data.id !== messageId)) throw new UncheckedThreadError(messageId, new IncompleteAnswerError());
  await assertStillOpen(src, res.data, list);
  return formatMessage(res.data, true);
}

/**
 * Export emails matching a query to a JSON file on disk.
 *
 * Each entry carries full body + inlineImages + attachments metadata
 * (formatMessage(true)). Grouping into threads is left to the caller via the
 * `threadId` field — Gmail's list API returns individual messages, not threads.
 *
 * BUGFIX: this function previously built `emails` and returned them but never
 * wrote `options.outputPath` — the CLI's `export` command reported success
 * ("Exported N emails to <path>") while writing nothing. The file write below
 * is the fix; without it `gmail export -o file.json` was a silent no-op.
 */
export async function exportEmails(
  client: gmail_v1.Gmail,
  options: ExportOptions,
  onProgress?: (current: number, total: number) => void
): Promise<Email[]> {
  const list = loadPrivateAddresses();
  const res = await client.users.messages.list({
    userId: "me",
    q: options.query,
    maxResults: options.maxResults,
  });

  const src = threadSourceOf(client);
  const screened = await screenItems(src, listed(res.data.messages), (m) => m, list);
  const messageIds = screened.shown.map((m) => m.id!);
  const read: gmail_v1.Schema$Message[] = [];

  for (let i = 0; i < messageIds.length; i++) {
    const messageId = messageIds[i];
    if (!messageId) continue;
    const msg = await client.users.messages.get({
      userId: "me",
      id: messageId,
      format: "full",
    });
    onProgress?.(i + 1, messageIds.length);
    read.push(msg.data);
  }
  const emails = (await stillOpen(src, read, (m) => m, screened, list)).map((m) => formatMessage(m, true));
  noteGaps(client, screened);
  report(options, screened, src);

  await writeFile(options.outputPath, JSON.stringify(emails, null, 2), "utf-8");

  return emails;
}
