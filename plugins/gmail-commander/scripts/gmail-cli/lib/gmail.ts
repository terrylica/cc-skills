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
import { getAuthClient } from "./auth.ts";
import {
  PrivateMessageError,
  SCREEN_HEADERS,
  assertMessageNotPrivate,
  loadPrivateAddresses,
  payloadText,
  privateThreads,
  probeMessageId,
  screening,
  textIsPrivate,
  threadIdsOf,
  withInternalDate,
  withheldLine,
  type PrivateAddresses,
  type ThreadSource,
} from "./private-addresses.ts";
import type { Attachment, Email, InlineImage, ListOptions, SearchOptions, ExportOptions } from "./types.ts";

/**
 * A ThreadSource over the googleapis client, for the private-address screen. The header call asks
 * for format=metadata with only the screened headers and, through `fields`, no snippet, so a
 * private message's snippet never reaches this process.
 */
export function clientThreadSource(client: gmail_v1.Gmail): ThreadSource {
  return {
    async headers(threadId) {
      const res = await client.users.threads.get({
        userId: "me",
        id: threadId,
        format: "metadata",
        metadataHeaders: SCREEN_HEADERS,
        fields: "messages(id,internalDate,payload/headers)",
      });
      return (res.data.messages ?? []).map((m) => (m.payload?.headers?.length ? withInternalDate(m.payload.headers, m.internalDate) : []));
    },
    async bodies(threadId) {
      const res = await client.users.threads.get({ userId: "me", id: threadId, format: "full", fields: "messages(id,payload)" });
      const msgs = res.data.messages ?? [];
      if (msgs.length === 0) throw new Error("no messages");
      return msgs.map((m) => payloadText(m.payload));
    },
    async snippets(threadId) {
      const res = await client.users.threads.get({ userId: "me", id: threadId, format: "minimal", fields: "messages(id,snippet)" });
      return (res.data.messages ?? []).map((m) => m.snippet ?? "");
    },
    async threadOf(messageId) {
      const res = await client.users.messages.get({ userId: "me", id: messageId, format: "minimal", fields: "id,threadId" });
      if (!res.data.threadId) throw new Error(`message ${messageId} has no thread id; cannot screen it, so it is not shown`);
      return res.data.threadId;
    },
    async threadsOfMessageId(rfcId) {
      const res = await client.users.messages.list({
        userId: "me",
        q: `rfc822msgid:${rfcId}`,
        includeSpamTrash: true,
        maxResults: 10,
        fields: "messages(id,threadId)",
      });
      return threadIdsOf(res.data.messages);
    },
  };
}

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
  const messageId = probeMessageId(rawId);
  if (!messageId) throw new ProbeUsageError("exists: --message-id must look like local@domain (angle brackets optional)");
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

/** Default report of what a list left out: one count line on stderr, never a subject or sender. */
export function reportWithheld(count: number): void {
  if (count > 0) console.error(withheldLine(count));
}

/**
 * Drop every listed message whose thread is private. Returns the ids to fetch and how many were
 * left out. With no list in force, returns every id untouched and makes no extra call.
 */
async function screenListed(
  client: gmail_v1.Gmail,
  refs: gmail_v1.Schema$Message[],
  list: PrivateAddresses | null,
): Promise<{ ids: string[]; withheld: number }> {
  const all = refs.filter((m) => m.id);
  if (!screening(list)) return { ids: all.map((m) => m.id!), withheld: 0 };
  const hidden = await privateThreads(clientThreadSource(client), all.map((m) => m.threadId ?? ""), list);
  // A ref with no thread id cannot be screened, so it is left out too.
  const kept = all.filter((m) => m.threadId && !hidden.has(m.threadId));
  return { ids: kept.map((m) => m.id!), withheld: all.length - kept.length };
}

/**
 * Create authenticated Gmail API service
 */
export async function createGmailClient(): Promise<gmail_v1.Gmail> {
  const auth = await getAuthClient();
  return gmail({ version: "v1", auth });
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
): Promise<Email[]> {
  return Promise.all(
    messageIds.map(async (id) => {
      const res = await client.users.messages.get({
        userId: "me",
        id,
        format: includeBody ? "full" : "metadata",
        metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
      });
      return formatMessage(res.data, includeBody);
    })
  );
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

  const { ids, withheld } = await screenListed(client, res.data.messages ?? [], list);
  (options.onWithheld ?? reportWithheld)(withheld);
  return fetchMessages(client, ids);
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

  const { ids, withheld } = await screenListed(client, res.data.messages ?? [], list);
  (options.onWithheld ?? reportWithheld)(withheld);
  return fetchMessages(client, ids);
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
  // Private addresses: screen the thread from metadata BEFORE the body is fetched, then scan the
  // fetched body for a forwarded copy before anything is returned. Throws PrivateMessageError.
  const list = loadPrivateAddresses();
  await assertMessageNotPrivate(clientThreadSource(client), messageId, list);
  const res = await client.users.messages.get({
    userId: "me",
    id: messageId,
    format: "full",
  });
  if (textIsPrivate(payloadText(res.data.payload), list)) throw new PrivateMessageError(messageId);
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

  const screened = await screenListed(client, res.data.messages ?? [], list);
  const messageIds = screened.ids;
  let withheld = screened.withheld;
  const emails: Email[] = [];
  const bodyPrivate = new Set<string>();

  for (let i = 0; i < messageIds.length; i++) {
    const messageId = messageIds[i];
    if (!messageId) continue;
    const msg = await client.users.messages.get({
      userId: "me",
      id: messageId,
      format: "full",
    });
    onProgress?.(i + 1, messageIds.length);
    // A forwarded copy of private mail inside a body makes its whole thread private: left out, counted.
    if (textIsPrivate(payloadText(msg.data.payload), list)) {
      bodyPrivate.add(msg.data.threadId ?? "");
      continue;
    }
    emails.push(formatMessage(msg.data, true));
  }
  const kept = emails.filter((e) => !bodyPrivate.has(e.threadId));
  withheld += messageIds.length - kept.length;
  emails.length = 0;
  emails.push(...kept);
  (options.onWithheld ?? reportWithheld)(withheld);

  await writeFile(options.outputPath, JSON.stringify(emails, null, 2), "utf-8");

  return emails;
}
