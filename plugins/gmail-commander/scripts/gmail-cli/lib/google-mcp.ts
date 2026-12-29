/**
 * A mailbox reached through Google's Gmail MCP server, for accounts whose route is `google-mcp`.
 *
 * It fits the seams the plugin already has, so the programs and the private-address rules stay as they are:
 *   source    a ThreadSource for the one decision in private-addresses.ts
 *   client()  the part of the Google client that lib/gmail.ts and lib/gmail-drafts.ts use
 *   rest()    the REST paths that the scripts outside the CLI use
 * Whatever this connection cannot do throws RouteCannotError with its own words.
 *
 * WHAT GOOGLE SENDS (tools/list, and a live run with made-up mail on 2026-12-28)
 *   get_message RAW is the whole message, delivery and reply headers included, but Google refuses it for a
 *   message with attachments, inline images or an invitation. For those only sender, recipients, subject and
 *   text are visible, and `unseen` asks Google's search about the rest. get_thread leaves drafts out, and
 *   messageCount shows when something else is missing. A thread's messages are fetched once per run, and what
 *   is shown is the copy that was checked.
 *
 * ONLY WHAT IS COMPLETE IS SHOWN
 *   Drafts are listed before and after, and the thread is asked for before and after, so a message that Google
 *   holds back, and one that comes or goes during the check, always shows. Anything Google says it omitted,
 *   a page that cannot be read and an error mean unchecked.
 *
 * THE SEARCH ABOUT HIDDEN HEADERS (owner, 2026-12-28: let Google's search do the missing check, else hide)
 *   One rule: a message with files is cleared only when the phrase search is proved, by the live check, to find
 *   an address in EVERY header the rules look at (PLACES), in every written form that counts as the listed one
 *   (SEARCH_FINDS), and proved to know this very message, by an address that stands only in its headers. Then no
 *   hit means not there. A hit in the thread always means private. Until all of that is proved such a message
 *   is unchecked, and so is a draft with files, which no search was proved to cover.
 *   What such a message answers is hidden too, and no search tells it. So it passes only when it starts its
 *   thread and its subject does not say that it is a reply. A reply under a new subject in a thread of its own
 *   cannot be told from a new message; that is the one gap that stays.
 */
import type { gmail_v1 } from "@googleapis/gmail";
import { DayCount, McpClient, ToolRefusedError, type Tool } from "./google-mcp-client.ts";
import { headerOf, readMime, type MimeFile } from "./mime.ts";
import {
  GmailHttpError,
  IncompleteAnswerError,
  LINK_HEADERS,
  NO_SUCH_MESSAGE,
  SCREEN_HEADERS,
  bodyIsPrivate,
  decodeEncodedWords,
  headersArePrivate,
  referencedIds,
  screening,
  subjectIsPrivate,
  withInternalDate,
  type Header,
  type PrivateAddresses,
  type ThreadSource,
} from "./private-addresses.ts";

/** Every header in which a listed address can stand: those the rules look at, and the mailing list's. */
export const PLACES: readonly string[] = [...SCREEN_HEADERS.filter((h) => h !== "Subject" && !LINK_HEADERS.includes(h)), "List-Id"];

/**
 * What the live check has proved about Google's phrase search: the PLACES in which it finds an address of a
 * message with a file, by written form. Empty: nothing is proved, so nothing is relied on.
 */
export const SEARCH_FINDS = {
  /** "owner@example.com" as it is written. */
  plain: [] as readonly string[],
  /** "owner@example.com" also finds owner+tag@example.com. */
  plus: [] as readonly string[],
  /** At gmail.com, the address without dots also finds it written with dots. */
  dots: [] as readonly string[],
  /** "example.com" finds every address at that domain. */
  domain: [] as readonly string[],
  /** A search names only the messages it found, not all messages of their thread. */
  namesHitsOnly: false,
};
export type SearchFinds = typeof SEARCH_FINDS;

/** A message that Google's search does not find counts as not in the mailbox only when its answers are at least this old and their conversation is found. Measured live on 2026-12-28: 1.3 seconds. */
export const SEARCH_SAFE_DELAY_MS = 3_600_000;

/** What is searched for an address or a domain: the phrase, on which a clear result rests, and every operator that could add a hit. */
export const termsFor = (address: string): string[] => [`"${address}"`, ...["from", "to", "cc", "bcc", "deliveredto", "list"].map((r) => `${r}:${address}`)];

/** Something the Google MCP route has no way to do. */
export class RouteCannotError extends Error {
  constructor(what: string, instead: string) {
    super(`This account uses Google's MCP connection, which cannot ${what}. ${instead}`);
    this.name = "RouteCannotError";
  }
}
const IN_GMAIL = "The owner can do it in Gmail.";
/** Google offers no way to delete a draft, nor to change one only if nobody else just did: the old one is never touched or read. */
export const oldDraftStays = (id: string) => `The old draft ${id} was not changed. The owner must delete it in Gmail before sending the new one.`;
export const CANNOT_DOWNLOAD = () => new RouteCannotError("download attachments or images", IN_GMAIL);

