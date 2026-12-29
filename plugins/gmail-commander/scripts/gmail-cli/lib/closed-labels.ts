/**
 * Closed labels: the owner names Gmail labels in gmail-routes.json (`closed_labels`, route.ts), and a conversation in
 * which any message carries one of them, or a label below one, is never shown. threadVerdict in private-addresses.ts
 * decides; this file only says what the labels in an answer of Gmail mean, for both routes.
 *
 * - Messages carry label ids. The names are looked up once in a run and compared exactly. A name that the mailbox does
 *   not have ends the run: a renamed or deleted label must stop reading, never open mail.
 * - The names are a snapshot. So a label id on a message that they do not hold leaves that conversation unchecked, and
 *   once something is to be shown they are read again (`confirm`): a label that was seen on open mail and is closed now
 *   ends the run.
 * - Gmail leaves `labelIds` out of a message without a label (archived and read), which looks the same as an answer
 *   that lost its labels. So a missing or empty list means "no label" only after a message of this run came with one.
 *   When none did, a sent message is asked for, because it always carries SENT. If that shows no label either, the run
 *   ends. A message that came with labels anywhere before in this run is unchecked when it comes without them.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { ClosedLabelsError, IncompleteAnswerError } from "./private-addresses.ts";

/** How a route asks for what is needed here. */
export interface LabelAnswers {
  /** All labels of the mailbox; `again`: as they are now, not as an earlier answer had them. */
  all: (again: boolean) => Promise<Array<{ id: unknown; name: unknown }>>;
  /** The messages of one conversation that holds a sent message, or that message alone; empty when there is none. */
  sent: () => Promise<Labelled[]>;
}
export interface Labelled {
  id?: unknown;
  labelIds?: unknown;
}

/** Gmail's own labels, such as INBOX and CATEGORY_SOCIAL: not every list of labels names them, and no owner can close them. */
const SYSTEM = /^[A-Z_]+$/;
interface Names {
  closed: Set<string>;
  known: Set<string>;
}

const isNone = (l: unknown): boolean => l === undefined || (Array.isArray(l) && l.length === 0);
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

export class ClosedLabels {
  #names: Promise<Names> | undefined;
  /** The ids of labels on mail that counted as open in this run. */
  readonly #open = new Set<string>();
  /** The messages that came with labels in this run. */
  readonly #labelled = new Set<unknown>();
  #sent: Promise<void> | undefined;
  /** A message of this run came with labels, so a missing list means that there are none. */
  #given = false;

  constructor(
    readonly names: readonly string[],
    private readonly ask: LabelAnswers,
  ) {}

  /** The labels of the mailbox, asked for once until `confirm`. Throws unless the mailbox has every name. */
  find(): Promise<Names> {
    this.#names ??= this.#find(false).catch((e: unknown) => {
      this.#names = undefined; // so that a retry asks again
      throw e;
    });
    return this.#names;
  }
  /** Reads the names again, before anything is shown: no label of the mail that counted as open may be closed by now. */
  async confirm(): Promise<void> {
    const now = await this.#find(true);
    this.#names = Promise.resolve(now);
    if ([...this.#open].some((id) => now.closed.has(id))) throw new ClosedLabelsError();
  }
  async #find(again: boolean): Promise<Names> {
    const all = await this.ask.all(again);
    if (all.length === 0 || all.some((l) => !isText(l.id) || !isText(l.name))) throw new ClosedLabelsError();
    const missing = this.names.findIndex((name) => !all.some((l) => l.name === name));
    if (missing >= 0) throw new ClosedLabelsError(missing + 1);
    const closed = all.filter((l) => this.names.some((name) => l.name === name || (l.name as string).startsWith(`${name}/`)));
    return { closed: new Set(closed.map((l) => l.id as string)), known: new Set(all.map((l) => l.id as string)) };
  }

  /** Told of labels in an answer that is not judged itself, such as a lookup or a search. */
  saw(id: unknown, labelIds: unknown): void {
    if (id && Array.isArray(labelIds) && labelIds.length > 0) this.#labelled.add(id);
  }

  /** Whether one of these messages of one conversation carries a closed label. Throws when their labels cannot be judged. */
  async holds(messages: Labelled[]): Promise<boolean> {
    const { closed, known } = await this.find();
    const lists = messages.map((m) => m?.labelIds);
    if (lists.some((l) => l !== undefined && (!Array.isArray(l) || !l.every(isText)))) throw new ClosedLabelsError();
    const ids = lists.flatMap((l) => (l as string[] | undefined) ?? []);
    if (ids.some((id) => closed.has(id))) return true;
    // A label that is newer than the names, or that they lack: nobody knows what it closes.
    if (ids.some((id) => !known.has(id) && !SYSTEM.test(id))) throw new IncompleteAnswerError();
    if (messages.some((m) => m?.id && isNone(m.labelIds) && this.#labelled.has(m.id))) throw new IncompleteAnswerError();
    for (const id of ids) this.#open.add(id);
    for (const m of messages) this.saw(m?.id, m?.labelIds);
    this.#given ||= lists.some((l) => (l as string[] | undefined)?.length);
    if (!this.#given && lists.some(isNone)) await this.#proof();
    return false;
  }
  /** The same for a draft, which always carries DRAFT: a missing or empty list cannot be right. */
  async draftHolds(draft: Labelled): Promise<boolean> {
    if (!Array.isArray(draft.labelIds) || draft.labelIds.length === 0) throw new ClosedLabelsError();
    return this.holds([draft]);
  }
  #proof(): Promise<void> {
    this.#sent ??= this.ask
      .sent()
      .then((messages) => {
        if (!messages.some((m) => Array.isArray(m?.labelIds) && m.labelIds.length > 0)) throw new ClosedLabelsError();
        this.#given = true;
      })
      .catch((e: unknown) => {
        this.#sent = undefined;
        throw e;
      });
    return this.#sent;
  }
}
