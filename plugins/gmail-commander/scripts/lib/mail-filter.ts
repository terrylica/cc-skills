/**
 * A rule of the caller about which mail this bot may show, beside the rules of the Gmail CLI, which stay as they are.
 *
 * The program that runs the bot hands the filter to buildBot(). From then on every mail on its way to Telegram or to the
 * model goes through it: lists, search, one message, the digest, the tools of the model, and what a button remembers. It is
 * asked AFTER Gmail gave the text and before anything is done with it, so it judges the conversation as it is now, and
 * each time again. Without a filter nothing changes.
 *
 * It fails closed: only the exact answer "show" shows a message; when the filter throws, nothing is shown.
 */

export interface MailToJudge {
  /** The message id. */
  id: string;
  /** The conversation, when the list named it. */
  threadId?: string;
  /** Every text that would be shown; empty when only the id is known, as for a reply. */
  texts: string[];
}
export type MailVerdict = "show" | "hide" | "unchecked";

/** `until` (ms since 1970): the end of the time for all checks of one free question together. After it the filter must throw. */
export interface MailFilter {
  /** One verdict for each message, in the same order. Its errors are shown in the chat and to the model: fixed words only. */
  judge(mail: readonly MailToJudge[], until?: number): Promise<readonly MailVerdict[]>;
  /** Asked before a free question goes to the model. Throws, in fixed words, when it may not go there. */
  question(text: string, until?: number): Promise<void>;
}
/** What the tools of one free question share: the end of the time for checks, and the sign that the question is over. */
export interface QuestionLimits {
  until: number;
  signal: AbortSignal;
}

export const HIDDEN_MESSAGE = "This message is not shown: its conversation is closed to this bot.";
export const UNJUDGED_MESSAGE = "This message is not shown: its conversation could not be checked. Try again in a minute, or look at it in Gmail.";
export const FORWARDED_MESSAGE = "A forwarded message is not given to the AI, because nobody can check which mail it comes from. Type the question instead.";

let filter: MailFilter | undefined;
export function setMailFilter(f: MailFilter | undefined): void {
  filter = f;
}

/** How many messages of a list were left out, for the list that `onlyShown` gave back. */
const left = new WeakMap<object, string>();
export const leftOutLine = (list: object): string => left.get(list) ?? "";

const count = (n: number, why: string) => (n > 0 ? [`${n} message${n === 1 ? "" : "s"} left out: ${why}.`] : []);

/** Every text in a value from the CLI, however deep. */
const textsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];

async function verdicts(mail: MailToJudge[], until?: number): Promise<readonly MailVerdict[]> {
  const said = await filter!.judge(mail, until);
  if (said.length !== mail.length) throw new Error("The mail filter did not answer for every message, so nothing is shown.");
  return said;
}

/** The items of a list that may be shown. */
export async function onlyShown<T extends object>(list: T[], idOf: (item: T) => string, until?: number): Promise<T[]> {
  if (!filter || list.length === 0) return list;
  const said = await verdicts(list.map((item) => {
    const { threadId } = item as { threadId?: string };
    return { id: idOf(item), ...(threadId ? { threadId } : {}), texts: textsIn(item) };
  }), until);
  const shown = list.filter((_, i) => said[i] === "show");
  const hidden = said.filter((v) => v === "hide").length;
  left.set(shown, [...count(hidden, "closed to this bot"), ...count(list.length - shown.length - hidden, "could not be checked")].join(" "));
  return shown;
}

/** Throws unless this message may be shown, or answered. */
export async function assertShown(id: string, texts: string[] = [], until?: number): Promise<void> {
  if (!filter) return;
  const [said] = await verdicts([{ id, texts }], until);
  if (said !== "show") throw new Error(said === "hide" ? HIDDEN_MESSAGE : UNJUDGED_MESSAGE);
}

/** Throws unless this text of the chat may go to the model. */
export async function assertQuestion(text: string, forwarded: boolean, until?: number): Promise<void> {
  if (!filter) return;
  if (forwarded) throw new Error(FORWARDED_MESSAGE);
  await filter.question(text, until);
}