type Json = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
/** A list in an answer; Google leaves an empty one out. */
const objects = (v: unknown): Json[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "object" || x === null)) throw new IncompleteAnswerError();
  return v as Json[];
};
const plainAddresses = (v: string): string[] => (v.match(/[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]]+/g) ?? []).map((a) => a.toLowerCase());
/** The addresses of a recipient header, without any that only a display name mentions. */
const recipientsOf = (v: string): string[] =>
  v.replace(/"(?:[^"\\]|\\.)*"/g, "").split(",").flatMap((one) => plainAddresses(/<([^<>]+)>/.exec(one)?.[1] ?? one));
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** Whether Google says, anywhere in an answer, that it left something out. */
const omits = (v: unknown): boolean => typeof v === "object" && v !== null && (Object.hasOwn(v, "omittedContent") || Object.values(v).some(omits));
const DAY = 86_400_000;
const MAX_PAGES = 4;
const REPLY_SUBJECT = /^\s*(?:re|aw|sv|vs|antw|odp|回复|答复|回覆|答覆)\s*(?:\[\d+\])?\s*[:：]/i;

interface Message {
  /** Gmail's message id; for a draft whose message id Google does not give, one made from the draft id. */
  id: string;
  threadId: string;
  draftId?: string;
  labels: string[];
  internalDate: string | null;
  headers: Header[];
  texts: Array<{ type: string; text: string }>;
  files: Array<{ id: string; filename: string; type: string; partId: string; text?: string }>;
  /** False when Google refused the raw message, so some headers are hidden. */
  whole: boolean;
}

export interface MailboxOptions {
  client: McpClient;
  list: PrivateAddresses | null;
  /** Added to every search, for the live check: the run may look only at its own mail. */
  within?: string;
  finds?: SearchFinds;
  safeDelayMs?: number;
}

export class McpMailbox {
  /** Plain sentences for the person about the last draft; the programs print them. */
  readonly notes: string[] = [];
  readonly source: ThreadSource;
  readonly #o: MailboxOptions;
  readonly #finds: SearchFinds;
  /** Answers of this run by request. A failed one is forgotten, so that a retry asks again. */
  readonly #answers = new Map<string, Promise<unknown>>();
  readonly #threads = new Map<string, Message[]>();
  /** Which messages and drafts each thread held when it was read. */
  readonly #held = new Map<string, string>();
  /** The conversations a reply link was found to lead to. */
  readonly #leadsTo = new Map<string, Set<string>>();
  readonly #byRfcId = new Map<string, Message>();
  /** The thread of each message a list named. */
  readonly #listed = new Map<string, string>();

