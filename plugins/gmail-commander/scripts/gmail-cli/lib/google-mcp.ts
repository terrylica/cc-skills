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
 *   text are visible, and `unseen` decides what follows from that. get_thread leaves drafts out, and
 *   messageCount shows when something else is missing. A draft has neither a received time nor a list of files.
 *
 * ONLY WHAT WAS JUDGED IS SHOWN
 *   A message or draft is read once in a run, from ONE answer that gives its content and its ids together
 *   (`#content`), and is frozen. The check judges these objects. When it ends in `clear`, they become the thread's
 *   cleared content (`#cleared`), and every command prints, exports and answers from that alone. After the verdict
 *   nothing is asked for again, so what changes in the mailbox later cannot be shown by mistake.
 *
 * ONLY WHAT IS COMPLETE IS SHOWN
 *   At the very end every conversation a verdict rests on is seen once more, itself and all that its links lead to
 *   (`#lastLook`), and must hold the same messages and drafts. So a message that Google holds back, and one that comes
 *   or goes during the check, is noticed. A difference means one fresh check, and a second one means unchecked.
 *   Anything Google says it omitted, a page that cannot be read and an error mean unchecked.
 *
 * LITTLE IS ASKED (Google counts every request; docs/google-mcp-route.md)
 *   One search serves the reply links of all conversations of a run (`#searchTogether`), and an earlier full check of
 *   the same messages is used again (`#recall`). What is shown then is judged again, from the answer it comes from. A
 *   search only names conversations and says whether a Message-ID is known; what they hold comes from get_thread alone.
 *
 * WHAT GOOGLE LEAVES OUT WITHOUT A WORD
 *   On a Workspace account Google can want a person's approval for mail from outside the organisation, and its guide
 *   names no sign of a list that was shortened for it. So only the list of an account that says it is a personal one
 *   can be called complete (`incomplete`), and on any other a search that finds nothing proves nothing.
 *
 * CLOSED LABELS
 *   The labels of a message are judged in every answer of get_thread: when a thread is read, and again in the last
 *   look, which is also the answer that a stored verdict shows from. Google's list of drafts names no labels, so the
 *   last look asks for each draft of the thread by itself.
 *
 * MESSAGES WHOSE HEADERS GOOGLE HIDES (owner, 2026-12-28: new ones after every possible check, older ones hidden)
 *   A listed address could stand in a header that Google does not show, and no search finds it there (measured,
 *   docs/google-mcp-route.md). So the time decides: a thread with such a message is shown only when every
 *   address on the list has a cut-off and every received or sent message of the thread came after the latest one.
 *   Then no listed address can apply to them. A draft without a file is read whole and judged like any mail; one
 *   with a file is never cleared. What is visible still goes through the shared rules, and NO AI or the reply
 *   line hides the thread, because the hidden headers could name the company. What such a message answers stays
 *   unknown; the owner accepted that gap. An address on a `visible-address` line does not count here at all: it closes
 *   a thread only where it can be read.
 *
 * MAIL WITH A FILE UNDER A NEW SUBJECT
 *   What such mail answers is hidden, so a visible address cannot close it through the conversation it answers. Its sender
 *   does: when the same person also stands in a conversation in which a visible address can be read, the mail stays closed
 *   (`#bySender`). One search names all such senders of a run (`#askFor`). The owner stands in every conversation, so the
 *   setting `own_addresses` names the owner's addresses, and for mail from one of them its recipients count instead.
 *   Without the setting the check is not done, and the programs say so.
 */
import type { gmail_v1 } from "@googleapis/gmail";
import { SenderError, assertSenderNamed, compare, confirmed, coveredIn, envelopeOf, envelopeToShow, judgeSenders, kindOf, loadSenderRules, peopleIn, rememberEnvelope, type SenderRules, type ShownEnvelope } from "./sender-rules.ts";
import { contentOf, fieldsOf, type Confirmation, type HeaderFields } from "./draft-confirmation.ts";
import { DayCount, McpClient, ToolRefusedError, type Tool } from "./google-mcp-client.ts";
import { addressesAsked, mailboxes, standsIn } from "./addresses.ts";
import { ClosedLabels } from "./closed-labels.ts";
import { DropRules } from "./drop-rules.ts";
import { headerOf, readMime, type MimeFile, type MimeMessage } from "./mime.ts";
import {
  ChangedError,
  ClosedLabelError,
  ClosedSenderError,
  isListed,
  listOf,
  PrivateSnippetError,
  GmailHttpError,
  HiddenHeadersError,
  IncompleteAnswerError,
  NO_SUCH_MESSAGE,
  ParentNotFoundError,
  RunStoppedError,
  SCREEN_HEADERS,
  bodyIsPrivate,
  decodeEncodedWords,
  forReader,
  headersArePrivate,
  referencedIds,
  screening,
  subjectIsPrivate,
  textIsPrivate,
  withClosedLabels,
  withInternalDate,
  type Header,
  type PrivateAddresses,
  type ThreadSource,
  type ThreadVerdict,
  visiblyPrivate,
} from "./private-addresses.ts";
import { PERMISSION_DAYS, closedLabelsOf, completeByDate, dayLimitOf, draftsFromOf, dropsOf, mailboxKindOf, ownAddressesOf, readsOf, signInOf, type MailboxKind } from "./route.ts";
import { VerdictStore, type ClearEntry } from "./verdict-store.ts";

/** A message that Google's search does not find counts as not in the mailbox only when its answers are at least this old and their conversation is found. Measured live on 2026-12-28: 1.3 seconds. */
export const SEARCH_SAFE_DELAY_MS = 3_600_000;

