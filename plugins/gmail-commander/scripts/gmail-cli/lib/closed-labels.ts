/**
 * Closed labels: the owner names Gmail labels in gmail-routes.json (`closed_labels`, route.ts), and a conversation in
 * which any message carries one of them, or a label below one, is never shown. threadVerdict in private-addresses.ts
 * decides; this file only says what the labels in an answer of Gmail mean, for both routes.
 *
 * - Messages carry label ids. The names are looked up once in a run and compared exactly. A name that the mailbox does
 *   not have ends the run: a renamed or deleted label must stop reading, never open mail.
 * - Gmail leaves `labelIds` out of a message without a label (archived and read), which looks the same as an answer
 *   that lost its labels. So a missing list means "no label" only after a message of this run came with one. When none
 *   did, a sent message is asked for, because it always carries SENT. If that shows no label either, the run ends.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { ClosedLabelsError } from "./private-addresses.ts";

/** How a route asks for what is needed here. */
export interface LabelAnswers {
  /** All labels of the mailbox. */
  all: () => Promise<Array<{ id: unknown; name: unknown }>>;
  /** The messages of one conversation that holds a sent message, or that message alone; empty when there is none. */
  sent: () => Promise<Labelled[]>;
}
export interface Labelled {
  labelIds?: unknown;
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

export class ClosedLabels {
  #ids: Promise<Set<string>> | undefined;
  #sent: Promise<void> | undefined;
  /** A message of this run came with labels, so a missing list means that there are none. */
  #given = false;

  constructor(
    readonly names: readonly string[],
    private readonly ask: LabelAnswers,
  ) {}

  /** The ids of the closed labels and of those below them. Throws unless the mailbox has every name. */
  ids(): Promise<Set<string>> {
    this.#ids ??= this.#find().catch((e: unknown) => {
      this.#ids = undefined; // so that a retry asks again
      throw e;
    });
    return this.#ids;
  }
  async #find(): Promise<Set<string>> {
    const all = await this.ask.all();
    if (all.length === 0 || all.some((l) => !isText(l.id) || !isText(l.name))) throw new ClosedLabelsError();
    const missing = this.names.findIndex((name) => !all.some((l) => l.name === name));
    if (missing >= 0) throw new ClosedLabelsError(missing + 1);
    return new Set(all.filter((l) => this.names.some((name) => l.name === name || (l.name as string).startsWith(`${name}/`))).map((l) => l.id as string));
  }

  /** Whether one of these messages carries a closed label. Throws when their labels cannot be read. */
  async holds(messages: Labelled[]): Promise<boolean> {
    const closed = await this.ids();
    const lists = messages.map((m) => m?.labelIds);
    if (lists.some((l) => l !== undefined && (!Array.isArray(l) || !l.every(isText)))) throw new ClosedLabelsError();
    if (lists.some((l) => (l as string[] | undefined)?.some((id) => closed.has(id)))) return true;
    this.#given ||= lists.some((l) => (l as string[] | undefined)?.length);
    if (!this.#given && lists.includes(undefined)) await this.#proof();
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