  constructor(options: MailboxOptions) {
    this.#o = options;
    this.#finds = options.finds ?? SEARCH_FINDS;
    this.source = {
      headers: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, this.#screened(m)])),
      unseen: (threadId) => this.#unseen(threadId),
      unchanged: (threadId) => this.#unchanged(threadId),
      snippets: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, snippetOf(m)])),
      payloads: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, payloadOf({ ...m, texts: [...m.texts, ...m.files.flatMap((f) => (f.text === undefined ? [] : [{ type: f.type, text: f.text }]))], files: [] })])),
      attachment: () => Promise.reject(new IncompleteAnswerError()), // no text is ever left to fetch by id
      threadOf: async (id) => (await this.#locate(id)).threadId,
      linkedPage: (rfcId, pageToken, threadId) => this.#linked(rfcId, pageToken, threadId),
    };
  }

  // ── requests ────────────────────────────────────────────────────────────────────────────────────

  #once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const known = this.#answers.get(key) as Promise<T> | undefined;
    if (known) return known;
    const asked = ask();
    this.#answers.set(key, asked);
    asked.catch(() => this.#answers.delete(key));
    return asked;
  }
  /** A fresh answer that leaves nothing out, or it throws. */
  async #call(tool: Tool, args: Json): Promise<Json> {
    const r = await this.#o.client.call(tool, args);
    if (omits(r)) throw new IncompleteAnswerError();
    return r;
  }
  #ask(tool: Tool, args: Json): Promise<Json> {
    return this.#once(`${tool} ${JSON.stringify(args)}`, () => this.#call(tool, args));
  }
  #query(q: string): string {
    return this.#o.within ? `(${q}) ${this.#o.within}` : q;
  }

  /** Every thread a search finds, with the messages Google names. Complete, or it throws. */
  async #search(q: string, view = "THREAD_VIEW_IDS_ONLY", narrowed = true): Promise<Array<{ id: string; messages: Json[] }>> {
    const out: Array<{ id: string; messages: Json[] }> = [];
    let pageToken = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.#ask("search_threads", { query: narrowed ? this.#query(q) : q, pageSize: 50, includeTrash: true, view, ...(pageToken ? { pageToken } : {}) });
      for (const t of objects(r.threads)) {
        if (!text(t.id)) throw new IncompleteAnswerError();
        out.push({ id: text(t.id), messages: objects(t.messages) });
      }
      pageToken = text(r.nextPageToken);
      if (!pageToken) return out;
    }
    throw new IncompleteAnswerError();
  }

  /** The Drafts folder as it was first seen in this run: ids and threads only. */
  #drafts(): Promise<Json[]> {
    return this.#once("drafts", () => this.#listDrafts());
  }
  #draftsAsked: Promise<unknown> = Promise.resolve();
  #draftsNext: Promise<Json[]> | undefined;
  /** The Drafts folder as it is after this call. Calls that wait at the same time share one request. */
  #draftsNow(): Promise<Json[]> {
    this.#draftsNext ??= this.#draftsAsked.catch(() => {}).then(() => {
      this.#draftsNext = undefined;
      const asked = this.#listDrafts();
      this.#draftsAsked = asked;
      return asked;
    });
    return this.#draftsNext;
  }
  async #listDrafts(): Promise<Json[]> {
    if (this.#o.within) return []; // the live check makes no draft and may not look at the owner's
    const out: Json[] = [];
    let pageToken = "";
    for (let page = 0; page < 10; page++) {
      const r = await this.#call("list_drafts", {
        pageSize: 50,
        view: "DRAFT_VIEW_METADATA_ONLY",
        ...(pageToken ? { pageToken } : {}),
      });
      for (const d of objects(r.drafts)) {
        if (!text(d.id) || !text(d.threadId)) throw new IncompleteAnswerError();
        out.push(d);
      }
      pageToken = text(r.nextPageToken);
      if (!pageToken) return out;
    }
    throw new IncompleteAnswerError();
  }

  // ── messages ────────────────────────────────────────────────────────────────────────────────────

  /** What Google shows of a message without its raw form. */
  #visible(m: Json, threadId: string, draftId?: string): Message {
    const id = text(draftId ? m.messageId || `draft-${draftId}` : m.id);
    if (!id) throw new IncompleteAnswerError();
    const names = new Map(objects(m.addressDisplayNames).map((n) => [text(n.emailAddress), text(n.displayName)]));
    const written = (addresses: string[]) => addresses.map((a) => (names.get(a) ? `"${names.get(a)!.replace(/["\\]/g, "")}" <${a}>` : a)).join(", ");
    const headers = Object.entries({
      From: written(m.sender ? [text(m.sender)] : []),
      To: written(strings(m.toRecipients)),
      Cc: written(strings(m.ccRecipients)),
      Bcc: written(strings(m.bccRecipients)),
      Subject: text(m.subject),
      Date: text(m.date),
    }).flatMap(([name, value]) => (value ? [{ name, value }] : []));
    return {
      id,
      threadId,
      ...(draftId ? { draftId } : {}),
      labels: strings(m.labelIds),
      internalDate: text(m.internalDate) || null,
      headers,
      texts: [
        { type: "text/plain", text: text(m.plaintextBody) },
        { type: "text/html", text: text(m.htmlBody) },
      ].filter((t) => t.text),
      files: objects(m.attachments).map((f) => ({ id: text(f.id), filename: text(f.filename), type: text(f.mimeType) || "application/octet-stream", partId: text(f.partId) })),
      whole: false,
    };
  }

  /** A message or draft, raw when Google gives that, else as far as it is visible. */
  async #message(outline: Json, threadId: string, draftId?: string): Promise<Message> {
    const [tool, which]: [Tool, Json] = draftId ? ["get_draft", { draftId }] : ["get_message", { messageId: text(outline.id) }];
    const same = (r: Json) => {
      if (r.id !== (draftId ?? outline.id)) throw new IncompleteAnswerError();
      return r;
    };
    let m: Message;
    try {
      const r = same(await this.#ask(tool, { ...which, messageFormat: "RAW" }));
      const { headers, texts, files } = readMime(r.raw);
      m = { ...this.#visible({ ...r, ...outline, messageId: outline.messageId ?? r.messageId }, threadId, draftId), headers, texts, files: files.map((f, i) => ({ id: "", filename: f.filename, type: f.type, partId: String(i), ...(f.text === undefined ? {} : { text: f.text }) })), whole: true };
    } catch (e) {
      if (!(e instanceof ToolRefusedError) || !["", "INVALID_ARGUMENT"].includes(e.reason)) throw e;
      const r = same(await this.#ask(tool, { ...which, messageFormat: "FULL_CONTENT" }));
      m = this.#visible({ ...outline, ...r }, threadId, draftId);
      // A message can have no text at all; one that has a snippet but no text was not sent whole.
      if (m.texts.length === 0 && text(r.snippet).trim()) throw new IncompleteAnswerError();
      if (!draftId && !headerOf(m.headers, "From")) throw new IncompleteAnswerError();
    }
    const rfcId = headerOf(m.headers, "Message-ID").replace(/^<|>$/g, "");
    if (rfcId && !draftId) this.#byRfcId.set(rfcId, m);
    return m;
  }

  /** The headers the rules look at, with the received time. */
  #screened(m: Message): Header[] {
    const wanted = new Set(SCREEN_HEADERS.map((h) => h.toLowerCase()));
    return withInternalDate(m.headers.filter((h) => wanted.has((h.name ?? "").toLowerCase())), m.internalDate);
  }

  /**
   * All messages of a thread, its drafts included. When the sender or a recipient alone makes it private,
   * no text is fetched: the outline is returned, and the shared rules come to the same answer from it.
   */
  async #thread(threadId: string): Promise<Message[]> {
    return this.#once(`thread ${threadId}`, async () => {
      const drafts = (await this.#drafts()).filter((d) => d.threadId === threadId); // before the thread, see #unchanged
      const t = await this.#call("get_thread", { threadId, messageFormat: "METADATA_ONLY" });
      const messages = objects(t.messages);
      this.#held.set(threadId, heldBy(threadId, t, drafts));
      const outline = [...messages.map((m) => this.#visible(m, threadId)), ...drafts.map((d) => this.#visible(d, threadId, text(d.id)))];
      if (screening(this.#o.list) && outline.some((m) => m.headers.length > 0 && headersArePrivate(this.#screened(m), this.#o.list))) return outline;
      const all = await Promise.all([...messages.map((m) => this.#message(m, threadId)), ...drafts.map((d) => this.#message(d, threadId, text(d.id)))]);
      this.#threads.set(threadId, all);
      return all;
    });
  }

  /**
   * The last step of a check: the thread, those its reply links lead to and their drafts are asked for once
   * more and must be the same. With the drafts known to be the same before the first and after the last
   * answer, messageCount can only fit when Google returned every message.
   */
  async #unchanged(threadId: string): Promise<void> {
    const links = (this.#threads.get(threadId) ?? []).flatMap((m) => referencedIds(m.headers));
    const all = [...new Set([threadId, ...links.flatMap((id) => [...(this.#leadsTo.get(id) ?? [])])])];
    const threads = await Promise.all(all.map((id) => this.#call("get_thread", { threadId: id, messageFormat: "METADATA_ONLY" })));
    const drafts = await this.#draftsNow();
    if (all.some((id, i) => heldBy(id, threads[i]!, drafts.filter((d) => d.threadId === id)) !== this.#held.get(id))) throw new IncompleteAnswerError();
  }

  /** The thread of a message, or of the message behind a draft. */
  async #locate(id: string): Promise<{ threadId: string }> {
    const known = [...this.#threads.values()].flat().find((m) => m.id === id);
    if (known) return known;
    const listed = this.#listed.get(id);
    if (listed) return { threadId: listed };
    try {
      const threadId = text((await this.#ask("get_message", { messageId: id, messageFormat: "METADATA_ONLY" })).threadId);
      if (!threadId) throw new IncompleteAnswerError();
      return { threadId };
    } catch (e) {
      // Google's get_message does not know drafts.
      const unknown = e instanceof ToolRefusedError || (e instanceof GmailHttpError && e.status === 404);
      const d = unknown ? (await this.#drafts()).find((x) => x.messageId === id || `draft-${text(x.id)}` === id) : undefined;
      if (d) return { threadId: text(d.threadId) };
      throw e;
    }
  }

  /**
   * Messages in other conversations with the Message-ID of one that this thread answers and that is at hand: a
   * second copy can have been delivered to a private address. One search asks for all links of the thread.
   */
  async #copiesElsewhere(threadId: string): Promise<Array<{ id: string; threadId: string }>> {
    const links = [...new Set((this.#threads.get(threadId) ?? []).flatMap((m) => referencedIds(m.headers)))].filter((id) => this.#byRfcId.has(id));
    const groups = Array.from({ length: Math.ceil(links.length / 20) }, (_, i) => links.slice(i * 20, i * 20 + 20));
    const hits = await Promise.all(groups.map((g) => this.#search(`{${g.map((id) => `rfc822msgid:${id}`).join(" ")}}`, "THREAD_VIEW_METADATA_ONLY")));
    return hits.flat().filter((t) => t.id !== threadId).flatMap((t) => {
      if (t.messages.length === 0) throw new IncompleteAnswerError();
      return t.messages.map((m) => ({ id: text(m.id), threadId: t.id }));
    });
  }

  /** A reply link. One search about a Message-ID serves every thread, and a message of this run needs none of its own. */
  async #linked(rfcId: string, pageToken?: string, threadId = ""): Promise<unknown> {
    if (/[{}()"]/.test(rfcId)) throw new IncompleteAnswerError(); // signs that mean something in a search: what it finds is no answer
    const known = this.#byRfcId.get(rfcId);
    if (known) {
      const messages = [{ id: known.id, threadId: known.threadId }, ...(await this.#copiesElsewhere(threadId))];
      this.#leadsTo.set(rfcId, new Set(messages.map((m) => m.threadId)));
      return { messages };
    }
    const r = await this.#ask("search_threads", { query: `rfc822msgid:${rfcId}`, pageSize: 50, includeTrash: true, view: "THREAD_VIEW_METADATA_ONLY", ...(pageToken ? { pageToken } : {}) });
    const messages = objects(r.threads).flatMap((t) => {
      const found = objects(t.messages);
      if (found.length === 0) throw new IncompleteAnswerError();
      return found.map((m) => ({ id: m.id, threadId: t.id }));
    });
    if (messages.length === 0 && !r.nextPageToken && !pageToken) {
      if (!(await this.#searchKnowsAnswers(rfcId, threadId))) throw new IncompleteAnswerError();
      return NO_SUCH_MESSAGE;
    }
    this.#leadsTo.set(rfcId, new Set([...(this.#leadsTo.get(rfcId) ?? []), ...messages.map((m) => text(m.threadId))]));
    return { messages, nextPageToken: r.nextPageToken };
  }

  /**
   * Whether the search would know the message `rfcId` by now, if the mailbox held it. A search names messages of
   * the whole conversation, so a hit does not say which of them is indexed (live check, 2026-12-28). The age
   * says it: EVERY message of this thread that answers `rfcId` has to be older than the safe delay by itself,
   * and the search has to find the thread by it. Nothing vouches for another message, least of all for a draft.
   */
  async #searchKnowsAnswers(rfcId: string, threadId: string): Promise<boolean> {
    const answers = (this.#threads.get(threadId) ?? []).filter((m) => referencedIds(m.headers).includes(rfcId));
    const age = (m: Message) => (m.internalDate ? Date.now() - Number(m.internalDate) : Number.NaN);
    if (answers.length === 0 || !answers.every((m) => !m.draftId && age(m) >= (this.#o.safeDelayMs ?? SEARCH_SAFE_DELAY_MS))) return false;
    const found = answers.map(async (m) => {
      const own = headerOf(m.headers, "Message-ID").replace(/^<|>$/g, "");
      return own !== "" && (await this.#search(`rfc822msgid:${own}`, "THREAD_VIEW_IDS_ONLY", false)).some((t) => t.id === threadId);
    });
    return (await Promise.all(found)).every(Boolean);
  }

  // ── what a refused raw message hides ────────────────────────────────────────────────────────────

  async #unseen(threadId: string): Promise<boolean> {
    const messages = await this.#thread(threadId);
    const hidden = messages.filter((m) => !m.whole);
    const found = await Promise.all(hidden.map((m) => this.#hidesListed(m, m === messages[0], messages.length === 1)));
    return found.includes(true);
  }

  /** Whether the hidden headers of a message name a listed address; throws when that is not known. */
  async #hidesListed(m: Message, startsThread: boolean, alone: boolean): Promise<boolean> {
    const unknown = () => new IncompleteAnswerError();
    const subject = decodeEncodedWords(headerOf(m.headers, "Subject"));
    // A NO AI subject or reply line counts when a listed company is involved, and a hidden header could say so.
    if (this.#o.list?.noAiDomains?.length && (subjectIsPrivate(subject) || m.texts.some((t) => bodyIsPrivate(t.text)))) throw unknown();
    // What a message answers is hidden, and no search tells it: only a new message that starts its thread can pass.
    if (m.draftId || !startsThread || REPLY_SUBJECT.test(subject)) throw unknown();

    // The proof is asked for whenever a list is in force, whatever its lines are and whenever the message came.
    const entries = this.#o.list?.entries ?? [];
    const proved = (form: "plain" | "plus" | "dots" | "domain") => PLACES.every((p) => this.#finds[form].includes(p));
    const atGmail = (norm: string) => norm.endsWith("@gmail.com"); // where the domain of an address tells nothing
    const needsDomain = (e: (typeof entries)[number]) => !(proved("plain") && (e.tagged || proved("plus")) && (!atGmail(e.norm) || proved("dots")));
    if (!(proved("plain") || proved("domain")) || entries.some((e) => needsDomain(e) && (atGmail(e.norm) || !proved("domain"))) || !entries.every((e) => /^[a-z0-9_][\w.+-]*@[a-z0-9.-]+$/.test(e.norm))) throw unknown();
    if (!alone && !this.#finds.namesHitsOnly) throw unknown(); // a hit could then be another message of the thread

    const received = m.internalDate ? Number(m.internalDate) : Number.NaN;
    const listed = entries.filter((e) => e.before === undefined || !(received >= e.before));
    const at = Number.isFinite(received) ? received : Date.parse(headerOf(m.headers, "Date"));
    if (!Number.isFinite(at)) throw unknown();
    // Whole days with one to spare on each side: Gmail reads dates in the mailbox's own time zone.
    const date = (t: number) => new Date(t).toISOString().slice(0, 10).replaceAll("-", "/");
    const days = `after:${date(at - DAY)} before:${date(at + 2 * DAY)}`;
    // The same kind of search has to find this message by an address that stands only in its headers.
    const readable = `${subject} ${m.texts.map((t) => t.text).join(" ")}`.toLowerCase();
    const own = [...new Set(["From", "To", "Cc"].flatMap((h) => plainAddresses(headerOf(m.headers, h))))].filter((a) => !readable.includes(a)).slice(0, 5);
    if (own.length === 0) throw unknown();
    const control = await this.#search(`{${own.map((a) => `"${a}"`).join(" ")}} ${days}`, "THREAD_VIEW_METADATA_ONLY");
    if (!control.some((t) => t.id === m.threadId && t.messages.some((x) => x.id === m.id))) throw unknown();

    const inThread = async (names: string[]) => {
      const terms = [...new Set(names)].flatMap(termsFor);
      // In groups, so that a long list does not make one query longer than Gmail reads.
      const groups = Array.from({ length: Math.ceil(terms.length / 42) }, (_, i) => terms.slice(i * 42, i * 42 + 42));
      const hits = await Promise.all(groups.map((g) => this.#search(`{${g.join(" ")}} ${days}`)));
      return hits.flat().some((t) => t.id === m.threadId);
    };
    if (await inThread(listed.flatMap((e) => (atGmail(e.norm) ? [e.norm, e.norm.replace(/gmail\.com$/, "googlemail.com")] : [e.norm])))) return true;
    // Another written form of a listed address would show by its domain; whose address it is stays unknown.
    if (await inThread(listed.filter(needsDomain).map((e) => e.norm.split("@")[1]!))) throw unknown();
    return false;
  }

  // ── what the programs ask for ───────────────────────────────────────────────────────────────────

  /** Label ids as a search, which is how this connection lists. */
  async #labelQuery(ids: string[]): Promise<string[]> {
    const system: Record<string, string> = { INBOX: "in:inbox", UNREAD: "is:unread", STARRED: "is:starred", IMPORTANT: "is:important", SENT: "in:sent", TRASH: "in:trash" };
    return Promise.all(
      ids.map(async (id) => {
        if (system[id]) return system[id];
        if (/^CATEGORY_[A-Z]+$/.test(id)) return `category:${id.slice(9).toLowerCase().replace("personal", "primary")}`;
        if (id === "SPAM") throw new RouteCannotError("show Spam", IN_GMAIL);
        if (id === "DRAFT") throw new RouteCannotError("list drafts by label", "Use `gmail drafts`.");
        const name = objects((await this.#ask("list_labels", {})).labels).find((l) => l.labelId === id)?.name;
        if (typeof name !== "string" || name.includes('"')) throw new RouteCannotError(`find the label ${id}`, "Use `gmail search` with label:name.");
        return `label:"${name}"`;
      }),
    );
  }

  /** Newest first, as the direct route lists. Google finds conversations and names up to five messages of each. */
  async listMessages(o: { q?: string | undefined; labelIds?: string[] | undefined; maxResults?: number | undefined }): Promise<Array<{ id: string; threadId: string }>> {
    const max = o.maxResults ?? 100;
    const query = [...(o.q ? [o.labelIds?.length ? `(${o.q})` : o.q] : []), ...(await this.#labelQuery(o.labelIds ?? []))].join(" ");
    const out: Array<{ id: string; threadId: string; date: string }> = [];
    let omitted = 0;
    let pageToken = "";
    // Every page but an empty one brings at least a message a thread; a few empty ones are allowed for.
    const pages = Math.ceil(max / 50) + MAX_PAGES;
    for (let page = 0; page === 0 || (pageToken && out.length < max); page++) {
      if (page === pages) throw new Error("Google's list did not come to an end; nothing is shown. Try a narrower search.");
      const r = await this.#o.client.call("search_threads", {
        ...(query || this.#o.within ? { query: query ? this.#query(query) : this.#o.within } : {}),
        pageSize: Math.min(50, max),
        view: "THREAD_VIEW_METADATA_ONLY",
        ...(/\bin:(?:trash|anywhere)\b/.test(query) ? { includeTrash: true } : {}),
        ...(pageToken ? { pageToken } : {}),
      });
      for (const c of objects((r.omittedContent as Json | undefined)?.omittedReasonCounts)) omitted += Number(c.omittedCount) || 0;
      for (const t of objects(r.threads)) {
        for (const m of objects(t.messages)) {
          if (!text(m.id) || !text(t.id)) throw new IncompleteAnswerError();
          out.push({ id: text(m.id), threadId: text(t.id), date: text(m.date) });
          this.#listed.set(text(m.id), text(t.id));
        }
      }
      pageToken = text(r.nextPageToken);
    }
    if (omitted > 0) console.error(`Google left out at least ${omitted} more conversation${omitted === 1 ? "" : "s"} by its own filters.`);
    return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, max).map(({ id, threadId }) => ({ id, threadId }));
  }

  async getMessage(id: string): Promise<Json> {
    const { threadId } = await this.#locate(id);
    const m = (await this.#thread(threadId)).find((x) => x.id === id);
    if (!m) throw new IncompleteAnswerError();
    return resourceOf(m);
  }

  async listDrafts(): Promise<Json[]> {
    return (await this.#drafts()).map((d) => ({ id: d.id, message: { id: text(d.messageId) || `draft-${text(d.id)}`, threadId: d.threadId } }));
  }

  async getDraft(draftId: string): Promise<Json> {
    const d = (await this.#drafts()).find((x) => x.id === draftId);
    if (!d) throw new Error(`no draft ${draftId} in the Drafts folder`);
    return { id: draftId, message: resourceOf(await this.#message(d, text(d.threadId), draftId)) };
  }

  /**
   * Makes a draft from the MIME message the plugin built, reads it back
   * and leaves in `notes` what the owner has to know. Google writes the sender and the reply headers itself.
   */
  async writeDraft(message: { raw?: string | null | undefined; threadId?: string | null | undefined }): Promise<Json> {
    const mime = readMime(message.raw);
    const header = (name: string) => decodeEncodedWords(headerOf(mime.headers, name));
    const answered = message.threadId ? this.#threads.get(message.threadId)?.find((m) => m.id === this.#answering) : undefined;
    if (message.threadId && !answered) throw new Error("the message this reply answers was not read in this run; no draft was made");

    const body = mime.texts.find((t) => t.type === "text/plain")?.text;
    const htmlBody = mime.texts.find((t) => t.type === "text/html")?.text;
    const made = await this.#o.client.call("create_draft", {
      ...(answered ? { replyToMessageId: answered.id } : {}),
      to: recipientsOf(headerOf(mime.headers, "To")),
      ...(headerOf(mime.headers, "Cc") ? { cc: recipientsOf(headerOf(mime.headers, "Cc")) } : {}),
      subject: header("Subject"),
      ...(body ? { body } : {}),
      ...(htmlBody ? { htmlBody } : {}),
      ...(mime.files.length > 0 ? { attachments: mime.files.map(attachmentOf) } : {}),
    });
    this.#threads.delete(text(made.threadId));
    for (const key of [...this.#answers.keys()]) if (/^(?:drafts$|get_draft |get_thread |thread )/.test(key)) this.#answers.delete(key);
    const draftId = text(made.id);
    if (!draftId) throw new Error("Google did not name the draft it made; look in the Drafts folder before trying again");

    this.notes.length = 0;
    const stored = await this.#readBack(draftId);
    if (stored && screening(this.#o.list) && headersArePrivate(this.#screened(stored), this.#o.list)) this.notes.push("The stored draft involves a private address, so nothing of it is shown. The owner must check it in Gmail before it is sent.");
    else if (stored) this.#judgeDraft(stored, mime.headers, answered, mime.files.length);
    else this.notes.push("The draft was made, but it could not be read back. Check sender, recipients and text in Gmail before it is sent.");
    return { id: draftId, message: { id: stored?.id ?? "", threadId: stored?.threadId ?? text(made.threadId) } };
  }

  /** The message a reply answers, by Gmail's id: its Message-ID can be hidden, so the MIME message cannot say it. */
  #answering = "";
  answering(messageId: string): void {
    this.#answering = messageId;
  }

  async #readBack(draftId: string): Promise<Message | undefined> {
    try {
      const d = (await this.#drafts()).find((x) => x.id === draftId);
      return d && (await this.#message(d, text(d.threadId), draftId));
    } catch (e) {
      if (e instanceof RouteCannotError) throw e;
      return undefined; // said in the notes: the draft exists whatever happened here
    }
  }

  #judgeDraft(stored: Message, sent: Header[], answered: Message | undefined, files: number): void {
    const say = (s: string) => void this.notes.push(s);
    const [from] = plainAddresses(headerOf(stored.headers, "From")).slice(-1);
    const [wanted] = plainAddresses(headerOf(sent, "From")).slice(-1);
    const sentTo = answered ? ["To", "Cc", "Delivered-To"].flatMap((h) => plainAddresses(headerOf(answered.headers, h))) : [];
    const choose = "Google's connection cannot choose it: the owner must choose the sender in Gmail before sending.";
    if (!from) say(`The draft's sender could not be read back. ${choose}`);
    else if (wanted && wanted !== from) say(`The draft's sender is ${from}, not ${wanted}. ${choose}`);
    else if (!wanted && answered && !sentTo.includes(from) && !plainAddresses(headerOf(answered.headers, "From")).includes(from)) {
      say(`The draft's sender is ${from}, but the message it answers was sent to another address. ${choose}`);
    }
    const all = (headers: Header[]) => ["To", "Cc", "Bcc"].flatMap((h) => recipientsOf(headerOf(headers, h)).map((a) => `${h}: ${a}`)).sort();
    const [asked, kept] = [all(sent), all(stored.headers)];
    if (asked.join() !== kept.join()) say(`The stored draft goes to other recipients than asked for (${kept.join(", ") || "nobody"}). The owner must correct them in Gmail before sending.`);
    if (answered) {
      const parentId = headerOf(answered.headers, "Message-ID");
      const links = `${headerOf(stored.headers, "In-Reply-To")} ${headerOf(stored.headers, "References")}`;
      if (stored.threadId !== answered.threadId) say("The draft is NOT in the conversation it answers. Do not send it as a reply.");
      else if (parentId && links.includes(parentId)) say("Reply link confirmed: the stored draft names the message it answers.");
      else say("The draft is in the right conversation, but its reply link could not be confirmed. The recipient's mail program may show it as a new conversation.");
    }
    if (files > 0) say(`Google does not show a draft's attachments, so the ${files === 1 ? "file was" : `${files} files were`} sent but not verified. The owner should open ${files === 1 ? "it" : "them"} in Gmail before sending.`);
  }

  // ── the seams ───────────────────────────────────────────────────────────────────────────────────

  /** The calls of the Google client that this plugin makes, answered in its shape. */
  client(): gmail_v1.Gmail {
    const ok = async (data: unknown) => ({ data: await data, status: 200 });
    const cannot = (what: string, instead = IN_GMAIL) => async () => {
      throw new RouteCannotError(what, instead);
    };
    const client = {
      users: {
        getProfile: cannot("tell the mailbox's address", ""),
        settings: { sendAs: { list: cannot("list the sender addresses") } },
        messages: {
          list: (p: { q?: string; labelIds?: string[]; maxResults?: number }) => ok(this.listMessages(p).then((messages) => ({ messages }))),
          get: (p: { id: string }) => ok(this.getMessage(p.id)),
          attachments: { get: async () => Promise.reject(CANNOT_DOWNLOAD()) },
        },
        drafts: {
          list: (p: { maxResults?: number }) => ok(this.listDrafts().then((d) => ({ drafts: d.slice(0, p.maxResults ?? 100) }))),
          get: (p: { id: string }) => ok(this.getDraft(p.id)),
          create: (p: { requestBody: { message: Json } }) => ok(this.writeDraft(p.requestBody.message)),
          update: cannot("change a draft"),
          delete: cannot("delete a draft"),
        },
      },
    } as unknown as gmail_v1.Gmail;
    MAILBOXES.set(client, this);
    return client;
  }

  /** The REST paths of the scripts, answered in Gmail's shape. */
  async rest(path: string, method = "GET", body?: unknown): Promise<Json> {
    const [route = "", query] = path.split("?");
    const [kind, id, more] = route.split("/");
    const message = (body as { message?: Json } | undefined)?.message ?? {};
    if (kind === "drafts" && more === undefined) {
      if (method === "GET") return id ? this.getDraft(id) : { drafts: await this.listDrafts() };
      if (method === "POST" && !id) return this.writeDraft(message);
      if (method === "PUT") throw new RouteCannotError("change a draft", IN_GMAIL);
      if (method === "DELETE") throw new RouteCannotError("delete a draft", IN_GMAIL);
    }
    if (method === "GET" && kind === "messages" && more === "attachments") throw CANNOT_DOWNLOAD();
    if (method === "GET" && kind === "messages" && id && more === undefined && query !== undefined) return this.getMessage(id);
    throw new RouteCannotError(`answer a ${method} of ${kind}`, "");
  }

  /** One small request that shows whether the sign-in works. */
  async probe(): Promise<void> {
    await this.#ask("list_labels", {});
  }
}

const MAILBOXES = new WeakMap<object, McpMailbox>();
/** The MCP mailbox behind a client, or undefined when the client is Google's own (the direct route). */
export const mailboxOf = (client: object): McpMailbox | undefined => MAILBOXES.get(client);

/** The mailbox of an account on the `google-mcp` route; `token` is the plugin's own sign-in. */
export const openMcpMailbox = (account: string, token: () => Promise<string>, list: PrivateAddresses | null): McpMailbox =>
  new McpMailbox({ client: new McpClient({ token, day: new DayCount(account) }), list });

/** The messages and drafts of a thread as one string. Throws unless messageCount says that these are all. */
function heldBy(threadId: string, t: Json, drafts: Json[]): string {
  const ids = [...objects(t.messages).map((m) => [text(m.id)]), ...drafts.map((d) => [text(d.id), text(d.messageId)])];
  if (t.id !== threadId || ids.length === 0 || Number(t.messageCount) !== ids.length || ids.some(([id]) => !id)) throw new IncompleteAnswerError();
  return ids.map((i) => i.join(" ")).sort().join("\n");
}

// ── Gmail's own shapes ───────────────────────────────────────────────────────────────────────────

const attachmentOf = (f: MimeFile) => ({ filename: decodeEncodedWords(f.filename), mimeType: f.type, content: Buffer.from(f.bytes, "latin1").toString("base64") });
const snippetOf = (m: Message) => {
  const t = m.texts.find((x) => x.type === "text/plain") ?? m.texts[0];
  return flat((t?.type === "text/html" ? t.text.replace(/<[^<>]*>/g, " ") : (t?.text ?? "")).slice(0, 2000)).slice(0, 200);
};

function payloadOf(m: Message): Json {
  const part = (t: { type: string; text: string }) => {
    const bytes = Buffer.from(t.text, "utf-8");
    return { mimeType: t.type, body: { size: bytes.length, data: bytes.toString("base64url") } };
  };
  const texts = m.texts.length > 0 ? m.texts.map(part) : [{ mimeType: "text/plain", body: { size: 0 } }];
  const files = m.files.map((f) => ({ mimeType: f.type, filename: f.filename, partId: f.partId, body: { attachmentId: f.id || "not-given" } }));
  if (texts.length + files.length === 1) return { ...texts[0], headers: m.headers };
  return { mimeType: files.length > 0 ? "multipart/mixed" : "multipart/alternative", headers: m.headers, parts: [...texts, ...files] };
}

const resourceOf = (m: Message): Json => ({
  id: m.id,
  threadId: m.threadId,
  labelIds: m.labels,
  snippet: snippetOf(m),
  ...(m.internalDate ? { internalDate: m.internalDate } : {}),
  payload: payloadOf(m),
});