/** So many people go into one search for conversations that a visible address closes. */
const PEOPLE = 20;
/** An address that a search can name without a sign that means something in it. */
const PLAIN_PERSON = /^[a-z0-9._+=%&'~#!$*?^`|/-]+@[a-z0-9.-]+$/;
export const NOT_CHECKED_BY_SENDER = 'NOT CHECKED: whether mail with a file comes from somebody who also stands in a conversation that a visible-address line closes. Google hides what such mail answers. The owner has to name the addresses of this account in "own_addresses" in gmail-routes.json.';

/** So many Message-IDs go into one search; measured live on 2026-12-28 for `rfc822msgid:a OR rfc822msgid:b`, with a mail in each of 20 positions. */
export const JOINT_TERMS = 20;
/** Message-IDs whose signs mean nothing in a search with OR. Any other is searched for alone. */
const PLAIN_RFC_ID = /^[A-Za-z0-9._+=$%/-]+@[A-Za-z0-9._-]+$/;

/** A file below mail from before a cut-off: no later look can change that, so it is stored. */
class StaysHiddenError extends HiddenHeadersError {}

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
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** Whether Google says, anywhere in an answer, that it left something out. */
const omits = (v: unknown): boolean => typeof v === "object" && v !== null && (Object.hasOwn(v, "omittedContent") || Object.values(v).some(omits));
/** How much Google says, anywhere in an answer, that it left out: a lower bound, and often no number. */
const omittedIn = (v: unknown): number => (typeof v !== "object" || v === null ? 0 : (Number((v as Json).omittedCount) || 0) + Object.values(v).reduce((n: number, x) => n + omittedIn(x), 0));
const MAX_PAGES = 4;
/** Google's time as a mail writes it, for the programs that read Date headers; always UTC. */
const mailDate = (v: string) => (Number.isNaN(Date.parse(v)) ? v : new Date(v).toUTCString().replace("GMT", "+0000"));

/** One message or draft as one answer of Google gave it. Never changed after it was made. */
interface Message {
  /** Gmail's message id; an edited draft gets a new one. */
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

/** Message-IDs to look for on behalf of one conversation. */
interface Lookup {
  threadId: string;
  ids: string[];
  /** A mail of the conversation that the search has to find, so that finding nothing else means something. */
  control: string;
  done: (found: Set<string> | undefined) => void;
  failed: (e: unknown) => void;
}

/** A conversation in which somebody stands together with a visible address. */
interface Standing {
  threadId: string;
  /** A sender or recipient line that Google named shows the address there, so it is no loose hit of the search. */
  seen: boolean;
}
interface Standings {
  /** Beside a visible address that closes. */
  others: Standing[];
  /** For a reader: beside one of its own. */
  own: Standing[];
}

export interface MailboxOptions {
  client: McpClient;
  list: PrivateAddresses | null;
  /** Verdicts of earlier runs; without one every conversation is checked in full. */
  store?: VerdictStore | undefined;
  /** Those of the mailbox that a second check belongs to, so that the labels are asked for once in a run. */
  closed?: ClosedLabels | undefined;
  /** The messages of the account that are left out one by one. */
  drops?: DropRules | undefined;
  /** Set for a reader: the addresses whose conversations it sees. `list` is then the one that `forReader` gives. */
  reads?: readonly string[] | undefined;
  /** Told what a check could not do for want of a setting. */
  warn?: ((line: string) => void) | undefined;
  /** What the account says it is. Anything but "personal" counts as one where Google can leave out mail unsaid. */
  kind?: MailboxKind | undefined;
  /** What a person wrote about the lists of a Workspace account. It is about lists only: no check rests on it. */
  byDate?: ReturnType<typeof completeByDate>;
  /** The default sender of the mailbox, as the settings name it. */
  draftsFrom?: string | undefined;
}

export class McpMailbox {
  /** Plain sentences for the person about the last draft; the programs print them. */
  readonly notes: string[] = [];
  readonly source: ThreadSource;
  readonly #o: MailboxOptions;
  readonly #closed: ClosedLabels | undefined;
  /** Google shows this account all mail that an agent asks for, or says what it left out. */
  readonly #whole: boolean;
  /** Answers of this run by request. A failed one is forgotten, so that a retry asks again. */
  readonly #answers = new Map<string, Promise<unknown>>();
  readonly #threads = new Map<string, readonly Message[]>();
  /** The threads whose check ended in `clear`, with exactly the content that was judged. */
  #cleared = new Map<string, readonly Message[]>();
  /** For a reader: the threads whose check found that they are not its mail. They are never shown, only remembered. */
  #others = new Map<string, readonly Message[]>();
  /** Drafts that held a file at any time in this run. */
  readonly #withFile = new Set<string>();
  /** The conversations that held a draft. */
  readonly #drafted = new Set<string>();
  /** Which messages and drafts each thread held when it was read. */
  readonly #held = new Map<string, string>();
  /** The conversations a reply link was found to lead to, by any search of this run. */
  readonly #leadsTo = new Map<string, Set<string>>();
  /** The Message-IDs that were surely found: searched for alone, or read in a message. #leadsTo also names what may be meant. */
  readonly #surelyFound = new Set<string>();
  /** The thread of each message a list named. */
  readonly #listed = new Map<string, string>();
  /** The conversations a list named, until they are cleared: only a list leaves one out by a stored `hidden`. */
  readonly #fromList = new Set<string>();
  /** Other conversations that a verdict rests on, each in the state that passed. Those in #leadsTo count too. */
  readonly #rests = new Map<string, Map<string, string>>();
  /** This mailbox checks one conversation a second time, because something changed. */
  #second = false;

  constructor(options: MailboxOptions) {
    this.#o = options;
    this.#whole = options.kind === "personal";
    const names = options.list?.closedLabels ?? [];
    this.#closed = options.closed ?? (names.length > 0 ? new ClosedLabels(names, { all: (again) => this.#labels(again), sent: () => this.#sentThread() }) : undefined);
    this.source = {
      closed: this.#closed,
      drops: options.drops,
      reads: options.reads,
      hides: async (threadId) => (await this.#thread(threadId)).some((m) => !m.whole),
      bySender: async (threadId) => (await this.#bySender(threadId, await this.#thread(threadId))) === "mine",
      slots: Number.POSITIVE_INFINITY, // the client limits its requests itself
      headers: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, this.#screened(m)])),
      unseen: (threadId) => this.#unseen(threadId),
      unchanged: (threadId, clear) => this.#unchanged(threadId, clear),
      again: () => this.#again(),
      ...(options.store && screening(options.list)
        ? { recall: (threadId: string, asked: Iterable<string>) => this.#recall(threadId, asked), remember: (threadId: string, v: ThreadVerdict) => this.#remember(threadId, v), decided: () => options.store!.save() }
        : {}),
      snippets: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, `${this.#snippets.get(m.id) ?? ""}\n${snippetOf(m)}`])),
      payloads: async (threadId) => new Map((await this.#thread(threadId)).map((m) => [m.id, payloadOf({ ...m, texts: [...m.texts, ...m.files.flatMap((f) => (f.text === undefined ? [] : [{ type: f.type, text: f.text }]))], files: [] })])),
      attachment: () => Promise.reject(new IncompleteAnswerError()), // no text is ever left to fetch by id
      threadOf: async (id) => (await this.#locate(id)).threadId,
      linkedPage: (rfcId, _pageToken, threadId) => this.#linked(rfcId, threadId), // all pages at once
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
  /** Every snippet that Google gave for a message in this run. They are checked beside the text; what is shown is ours. */
  #snippets = new Map<unknown, string>();
  /** Keeps what any answer says about a message, wherever in it that stands: its snippet, and that it has labels. */
  #note(v: unknown): void {
    if (typeof v !== "object" || v === null) return;
    const { id, messageId, snippet, labelIds } = v as Json;
    const of = messageId ?? id; // a draft names both, and its own id is no message
    if (text(snippet)) this.#snippets.set(of, `${this.#snippets.get(of) ?? ""}\n${text(snippet)}`);
    this.#closed?.saw(of, labelIds);
    for (const x of Object.values(v)) this.#note(x);
  }
  /** A fresh answer that leaves nothing out, or it throws. */
  async #call(tool: Tool, args: Json): Promise<Json> {
    this.#asking++;
    try {
      const r = await this.#o.client.call(tool, args);
      this.#note(r);
      if (omits(r)) throw new IncompleteAnswerError();
      return r;
    } finally {
      this.#asking--;
      this.#goOnWhenQuiet();
    }
  }
  #ask(tool: Tool, args: Json): Promise<Json> {
    return this.#once(`${tool} ${JSON.stringify(args)}`, () => this.#call(tool, args));
  }

  /** Every thread a search finds, with the messages Google names. Complete, or it throws. */
  async #search(q: string, view = "THREAD_VIEW_IDS_ONLY"): Promise<Json[]> {
    const { found, all } = await this.#pages(q, view);
    if (!all) throw new IncompleteAnswerError();
    return found;
  }
  /** The first pages of a search, and whether they are all. */
  async #pages(q: string, view: string): Promise<{ found: Json[]; all: boolean }> {
    const out: Json[] = [];
    let pageToken = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.#ask("search_threads", { query: q, pageSize: 50, includeTrash: true, view, ...(pageToken ? { pageToken } : {}) });
      for (const t of objects(r.threads)) {
        if (!text(t.id)) throw new IncompleteAnswerError();
        out.push(t);
      }
      pageToken = text(r.nextPageToken);
      if (!pageToken) return { found: out, all: true };
    }
    return { found: out, all: false };
  }

  /** All labels of the mailbox: the first answer of the run, or `again` a new one. */
  async #labels(again = false): Promise<Array<{ id: unknown; name: unknown }>> {
    return objects((await (again ? this.#call("list_labels", {}) : this.#ask("list_labels", {}))).labels).map((l) => ({ id: l.labelId, name: l.name }));
  }
  /** The messages of a conversation that holds a sent one. */
  async #sentThread(): Promise<Json[]> {
    const [t] = objects((await this.#call("search_threads", { query: "in:sent", pageSize: 1, view: "THREAD_VIEW_IDS_ONLY" })).threads);
    return t ? objects((await this.#call("get_thread", { threadId: text(t.id), messageFormat: "METADATA_ONLY" })).messages) : [];
  }
  /** Throws when a received or sent message of the answer carries a closed label. */
  async #assertOpen(t: Json): Promise<void> {
    if (await this.#closed?.holds(objects(t.messages))) throw new ClosedLabelError();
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

  /** A message or draft from one answer, without its raw form. */
  #visible(m: Json, draft = false): Message {
    const [id, threadId] = [text(draft ? m.messageId : m.id), text(m.threadId)];
    if (!id || !threadId) throw new IncompleteAnswerError();
    const names = new Map(objects(m.addressDisplayNames).map((n) => [text(n.emailAddress), text(n.displayName)]));
    const written = (addresses: string[]) => addresses.map((a) => (names.get(a) ? `"${names.get(a)!.replace(/["\\]/g, "")}" <${a}>` : mailboxes(a).addresses[0] === a ? a : `<${a}>`)).join(", ");
    const headers = Object.entries({
      From: written(m.sender ? [text(m.sender)] : []),
      To: written(strings(m.toRecipients)),
      Cc: written(strings(m.ccRecipients)),
      Bcc: written(strings(m.bccRecipients)),
      Subject: text(m.subject),
      Date: mailDate(text(m.date)),
    }).flatMap(([name, value]) => (value ? [{ name, value }] : []));
    return {
      id,
      threadId,
      ...(draft ? { draftId: text(m.id) } : {}),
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

  /**
   * The content of a message or draft: read once in a run and frozen, raw when Google gives that, else as far as
   * it is visible. `outline` is what the thread says about a received message, for the fields that an answer
   * leaves out: a received message never changes under its id. A draft does, so it gets none.
   */
  async #content(id: string, draft: boolean, outline: Json = {}): Promise<Message> {
    const { r, raw } = await this.#once(`content ${id}`, async () => {
      const read = async (messageFormat: string) => {
        const r = await this.#call(draft ? "get_draft" : "get_message", { [draft ? "draftId" : "messageId"]: id, messageFormat });
        if (r.id !== id) throw new IncompleteAnswerError();
        return r;
      };
      try {
        const r = await read("RAW");
        return { r, raw: readMime(r.raw) };
      } catch (e) {
        if (!(e instanceof ToolRefusedError) || !["", "INVALID_ARGUMENT"].includes(e.reason)) throw e;
        if (draft) this.#withFile.add(id);
        return { r: await read("FULL_CONTENT"), raw: undefined };
      }
    });
    const m = this.#visible({ ...outline, ...r }, draft);
    if (raw) {
      const { headers, texts, files } = raw;
      return frozen({ ...m, headers, texts, files: files.map((f, i) => ({ id: "", filename: f.filename, type: f.type, partId: String(i), ...(f.text === undefined ? {} : { text: f.text }) })), whole: true });
    }
    // A message can have no text at all; one that has a snippet but no text was not sent whole.
    if (m.texts.length === 0 && text(r.snippet).trim()) throw new IncompleteAnswerError();
    if (!draft && !headerOf(m.headers, "From")) throw new IncompleteAnswerError();
    return frozen(m);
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
  async #thread(threadId: string): Promise<readonly Message[]> {
    return this.#once(`thread ${threadId}`, async () => {
      let t = await this.#call("get_thread", { threadId, messageFormat: "METADATA_ONLY" });
      await this.#assertOpen(t);
      let drafts: Json[] = [];
      if (!holdsNoDraft(t)) {
        this.#drafted.add(threadId);
        drafts = (await this.#drafts()).filter((d) => d.threadId === threadId); // before the thread, see #lastLook
        t = await this.#call("get_thread", { threadId, messageFormat: "METADATA_ONLY" });
        await this.#assertOpen(t);
      }
      const messages = objects(t.messages);
      this.#held.set(threadId, heldBy(threadId, t, drafts));
      const outline = [...messages.map((m) => this.#visible({ threadId, ...m })), ...drafts.map((d) => this.#visible({ ...d, messageId: text(d.messageId) || "unknown" }, true))];
      if (screening(this.#o.list) && outline.some((m) => m.headers.length > 0 && headersArePrivate(this.#screened(m), this.#o.list))) return outline;
      const all = await Promise.all([...messages.map((m) => this.#content(text(m.id), false, { threadId, ...m })), ...drafts.map((d) => this.#content(text(d.id), true))]);
      // The content has to be of this thread and, for a draft, of the version that the list names.
      if (all.some((m, i) => m.threadId !== threadId || m.id !== outline[i]!.id)) throw new IncompleteAnswerError();
      this.#threads.set(threadId, all);
      return all;
    });
  }

  /** The last step of a full check. Only then, and only when it ended in clear, is the content cleared. */
  async #unchanged(threadId: string, clear: boolean): Promise<void> {
    const judged = this.#threads.get(threadId);
    const links = (judged ?? []).flatMap((m) => referencedIds(m.headers)).flatMap((id) => [...(this.#leadsTo.get(id) ?? [])]);
    const own = new Set([threadId, ...links]);
    await this.#lastLook(threadId, new Map([...(this.#rests.get(threadId) ?? []), ...[...own].map((t) => [t, this.#held.get(t) ?? ""] as const)]), own);
    if (judged) (clear ? this.#cleared : this.#others).set(threadId, judged);
  }

  /**
   * The one last look, for a full check and for a stored verdict: after the last other request for the conversation,
   * everything its verdict rests on is asked for once more, itself included, and holds what it held when it passed.
   * What a conversation holds is only ever taken from get_thread: a search can lag behind. Google leaves drafts out of
   * a thread and counts them (measured 2026-12-28), so a messageCount that equals the messages returned says that there
   * is no draft and that none was held back. When it does not, the drafts are listed after the threads, and
   * messageCount can only fit when Google returned every message.
   * A closed label in `own`, the conversation and those it links to, closes it. One in any other that a joint search
   * found says nothing about this one, so it counts as a change.
   */
  async #lastLook(threadId: string, rests: Map<string, string>, own: Set<string>): Promise<Map<string, Json>> {
    const threads = new Map(await Promise.all([...rests.keys()].map(async (t) => [t, await this.#look(t)] as const)));
    const drafts = [...threads.values()].every(holdsNoDraft) ? [] : await this.#draftsNow();
    for (const [t, held] of rests) {
      const inIt = drafts.filter((d) => d.threadId === t);
      const now = threads.get(t)!;
      if (this.#closed && ((await this.#closed.holds(objects(now.messages))) || (await this.#draftIsClosed(inIt)))) throw own.has(t) ? new ClosedLabelError() : new ChangedError();
      if (Number(now.messageCount) !== objects(now.messages).length + inIt.length || heldBy(t, now, inIt) !== held) throw new ChangedError();
    }
    // The last answers can bring a snippet that no answer had before. Those of the conversations it links to do not count.
    for (const m of objects(threads.get(threadId)!.messages)) if (textIsPrivate(this.#snippets.get(m.id), this.#o.list)) throw new PrivateSnippetError();
    return threads;
  }
  /** Whether one of these listed drafts carries a closed label now. */
  async #draftIsClosed(drafts: Json[]): Promise<boolean> {
    const closed = await Promise.all(
      drafts.map(async (d) => {
        const now = await this.#call("get_draft", { draftId: text(d.id), messageFormat: "METADATA_ONLY" });
        if (now.id !== d.id || now.messageId !== d.messageId) throw new ChangedError();
        return this.#closed!.draftHolds(now);
      }),
    );
    return closed.includes(true);
  }
  /** The last looks that wait for a quiet moment, so that conversations which rest on the same one share it. */
  #looks = new Map<string, PromiseWithResolvers<Json>>();
  /** The thread as it is after this call. */
  #look(threadId: string): Promise<Json> {
    const look = this.#looks.get(threadId) ?? Promise.withResolvers<Json>();
    this.#looks.set(threadId, look);
    this.#goOnWhenQuiet();
    return look.promise;
  }
  /** For the one fresh check after a change: a mailbox that knows nothing yet and clears for this one. */
  #again(): ThreadSource {
    const next = new McpMailbox({ ...this.#o, closed: this.#closed });
    next.#cleared = this.#cleared;
    next.#others = this.#others;
    next.#snippets = this.#snippets;
    next.#second = true;
    return next.source;
  }

  /** The content a command may use: that of a cleared thread, or, when no list is in force, of the thread as it is read. */
  async #shown(threadId: string): Promise<readonly Message[]> {
    const m = screening(this.#o.list) ? this.#cleared.get(threadId) : await this.#thread(threadId);
    if (!m) throw new IncompleteAnswerError();
    return m;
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
      const d = unknown ? (await this.#drafts()).find((x) => x.messageId === id) : undefined;
      if (d) return { threadId: text(d.threadId) };
      throw e;
    }
  }

  /**
   * The messages a reply link leads to. One that the judged thread carries itself is judged there, in the open, so
   * nothing is searched for; a second copy elsewhere is a named limit (docs/google-mcp-route.md). Any other is
   * searched for: together with those of the other conversations of the run, else alone.
   */
  async #linked(rfcId: string, threadId = ""): Promise<unknown> {
    if (/[{}()"]/.test(rfcId)) throw new IncompleteAnswerError(); // signs that mean something in a search: what it finds is no answer
    const here = this.#threads.get(threadId)?.find((m) => !m.draftId && rfcIdOf(m) === rfcId);
    if (here) return { messages: [{ id: here.id, threadId }] };
    if (!this.#whole) return this.#linkedAlone(rfcId, threadId);
    const { old, youngest } = this.#answersTo(rfcId, threadId);
    const control = old && youngest ? rfcIdOf(youngest) : "";
    if (control && PLAIN_RFC_ID.test(rfcId) && PLAIN_RFC_ID.test(control)) {
      const found = await this.#lookUp({ threadId, ids: [rfcId], control });
      if (found) return this.#leads(rfcId, threadId, found);
    }
    return this.#linkedAlone(rfcId, threadId);
  }
  async #linkedAlone(rfcId: string, threadId: string): Promise<unknown> {
    const messages = (await this.#search(`rfc822msgid:${rfcId}`, "THREAD_VIEW_METADATA_ONLY")).flatMap((t) => {
      const named = objects(t.messages);
      if (named.length === 0) throw new IncompleteAnswerError();
      return named.map((m) => ({ id: text(m.id), threadId: text(t.id) }));
    });
    if (messages.length === 0) {
      if (!this.#whole || !(await this.#searchKnowsAnswers(rfcId, threadId))) throw new ParentNotFoundError();
      return NO_SUCH_MESSAGE;
    }
    this.#surelyFound.add(rfcId);
    this.#leadTo(rfcId, messages.map((m) => m.threadId));
    return { messages };
  }

  /**
   * Whether the search would know the message `rfcId` by now, if the mailbox held it. A search names messages of
   * the whole conversation, so a hit does not say which of them is indexed (measured 2026-12-28). The age says
   * it: EVERY message of this thread that answers `rfcId` has to be older than the safe delay by itself, and the
   * search has to find the thread by the youngest of them. Nothing vouches for a draft.
   */
  async #searchKnowsAnswers(rfcId: string, threadId: string): Promise<boolean> {
    const { old, youngest } = this.#answersTo(rfcId, threadId);
    const own = old && youngest && rfcIdOf(youngest);
    return !!own && (await this.#search(`rfc822msgid:${own}`)).some((t) => t.id === threadId);
  }

  /** The messages of a thread that answer `rfcId`: whether each is old enough for the search, and the youngest. */
  #answersTo(rfcId: string, threadId: string): { old: boolean; youngest: Message | undefined } {
    const answers = (this.#threads.get(threadId) ?? []).filter((m) => referencedIds(m.headers).includes(rfcId));
    const received = (m: Message) => (m.internalDate ? Number(m.internalDate) : Number.NaN);
    return { old: answers.every((m) => !m.draftId && oldEnough(m.internalDate)), youngest: answers.toSorted((a, b) => received(b) - received(a))[0] };
  }

  // ── one search for the reply links of several conversations ─────────────────────────────────────

  #asking = 0;
  #lookups: Lookup[] = [];
  /** The conversations that the joint search found. Nothing: it proves nothing for this one. */
  #lookUp(l: Omit<Lookup, "done" | "failed">): Promise<Set<string> | undefined> {
    return new Promise((done, failed) => {
      this.#lookups.push({ ...l, done, failed });
      this.#goOnWhenQuiet();
    });
  }
  /** Once no other answer is awaited: the search for the links of all conversations, and after the last search the last looks. */
  #goOnWhenQuiet(): void {
    if (this.#lookups.length + this.#looks.size + this.#people.size === 0) return;
    setTimeout(() => {
      if (this.#asking > 0) return;
      const people = [...this.#people];
      this.#people.clear();
      for (let i = 0; i < people.length; i += PEOPLE) void this.#askFor(people.slice(i, i + PEOPLE));
      if (this.#lookups.length === 0) {
        if (people.length > 0) return; // the last looks come after the last search
        const looks = this.#looks;
        this.#looks = new Map();
        for (const [threadId, look] of looks) this.#call("get_thread", { threadId, messageFormat: "FULL_CONTENT" }).then(look.resolve, look.reject);
        return;
      }
      const waiting = this.#lookups;
      this.#lookups = [];
      const size = (group: Lookup[]) => new Set(group.flatMap((l) => [...l.ids, l.control])).size;
      // Where a Message-ID is hidden, a joint search cannot tell why it found the conversation (see `known` below), so
      // that conversation gets a search of its own.
      const kinds = Map.groupBy(waiting, (l) => (this.#threads.get(l.threadId)?.some((m) => !rfcIdOf(m)) ? l.threadId : ""));
      for (const kind of kinds.values()) {
        const groups: Lookup[][] = [];
        for (const l of kind) {
          const open = groups.at(-1);
          if (open && size([...open, l]) <= JOINT_TERMS) open.push(l);
          else groups.push([l]);
        }
        for (const group of groups) void this.#searchTogether(group);
      }
    }, 0);
  }
  /**
   * `rfc822msgid:a OR rfc822msgid:b ...`. The controls stand last, so a search that Google cuts off is noticed.
   * It only says which conversations to look at, never what they hold.
   */
  async #searchTogether(group: Lookup[]): Promise<void> {
    try {
      const controls = new Set(group.map((l) => l.control));
      const terms = [...new Set(group.flatMap((l) => l.ids))].filter((id) => !controls.has(id));
      const found = new Set((await this.#search([...terms, ...controls].map((id) => `rfc822msgid:${id}`).join(" OR "))).map((t) => text(t.id)));
      // Found through its own control, and not because another conversation answers one of its messages.
      const known = (l: Lookup) => {
        const others = group.some((o) => o.threadId !== l.threadId);
        const messages = this.#threads.get(l.threadId) ?? [];
        return found.has(l.threadId) && (!others || (messages.length > 0 ? messages.every((m) => rfcIdOf(m) && !terms.includes(rfcIdOf(m))) : group.every((o) => found.has(o.threadId))));
      };
      for (const l of group) l.done(known(l) ? found : undefined);
    } catch (e) {
      for (const l of group) l.failed(e);
    }
  }
  // ── who sent mail whose reply links are hidden ──────────────────────────────────────────────────

  readonly #people = new Map<string, PromiseWithResolvers<Standings>>();
  /** Where this person stands together with a visible address. */
  #standings(person: string): Promise<Standings> {
    return this.#once(`person ${person}`, () => {
      if (!PLAIN_PERSON.test(person)) return Promise.reject(new IncompleteAnswerError());
      const waits = Promise.withResolvers<Standings>();
      this.#people.set(person, waits);
      this.#goOnWhenQuiet();
      return waits.promise;
    });
  }
  async #askFor(people: Array<[person: string, waits: PromiseWithResolvers<Standings>]>): Promise<void> {
    const names = people.map(([p]) => p);
    const formsOf = (entries: ReadonlyArray<{ norm: string; written?: string }> = []) => [...new Set(entries.flatMap((e) => [e.norm, ...(e.written ? [e.written] : [])]))];
    try {
      const [others, own] = await Promise.all([this.#beside(names, formsOf(this.#o.list?.entries.filter((e) => e.visible))), this.#beside(names, formsOf(this.#o.list?.reads?.entries))]);
      for (const [person, waits] of people) {
        const [a, b] = [others.get(person), own.get(person)];
        if (a && b) waits.resolve({ others: a, own: b });
        else waits.reject(new IncompleteAnswerError());
      }
    } catch (e) {
      for (const [, waits] of people) waits.reject(e);
    }
  }
  /**
   * Where each of these people stands beside one of these addresses: in one message, whose sender or recipients name both or
   * whose text names the address. The answer for a person is the one that a search for that person alone gives, whoever
   * else is asked about in the run. A search for several only saves requests: when it finds nothing, that holds for all of
   * them, and when a message that Google names shows both, that is sure. A hit says nothing more, because Google names only
   * five messages of a conversation and no text, so those who are still open are asked about again in smaller groups, and
   * in the end alone. No entry: nobody can say, because the search did not come to an end.
   */
  async #beside(people: string[], addresses: string[]): Promise<Map<string, Standing[]>> {
    const out = new Map<string, Standing[]>();
    if (addresses.length === 0) return new Map(people.map((p) => [p, []]));
    const anywhere = (address: string) => ["from", "to", "cc", "bcc"].map((op) => `${op}:${address}`);
    const group = (terms: string[]) => `(${terms.join(" OR ")})`;
    const ask = async (who: string[]): Promise<void> => {
      const { found, all } = await this.#pages(`${group(who.flatMap(anywhere))} ${group(addresses.flatMap((a) => [...anywhere(a), `"${a}"`]))}`, "THREAD_VIEW_METADATA_ONLY");
      if (found.length === 0 && all) return who.forEach((p) => out.set(p, []));
      const named = found.map((t) => ({ threadId: text(t.id), messages: objects(t.messages).map((m) => new Set([text(m.sender), ...strings(m.toRecipients), ...strings(m.ccRecipients), ...strings(m.bccRecipients)].map((a) => a.toLowerCase()))) }));
      // Letter for letter as it was searched for: another form would be sure here and unknown to a search for one alone.
      const together = (messages: Array<Set<string>>, person: string) => messages.some((m) => m.has(person) && addresses.some((a) => m.has(a)));
      const [one] = who;
      if (who.length === 1 && one) {
        if (found.length > 0) out.set(one, named.map((t) => ({ threadId: t.threadId, seen: together(t.messages, one) })));
        return;
      }
      for (const p of who) {
        const sure = named.filter((t) => together(t.messages, p)).map((t) => ({ threadId: t.threadId, seen: true }));
        if (sure.length > 0) out.set(p, sure);
      }
      const open = who.filter((p) => !out.has(p));
      if (open.length === 0) return;
      if (open.length < who.length) return ask(open);
      const half = Math.ceil(open.length / 2);
      await Promise.all([ask(open.slice(0, half)), ask(open.slice(half))]);
    };
    await ask(people);
    return out;
  }
  /** Whether the rules in force ask about senders at all; the key of the store covers what this depends on. */
  #asksSenders = () => !!this.#o.list && (!!this.#o.list.reads || this.#o.list.entries.some((e) => e.visible));
  /**
   * What the senders of the mail with hidden headers in a thread say about it: `closed`, because one of them stands beside
   * a visible address elsewhere; for a reader `mine`, when that is its own address and no other. Undefined: nothing sure.
   * For mail that the owner sent, its recipients count.
   */
  async #bySender(threadId: string, messages: readonly Message[]): Promise<"closed" | "mine" | undefined> {
    const hidden = messages.filter((m) => !m.whole && !m.draftId);
    const { own } = this.#o.list ?? {};
    if (hidden.length === 0 || !this.#asksSenders()) return undefined;
    if (!own) {
      this.#o.warn?.(NOT_CHECKED_BY_SENDER);
      return undefined;
    }
    const owner = listOf(own);
    const isOwn = (a: string) => isListed(a, owner);
    const inHeader = (m: Message, ...names: string[]) => names.flatMap((n) => mailboxes(headerOf(m.headers, n)).addresses);
    const people = hidden.flatMap((m) => (inHeader(m, "From").some(isOwn) ? inHeader(m, "To", "Cc", "Bcc").filter((a) => !isOwn(a)) : inHeader(m, "From")));
    const all = await Promise.all([...new Set(people.map((a) => a.toLowerCase()))].map((p) => this.#standings(p)));
    const elsewhere = (s: Standing) => s.threadId !== threadId;
    if (all.some((s) => s.others.some(elsewhere))) return "closed";
    return all.some((s) => s.own.some((x) => elsewhere(x) && x.seen)) ? "mine" : undefined;
  }

  /** Whether a conversation that a joint search found may be linked to: the header rules, asked once in a run. */
  #mayBeLinked(threadId: string): Promise<boolean> {
    return this.#once(`linked ${threadId}`, async () => {
      const messages = await this.#thread(threadId).catch((e: unknown) => {
        if (e instanceof ClosedLabelError) return undefined;
        throw e;
      });
      if (!messages || messages.some((m) => headersArePrivate(this.#screened(m), this.#o.list))) return false;
      await this.#unseen(threadId);
      return true;
    });
  }
  /**
   * What a conversation that a joint search found holds, when it may be linked to; undefined when it may not. A stored
   * verdict says so without reading it, for exactly the messages it held then: the last look proves that it still does.
   * The second check after a change reads it.
   */
  async #passes(threadId: string): Promise<string | undefined> {
    const stored = this.#threads.has(threadId) || this.#second || this.#o.reads ? undefined : this.#o.store?.get(threadId);
    // Not when it holds mail with hidden headers: who sent that is asked about in every run.
    const entry = stored && typeof stored !== "string" && !stored.files?.some(([t]) => t === threadId) ? stored : undefined;
    if (entry) return stateOf(entry);
    return (await this.#mayBeLinked(threadId)) ? this.#held.get(threadId) : undefined;
  }

  /**
   * What a joint search found, for one Message-ID. It does not say which id led where, so the verdict rests on every
   * conversation it found, also on those that ask. If one may not be linked to, the id is searched for alone, so that
   * no other conversation is hidden for it.
   */
  async #leads(rfcId: string, threadId: string, found: Set<string>): Promise<unknown> {
    const rests = this.#rests.get(threadId) ?? new Map<string, string>();
    this.#rests.set(threadId, rests);
    for (const t of found) {
      if (t === threadId) continue;
      const held = await this.#passes(t).catch((e: unknown) => rethrowStop(e));
      if (!held) return this.#linkedAlone(rfcId, threadId);
      rests.set(t, held);
      const messages = this.#threads.get(t) ?? [];
      if (messages.some((m) => rfcIdOf(m) === rfcId)) this.#surelyFound.add(rfcId);
      if (messages.some((m) => !rfcIdOf(m) || rfcIdOf(m) === rfcId)) this.#leadTo(rfcId, [t]);
    }
    // A reader has to know which conversation the link leads to, because it can make this one its mail.
    if (this.#o.reads && [...found].some((t) => t !== threadId && this.#mayHold(t, [rfcId]))) return this.#linkedAlone(rfcId, threadId);
    return NO_SUCH_MESSAGE; // none that is private: each passed, and gets its last look
  }
  /** Whether a conversation that was read holds a message with one of these Message-IDs, or one whose own is hidden. */
  #mayHold(threadId: string, rfcIds: string[]): boolean {
    return (this.#threads.get(threadId) ?? []).some((m) => !rfcIdOf(m) || rfcIds.includes(rfcIdOf(m)));
  }
  #leadTo(rfcId: string, threads: string[]): void {
    this.#leadsTo.set(rfcId, new Set([...(this.#leadsTo.get(rfcId) ?? []), ...threads]));
  }

  // ── verdicts of earlier runs ────────────────────────────────────────────────────────────────────

  /**
   * Whether an earlier full check of this conversation still holds. Its links are searched for again, because the mail
   * they name can arrive late, and all that this rests on gets the same last look as in a full check: it has to hold
   * exactly the same messages and no draft. Everything that is then shown comes from that last answer and has passed
   * every rule that needs no request. The stored verdict stands only for the headers this answer does not show, and for
   * the links. A changed conversation throws ChangedError; nothing means: check in full.
   */
  async #recall(threadId: string, asked: Iterable<string>): Promise<"clear" | "other" | "hidden" | "unseen" | undefined> {
    const entry = this.#o.store!.get(threadId);
    const listed = this.#fromList.has(threadId);
    if (!entry) return undefined;
    if (typeof entry === "string") return listed ? entry : undefined;
    // Whether mail with hidden headers is a reader's own can change with every mail of its sender: checked in full.
    if (entry.files && this.#o.reads) return undefined;
    this.#fromList.delete(threadId);
    const wanted = [...new Set(asked)];
    if (wanted.some((id) => !entry.ids.includes(id))) return undefined;
    // A message that is read by its id is shown with all its headers: Reply-To counts for an answer.
    const whole = listed ? [] : wanted;
    const [readers] = await Promise.all([entry.readers, whole].map((ids) => Promise.all(ids.map((id) => this.#content(id, false, { threadId })))));
    const rests = new Map([[threadId, stateOf(entry)], ...entry.links]);
    if (readers!.length > 0 && !(await this.#linksStillHold(threadId, readers!, rests))) return undefined;
    const looked = await this.#lastLook(threadId, rests, new Set([threadId, ...entry.links.map(([t]) => t)]));
    const now = objects(looked.get(threadId)!.messages);
    // The link to a mail that was not found counts only when every answer is old enough for the search, by the clock of now.
    if (readers!.length > 0 && !now.every((m) => oldEnough(text(m.internalDate)))) return undefined;
    if (entry.other) return "other";
    const messages = await Promise.all(now.map(async (m) => (whole.includes(text(m.id)) ? this.#content(text(m.id), false, { threadId, ...m }) : this.#visible({ threadId, ...m }))));
    if (messages.some((m) => m.threadId !== threadId || !headerOf(m.headers, "From"))) return undefined;
    // Who sent mail with hidden headers is asked about in every run: that person can have written to a visible address since.
    // The same for the mail that the conversation answers. All these questions wait for each other and go into one search.
    const senders = (entry.files ?? []).map(([t, ids]) => {
      const mail = objects(looked.get(t)?.messages).filter((m) => ids.includes(text(m.id)));
      return mail.length === ids.length ? this.#bySender(t, mail.map((m) => this.#visible({ threadId: t, ...m }))) : Promise.resolve("closed" as const);
    });
    if ((await Promise.all(senders)).some(Boolean)) return undefined;
    if (visiblyPrivate(messages.map((m) => ({ headers: this.#screened(m), texts: m.texts.map((t) => t.text) })), this.#o.list!)) return undefined;
    this.#cleared.set(threadId, frozen(messages));
    return "clear";
  }
  /** Search again for what the links name, and add every conversation found to what the verdict rests on. */
  async #linksStillHold(threadId: string, readers: Message[], rests: Map<string, string>): Promise<boolean> {
    if (!this.#whole) return false;
    const ids = [...new Set(readers.flatMap((m) => referencedIds(m.headers)))];
    const control = rfcIdOf(readers[0]!);
    if (readers.some((m) => !m.whole || m.threadId !== threadId) || ![...ids, control].every((id) => PLAIN_RFC_ID.test(id)) || new Set([...ids, control]).size > JOINT_TERMS) return false;
    const found = await this.#lookUp({ threadId, ids, control });
    if (!found) return false;
    for (const t of found) {
      const before = rests.get(t);
      const held = before ?? (await this.#passes(t));
      if (!held) return false;
      // For a reader: a mail that was not there before can make this conversation its mail.
      if (!before && this.#o.reads && this.#mayHold(t, ids)) return false;
      rests.set(t, held);
    }
    return true;
  }
  #remember(threadId: string, v: ThreadVerdict): void {
    const store = this.#o.store!;
    const other = v.state === "private" && v.rule === "reader";
    const messages = (other ? this.#others : this.#cleared).get(threadId);
    // What is not a reader's mail can become it with the next message, so it is kept like a clear one: for these messages only.
    // A draft can be the reason, and a draft goes away; so a conversation that holds one, or leads to one, is checked each time.
    // The owner can take a label off again, so it is looked at each time too.
    const lasts = v.state === "private" ? v.rule !== "labels" && !other && (v.rule === "links" ? this.#drafted.size === 0 : !this.#drafted.has(threadId)) : v.state === "unchecked" && v.cause instanceof StaysHiddenError && !this.#drafted.has(threadId);
    if (lasts) return store.set(threadId, v.state === "private" ? "hidden" : "unseen");
    if ((v.state !== "clear" && !other) || !messages || messages.some((m) => m.draftId)) return store.set(threadId, undefined);
    const own = new Set(messages.map(rfcIdOf));
    const leaving = [...new Set(messages.flatMap((m) => referencedIds(m.headers)))].filter((id) => !own.has(id));
    const links = new Set(leaving.flatMap((id) => [...(this.#leadsTo.get(id) ?? [])]).filter((t) => t !== threadId));
    if ([...links].some((t) => this.#drafted.has(t))) return store.set(threadId, undefined);
    // Every sender that was asked about on the way counts: in this conversation, and in those that it answers.
    const files = (this.#asksSenders() ? [threadId, ...links] : []).flatMap((t): Array<[string, string[]]> => {
      const hidden = (t === threadId ? messages : (this.#threads.get(t) ?? [])).filter((m) => !m.whole && !m.draftId).map((m) => m.id);
      return hidden.length > 0 ? [[t, hidden]] : [];
    });
    store.set(threadId, {
      ids: messages.map((m) => m.id).sort(),
      ...(other ? { other: true as const } : {}),
      ...(files.length > 0 ? { files } : {}),
      links: [...links].map((t) => [t, this.#held.get(t) ?? ""]),
      ...(leaving.some((id) => !this.#surelyFound.has(id)) ? { gone: true as const } : {}),
      // The first message that names an id names the fewest others.
      readers: [...new Set(leaving.map((id) => messages.find((m) => referencedIds(m.headers).includes(id))!.id))],
    });
  }

  // ── what a refused raw message hides ────────────────────────────────────────────────────────────

  /** Throws when a header that Google hides in this thread could make it private. */
  async #unseen(threadId: string): Promise<void> {
    if ((await this.#bySender(threadId, await this.#thread(threadId))) === "closed") throw new ClosedSenderError();
    const { noAiDomains = [] } = this.#o.list ?? {};
    const entries = (this.#o.list?.entries ?? []).filter((e) => !e.visible);
    if (entries.length + noAiDomains.length === 0) return; // closed labels and visible addresses ask nothing of a hidden header
    const messages = await this.#thread(threadId);
    const hidden = messages.filter((m) => !m.whole);
    if (messages.some((m) => m.draftId && this.#withFile.has(m.draftId))) throw new HiddenHeadersError(); // Google names neither its files nor its time
    if (hidden.length === 0) return;
    // In whole seconds, as Gmail shows them: the second of the cut-off itself does not count as later.
    const later = (m: Message) => entries.every((e) => e.before !== undefined && /^\d+$/.test(m.internalDate ?? "") && Math.floor(Number(m.internalDate) / 1000) > Math.floor(e.before / 1000));
    // A draft without a file was read whole: the shared rules judge it, and count its missing time as earlier.
    if (!messages.every((m) => m.draftId || later(m))) throw new StaysHiddenError();
    if (noAiDomains.length === 0) return;
    const noAi = hidden.some((m) => subjectIsPrivate(decodeEncodedWords(headerOf(m.headers, "Subject"))));
    if (noAi || messages.some((m) => m.texts.some((t) => bodyIsPrivate(t.text)))) throw new HiddenHeadersError();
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
        const name = (await this.#labels()).find((l) => l.id === id)?.name;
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
    this.#omitted = undefined;
    let pageToken = "";
    // Every page but an empty one brings at least a message a thread; a few empty ones are allowed for.
    const pages = Math.ceil(max / 50) + MAX_PAGES;
    for (let page = 0; page === 0 || (pageToken && out.length < max); page++) {
      if (page === pages) throw new Error("Google's list did not come to an end; nothing is shown. Try a narrower search.");
      const r = await this.#o.client.call("search_threads", {
        ...(query ? { query } : {}),
        pageSize: Math.min(50, max),
        view: "THREAD_VIEW_METADATA_ONLY",
        ...(/\bin:(?:trash|anywhere)\b/.test(query) ? { includeTrash: true } : {}),
        ...(pageToken ? { pageToken } : {}),
      });
      this.#note(r);
      if (omits(r)) {
        this.#omitted = 0;
        omitted += omittedIn(r);
      }
      for (const t of objects(r.threads)) {
        this.#fromList.add(text(t.id));
        if (objects(t.messages).length === 0) this.#unnamed.add(text(t.id));
        for (const m of objects(t.messages)) {
          if (!text(m.id) || !text(t.id)) throw new IncompleteAnswerError();
          out.push({ id: text(m.id), threadId: text(t.id), date: text(m.date) });
          this.#listed.set(text(m.id), text(t.id));
        }
      }
      pageToken = text(r.nextPageToken);
    }
    if (this.#omitted !== undefined) this.#omitted = omitted;
    return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, max).map(({ id, threadId }) => ({ id, threadId }));
  }

  /** The conversations that a list found, but of which Google named no message. */
  readonly #unnamed = new Set<string>();
  /** How many conversations Google said it left out of the last list; undefined when it said nothing. */
  #omitted: number | undefined;
  /** Why the lists of this run cannot be called complete, or nothing. */
  incomplete(): string | undefined {
    // How much Google held back is something about other mail.
    if (this.#o.reads && this.#unnamed.size + (this.#omitted === undefined ? 0 : 1) > 0) return "Google did not name all mail that matches, so it is not certain that this is complete.";
    const why = [
      ...(this.#o.client.approvalNeeded ? ["Google wants a person's approval before an agent reads a part of this mail, and that part is missing."] : []),
      ...(this.#unnamed.size > 0 ? [`Google found ${this.#unnamed.size} conversation${this.#unnamed.size === 1 ? "" : "s"} without naming a message of ${this.#unnamed.size === 1 ? "it" : "them"}, so nothing of ${this.#unnamed.size === 1 ? "it" : "them"} is shown.`] : []),
      ...(this.#omitted === undefined ? [] : [`Google left out ${this.#omitted > 0 ? `at least ${this.#omitted} more conversation${this.#omitted === 1 ? "" : "s"}` : "conversations"} by its own filters.`]),
      ...(this.#o.kind === "workspace" && this.#o.byDate !== "yes" ? ["On a Workspace account Google can leave out mail from outside the organisation without saying so, so it is not certain that this is complete."] : []),
      ...(this.#o.byDate === "over" ? ["The date in lists_complete_until is over."] : []),
      ...(this.#o.byDate === "too far" ? [`The date in lists_complete_until does not count, because it ends more than ${PERMISSION_DAYS} full days from now, longer than Google keeps a permission.`] : []),
      ...(this.#o.kind === undefined ? ['This account does not say what it is, so it is not certain that this is complete. The owner has to add "mailbox": "personal" or "mailbox": "workspace" to it in gmail-routes.json.'] : []),
    ];
    return why.length > 0 ? why.join(" ") : undefined;
  }

  async getMessage(id: string): Promise<Json> {
    const m = (await this.#shown((await this.#locate(id)).threadId)).find((x) => x.id === id);
    if (!m) throw new IncompleteAnswerError();
    return resourceOf(m);
  }

  async listDrafts(): Promise<Json[]> {
    return (await this.#drafts()).map((d) => ({ id: d.id, message: { id: d.messageId, threadId: d.threadId } }));
  }

  /** A draft for a command to show. */
  async getDraft(draftId: string): Promise<Json> {
    const d = (await this.#drafts()).find((x) => x.id === draftId);
    const m = d && (await this.#shown(text(d.threadId))).find((x) => x.draftId === draftId);
    if (!m) throw new IncompleteAnswerError();
    return { id: draftId, message: resourceOf(m) };
  }

  /**
   * A draft for the scripts, which compare drafts before they check the few they name: the object that the check
   * will then judge.
   */
  async #draftToCompare(draftId: string): Promise<Json> {
    return { id: draftId, message: resourceOf(await this.#content(draftId, true)) };
  }

  /**
   * Makes a draft from the MIME message the plugin built, reads it back
   * and leaves in `notes` what the owner has to know. Google writes the sender and the reply headers itself.
   */
  async writeDraft(message: { raw?: string | null | undefined; threadId?: string | null | undefined }): Promise<Json> {
    const mime = readMime(message.raw);
    const header = (name: string) => decodeEncodedWords(headerOf(mime.headers, name));
    const answered = message.threadId ? (await this.#shown(message.threadId)).find((m) => m.id === this.#answering) : undefined;
    if (message.threadId && !answered) throw new Error("the message this reply answers was not read in this run; no draft was made");
    const checked = await this.#judgeSender(mime, message.threadId);
    if (checked && !checked.confirmation.use()) throw new SenderError("REFUSED: the owner's confirmation was used already, or it cannot be marked as used. No draft was made.");

    const body = mime.texts.find((t) => t.type === "text/plain")?.text;
    const htmlBody = mime.texts.find((t) => t.type === "text/html")?.text;
    const [to, cc] = ["To", "Cc"].map((name) => headerOf(mime.headers, name)).map((value, i) => (value ? addressesAsked(["To", "Cc"][i]!, value) : []));
    const made = await this.#o.client.call("create_draft", {
      ...(answered ? { replyToMessageId: answered.id } : {}),
      to,
      ...(cc!.length > 0 ? { cc } : {}),
      subject: header("Subject"),
      ...(body ? { body } : {}),
      ...(htmlBody ? { htmlBody } : {}),
      ...(mime.files.length > 0 ? { attachments: mime.files.map(attachmentOf) } : {}),
    });
    for (const known of [this.#threads, this.#cleared]) known.delete(text(made.threadId));
    for (const key of ["drafts", `thread ${text(made.threadId)}`]) this.#answers.delete(key);
    const draftId = text(made.id);
    if (!draftId) throw new Error("Google did not name the draft it made; look in the Drafts folder before trying again");

    this.notes.length = 0;
    const stored = await this.#content(draftId, true).catch(() => undefined);
    this.notes.push(...draftNotes(stored, text(made.threadId), mime, answered));
    // The ids are those of the answer that made the draft. Of what was read back only sender and recipients are passed on.
    if (checked) {
      const wrong = compare(checked.rules, { recipients: [], senders: [] }, checked.fields, stored?.headers);
      if (wrong) throw new SenderError(`FAILED: ${wrong}. Google's connection can neither choose the sender nor delete the draft ${draftId}: NOBODY MAY SEND IT as it is. The owner deletes it, or opens it and chooses the sender.`);
    }
    const result = { id: draftId, message: { id: "", threadId: text(made.threadId) } };
    // A stored subject that differs could be from private mail, so it is never repeated.
    const shown = envelopeToShow(stored?.headers ?? mime.headers, stored !== undefined);
    const asked = header("Subject");
    rememberEnvelope(result, { ...shown, subject: shown.subject === asked ? asked : "(Gmail stored another one: look at the draft)", ...(checked?.confirmation.textChanged ? { textChanged: true as const } : {}) });
    return result;
  }

  /**
   * The sender rules (sender-rules.ts). Google's connection takes no sender and does not say which one the draft will have,
   * so for whoever a rule covers the sender counts as not readable and the draft is refused.
   */
  async #judgeSender(mime: MimeMessage, threadId: string | null | undefined): Promise<{ rules: SenderRules; fields: HeaderFields; confirmation: Confirmation } | undefined> {
    const rules = loadSenderRules();
    if (!rules) return undefined;
    const { kind, people } = kindOf(mime, threadId);
    const conversation = [...people, ...(threadId ? peopleIn((await this.#shown(threadId)).map((m) => ({ headers: m.headers, hidden: !m.whole }))) : [])];
    const refused = judgeSenders(rules, { recipients: envelopeOf(mime.headers).recipients, senders: [], conversation });
    if (refused) throw new SenderError(`${refused.why} This account uses Google's connection, which cannot name the sender of a draft.`);
    if (!rules.confirm) return undefined;
    const said = fieldsOf(mime.headers);
    assertSenderNamed(said);
    // A draft with another sender could not be deleted again, so the sender has to be known before it is made.
    const known = this.#o.draftsFrom?.toLowerCase();
    if (!known) throw new SenderError('REFUSED: this account uses Google\'s connection, which does not say from which address it makes drafts. No draft was made. The owner has to name that address, the default sender of the mailbox, as "drafts_from" in gmail-routes.json.');
    if (known !== said.from.address) throw new SenderError("REFUSED: this account uses Google's connection, which makes every draft from the default sender of the mailbox, and that is not the one named with --from. No draft was made. Use the mailbox that owns the address.");
    // Google writes the name of the sender itself.
    const fields = { ...said, from: { ...said.from, name: "" } };
    return { rules, fields, confirmation: await confirmed(rules, { ...fields, ...contentOf(mime), kind, people: coveredIn(rules, conversation), outside: [], choices: [] }) };
  }
  /** What `writeDraft` would check, without making the draft. */
  async tryDraft(message: { raw?: string | null; threadId?: string | null }): Promise<ShownEnvelope> {
    const mime = readMime(message.raw);
    const checked = await this.#judgeSender(mime, message.threadId);
    return { ...envelopeToShow(mime.headers, false), from: "(chosen by Google: this connection takes no sender)", ...(checked?.confirmation.textChanged ? { textChanged: true as const } : {}) };
  }

  /** The message a reply answers, by Gmail's id: its Message-ID can be hidden, so the MIME message cannot say it. */
  #answering = "";
  answering(messageId: string): void {
    this.#answering = messageId;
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
      if (method === "GET") return id ? this.#draftToCompare(id) : { drafts: await this.listDrafts() };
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
export function openMcpMailbox(account: string, token: () => Promise<string>, addresses: PrivateAddresses | null): McpMailbox {
  const reads = readsOf(account);
  const rules = forReader(withClosedLabels(addresses, closedLabelsOf(account)), reads);
  const own = ownAddressesOf(account);
  const list = rules && own ? { ...rules, own } : rules;
  const said = new Set<string>();
  const warn = (line: string) => void (said.has(line) || (said.add(line), console.error(line)));
  const drops = dropsOf(account);
  return new McpMailbox({ reads, warn, client: new McpClient({ token, day: new DayCount(signInOf(account), undefined, undefined, dayLimitOf(account)) }), list, store: list ? new VerdictStore(account, list) : undefined, kind: mailboxKindOf(account), draftsFrom: draftsFromOf(account), byDate: completeByDate(account), drops: drops && new DropRules(drops) });
}

/** Whether messageCount says that the messages in an answer are all, and that there is no draft. */
const holdsNoDraft = (t: Json) => Number(t.messageCount) === objects(t.messages).length;
/** What a conversation held when its full check passed, as `heldBy` writes it. */
const stateOf = (entry: ClearEntry) => entry.ids.toSorted().join("\n");
/** Whether the search would know a message by now. Not without a time, and not when the time is still to come. */
const oldEnough = (internalDate: string | null) => !!internalDate && Date.now() - Number(internalDate) >= SEARCH_SAFE_DELAY_MS;
/** For a check that may fail without ending the run: only a fault of the whole run goes on. */
const rethrowStop = (e: unknown): false => {
  if (e instanceof RunStoppedError) throw e;
  return false;
};

/** The messages and drafts of a thread as one string. Throws unless messageCount says that these are all. */
function heldBy(threadId: string, t: Json, drafts: Json[]): string {
  const ids = [...objects(t.messages).map((m) => [text(m.id)]), ...drafts.map((d) => [text(d.id), text(d.messageId)])];
  if (t.id !== threadId || ids.length === 0 || Number(t.messageCount) !== ids.length || ids.some(([id]) => !id)) throw new IncompleteAnswerError();
  return ids.map((i) => i.join(" ")).sort().join("\n");
}

/**
 * What the owner has to know about a new draft. Fixed words only: somebody can change the draft before it is read
 * back, so nothing that stands in it, no address, subject or id, is ever repeated here.
 */
function draftNotes(stored: Message | undefined, madeIn: string, sent: MimeMessage, answered: Message | undefined): string[] {
  const addressesIn = (headers: Header[], ...names: string[]) => names.flatMap((n) => mailboxes(headerOf(headers, n)).addresses.map((a) => a.toLowerCase()));
  // Capitals aside, each address has to be stored letter for letter as it stands in what was asked for, and no other.
  const recipientsAsAsked = (now: Header[]) =>
    ["To", "Cc", "Bcc"].every((n) => {
      const [is, was] = [mailboxes(headerOf(now, n)), headerOf(sent.headers, n)];
      const sorted = (addresses: string[]) => addresses.map((a) => a.toLowerCase()).sort().join("\n");
      return is.certain && is.addresses.every((a) => standsIn(a, was)) && sorted(is.addresses) === sorted(mailboxes(was).addresses);
    });
  const subject = (headers: Header[]) => flat(decodeEncodedWords(headerOf(headers, "Subject")));
  // The whole text, word for word: Gmail folds long lines, so a line end counts as a space.
  const words = (m: { texts: Message["texts"] }) => m.texts.filter((t) => t.type === "text/plain").map((t) => t.text).join("\n").replace(/\s+/g, " ").trim();
  const [now, wished] = [stored ? words(stored) : "", words(sent)];
  // Google puts the answered message below the text of a reply, so more may stand there, and only there.
  const quoted = answered !== undefined && wished !== "" && now.startsWith(`${wished} `);
  const asAsked = stored !== undefined && (now === wished || quoted) && stored.threadId === madeIn && recipientsAsAsked(stored.headers) && subject(stored.headers) === subject(sent.headers);
  const notes = [asAsked ? `The stored draft has the recipients, the subject and the text as asked.${quoted ? " What stands below the text, normally the answered message, was not checked." : ""}` : "The stored draft is not as asked, could not be read back, or was changed since. The owner must look at it in Gmail before it is sent."];
  const choose = "Google's connection cannot choose it: the owner must choose the sender in Gmail before sending.";
  const [from] = addressesIn(stored?.headers ?? [], "From").slice(-1);
  const [wanted] = addressesIn(sent.headers, "From").slice(-1);
  if (stored && (wanted ? wanted !== from : answered && !addressesIn(answered.headers, "To", "Cc", "Delivered-To", "From").includes(from ?? ""))) {
    notes.push(`The draft's sender is not the one that ${wanted ? "was asked for" : "the answered message was sent to"}. ${choose}`);
  }
  if (answered) {
    const parentId = headerOf(answered.headers, "Message-ID");
    const links = stored ? `${headerOf(stored.headers, "In-Reply-To")} ${headerOf(stored.headers, "References")}` : "";
    if (madeIn !== answered.threadId) notes.push("The draft is NOT in the conversation it answers. Do not send it as a reply.");
    else if (parentId && links.includes(parentId)) notes.push("Reply link confirmed: the stored draft names the message it answers.");
    else notes.push("The draft is in the right conversation, but its reply link could not be confirmed. The recipient's mail program may show it as a new conversation.");
  }
  if (sent.files.length > 0) notes.push("Google does not show a draft's attachments, so the attached files were sent but not verified. The owner should open them in Gmail before sending.");
  return notes;
}

/** A message's own Message-ID without its brackets; empty when Google hides it. */
const rfcIdOf = (m: Message) => headerOf(m.headers, "Message-ID").replace(/^<|>$/g, "");

function frozen<T>(v: T): T {
  if (typeof v === "object" && v !== null) for (const x of Object.values(Object.freeze(v))) frozen(x);
  return v;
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
