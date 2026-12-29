/**
 * `gmail approve`: the one run that shows Google's question whether an agent may read mail, and passes on the answer.
 *
 * On a Workspace account Google can want a person's approval before an agent reads something, and asks for it in a form
 * (https://developers.google.com/workspace/guides/mcp-elicitation). That protects only when the agent cannot answer:
 * "Form elicitation only works as a control if the model can't answer the prompt itself." So
 *   - only this file gives McpClient a way to ask. Every other command says that it has none, and is refused instead;
 *   - the question goes to a terminal and the answer is read from that terminal's keyboard. No flag, variable, pipe or
 *     file is looked at, and in the shell of an agent the run refuses to start;
 *   - each answer needs four new letters that stand under the question, so nothing that was typed or piped in blindly counts.
 * What stays possible: an agent that drives a whole terminal, reads its screen and types. No program can tell that from
 * a person.
 *
 * It asks with the calls that the usual commands make, shows no mail itself, and changes nothing in the mailbox. After a
 * lasting choice the same call is made as a usual command makes it: only when Google then lets it through, the choice is
 * called confirmed.
 */
import { randomInt } from "node:crypto";
import { isatty } from "node:tty";
import { getAuthClient } from "./auth.ts";
import { getOpUuid } from "./config.ts";
import { DayCount, McpClient, MinuteLimit, ToolRefusedError, type Choice, type Question, type Tool } from "./google-mcp-client.ts";
import { ApprovalNeededError } from "./private-addresses.ts";
import { PERMISSION_DAYS, dayLimitOf, readsOf, routeOf, signInOf } from "./route.ts";

type Json = Record<string, unknown>;

/** What the choices do, in our words. Google's label can say anything; the value beside it is what is sent. */
const MEANING: Record<string, string> = {
  ALLOW_ONCE: "allows this one call",
  DENY_ONCE: "not allowed, this one call",
  ALLOW_TOOL_ALWAYS: "allows every such call of this agent for good, until it ends or you take it back",
  ALLOW_RESOURCE_ALWAYS: "allows calls about these items for good, until it ends or you take it back",
  ALLOW_AUDIENCE_ALWAYS: "allows calls to these recipients for good, until it ends or you take it back",
  ALLOW_OWNER_ALWAYS: "allows calls about mail of these owners for good, until it ends or you take it back",
};
const lasts = (c: Choice) => /_ALWAYS$/.test(c.value);
const named = (c: Choice) => `"${visible(c.label)}" (${visible(c.value)})`;
/** Where a user takes a permission back (mcp-elicitation guide, read 2026-12-29). */
const PERMISSIONS_PAGE = "https://studio.workspace.google.com/settings";

interface Given {
  what: string;
  confirmed: boolean;
}

/** What agents set in the shells they start; a terminal that a person opened has none of them. */
const AGENT_SHELL = ["CLAUDECODE", "AI_AGENT"];
const TRIES = 5;
/** So many conversations, messages or drafts are tried until Google asks about one. */
const ITEMS = 5;

/** Control and direction characters could move or hide what stands on the screen, so they are written out. All else is shown as it is. */
const visible = (text: string): string => text.replace(/\r\n/g, "\n").replace(/[^\P{Cc}\n\t]|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
const say = (text: string) => void process.stdout.write(`${text}\n`);
const letters = () => Array.from({ length: 4 }, () => String.fromCharCode(97 + randomInt(26))).join("");

/** The person at this terminal. */
class Keyboard {
  #typed = "";
  #ended = false;
  #waiting: ((line: string | undefined) => void) | undefined;

  constructor() {
    const agent = AGENT_SHELL.find((name) => process.env[name]);
    if (agent) throw new Error(`gmail approve is for a person, and this is the shell of an agent (${agent} is set). Run it yourself in a terminal that you opened.`);
    if (!isatty(0) || !isatty(1)) throw new Error("gmail approve needs a terminal with a person: Google's question is answered at the keyboard only, never from a pipe or a file.");
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (typed: string) => {
      this.#typed += typed;
      this.#next();
    });
    process.stdin.on("end", () => {
      this.#ended = true;
      this.#next();
    });
  }
  #next(): void {
    const end = this.#typed.indexOf("\n");
    if (!this.#waiting || (end < 0 && !this.#ended)) return;
    const line = end < 0 ? undefined : this.#typed.slice(0, end).trim();
    this.#typed = this.#typed.slice(end + 1);
    const answer = this.#waiting;
    this.#waiting = undefined;
    answer(line);
  }
  #line(): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.#waiting = resolve;
      this.#next();
    });
  }
  /** Shows the question and waits for a choice; undefined when the person gives none. */
  async choose(q: Question): Promise<Choice | undefined> {
    say(`\n${"─".repeat(60)}\nGoogle asks, for the call ${q.tool}:\n\n${visible(q.message)}\n\n${visible(q.title)}\n`);
    q.choices.forEach((c, i) => say(`  ${i + 1}) ${visible(c.label)}\n     sends ${visible(c.value)}: ${Object.hasOwn(MEANING, c.value) ? MEANING[c.value] : "this tool does not know what that does"}`));
    say("");
    for (let i = 0; i < TRIES; i++) {
      const now = letters();
      process.stdout.write(`Type the number of your choice, a space and the letters ${now}, then Enter: `);
      this.#typed = ""; // whatever was typed before the letters stood there is no answer
      const line = await this.#line();
      if (line === undefined || line === "q") return undefined;
      const [number = "", code, ...more] = line.split(/\s+/);
      const choice = /^\d+$/.test(number) ? q.choices[Number(number) - 1] : undefined;
      if (choice && code === now && more.length === 0) return choice;
      say('That is not one of the numbers with these letters. To leave the question without an answer, type "q".');
    }
    return undefined;
  }
  close(): void {
    process.stdin.pause();
  }
}

/** The date that Google names for a permission, if it names one: its guide shows no such field. Looked for beside the answer, never in mail. */
function endDateIn(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  for (const [name, v] of Object.entries(meta)) {
    if (/expir/i.test(name) && typeof v === "string" && Number.isFinite(Date.parse(v))) return visible(v);
    const inside = endDateIn(v);
    if (inside) return inside;
  }
  return undefined;
}

const idsOf = (list: unknown): string[] => (Array.isArray(list) ? list : []).flatMap((x: Json | null) => (typeof x?.id === "string" ? [x.id] : [])).slice(0, ITEMS);

/** `query`: a search that finds the mail to ask about; the newest mail when it is empty. */
export async function approve(query: string): Promise<void> {
  const account = getOpUuid();
  if (readsOf(account)) throw new Error(`${account} is a reader. The owner answers Google's question for the account itself: GMAIL_OP_UUID=${signInOf(account)}.`);
  const keyboard = new Keyboard();
  /** Every lasting choice that was sent, however the run ends, and whether Google confirmed it. */
  const given: Given[] = [];
  const inForce = () => {
    if (given.length === 0) return;
    say("\nWHAT STAYS IN FORCE at Google, also after this run:");
    for (const { what, confirmed } of given) say(`  ${what}${confirmed ? "" : " - sent, but not confirmed; the page below shows whether it is in force"}`);
    say(`You can take each back at ${PERMISSIONS_PAGE} (Permissions, tab for non-Google agents).`);
  };
  process.on("SIGINT", () => {
    say("\nStopped.");
    inForce();
    process.exit(130);
  });
  try {
    await askGoogle(keyboard, query, given);
  } finally {
    inForce();
    keyboard.close();
  }
}

async function askGoogle(keyboard: Keyboard, query: string, given: Given[]): Promise<void> {
  const account = getOpUuid();
  if (routeOf(account) !== "google-mcp") throw new Error(`${account} reaches Gmail directly, where Google asks for no approval.`);
  const auth = await getAuthClient();
  const shared = { token: async () => (await auth.getAccessToken()).token ?? "", day: new DayCount(account, undefined, undefined, dayLimitOf(account)), minute: new MinuteLimit() };

  let asked = false;
  let choice = undefined as Choice | undefined;
  let endDate: string | undefined;
  const asking = new McpClient({
    ...shared,
    ask: async (q) => {
      asked = true;
      choice = await keyboard.choose(q);
      if (choice && lasts(choice)) given.push({ what: `${q.tool}: ${named(choice)}`, confirmed: false });
      return choice?.value;
    },
    meta: (m) => void (endDate = endDateIn(m) ?? endDate),
  });
  const usual = new McpClient(shared);

  const result: string[] = [];
  let confirmed = 0;
  let dated = 0;
  /** Makes the call for each of `each` until Google asks about one, and notes how that ended. Returns the last answer. */
  const tryOut = async (tool: Tool, each: Json[]): Promise<Json> => {
    let answer: Json = {};
    asked = false;
    choice = undefined as Choice | undefined;
    endDate = undefined;
    for (const args of each) {
      try {
        answer = await asking.call(tool, args);
      } catch (e) {
        if (!(e instanceof ToolRefusedError)) throw e;
        if (asked) return void result.push(`${tool}: not allowed${choice && !choice.value.startsWith("DENY") ? ", although you chose to allow it" : ""}. The usual commands cannot read this.`), {};
        continue; // such as the raw form of a mail with files: try the next one
      }
      if (!asked) continue;
      const label = choice ? named(choice) : "";
      if (!choice || !lasts(choice)) return result.push(`${tool}: allowed for this one call only, ${label}. The usual commands will be refused again.`), answer;
      try {
        await usual.call(tool, args);
      } catch (e) {
        if (!(e instanceof ApprovalNeededError)) throw e;
        return result.push(`${tool}: NOT confirmed. You chose ${label}, but Google still refuses the same call of a usual command.`), answer;
      }
      confirmed++;
      given.at(-1)!.confirmed = true;
      if (endDate) dated++;
      return result.push(`${tool}: confirmed by Google, ${label}${endDate ? `, until ${endDate}` : ""}.`), answer;
    }
    result.push(each.length > 0 ? `${tool}: Google did not ask.` : `${tool}: not tried, because nothing was found to read.`);
    return answer;
  };

  say(`Google can want your approval before an agent reads mail of the account ${account}. This run makes the calls that the usual commands make, and shows you each question that Google asks. It shows no mail and changes none.`);
  await tryOut("list_labels", [{}]);
  const found = await tryOut("search_threads", [{ ...(query ? { query } : {}), pageSize: 50, view: "THREAD_VIEW_METADATA_ONLY" }]);
  const threads = (Array.isArray(found.threads) ? found.threads : []) as Json[];
  await tryOut("get_thread", idsOf(threads).map((threadId) => ({ threadId, messageFormat: "FULL_CONTENT" })));
  await tryOut("get_message", idsOf(threads.flatMap((t) => (t.messages ?? []) as Json[])).map((messageId) => ({ messageId, messageFormat: "RAW" })));
  const drafts = await tryOut("list_drafts", [{ pageSize: 50, view: "DRAFT_VIEW_METADATA_ONLY" }]);
  await tryOut("get_draft", idsOf(drafts.drafts).map((draftId) => ({ draftId, messageFormat: "RAW" })));

  say(`\n${"─".repeat(60)}\nRESULT for ${account}`);
  for (const line of result) say(`  ${line}`);
  if (confirmed === 0) say("No lasting choice was confirmed.");
  else if (dated < confirmed) say(`Google named no end date${dated > 0 ? " for the others" : ""}. Its guide says that a saved permission ends by itself after ${PERMISSION_DAYS} days.`);
  say("Whether a later list of a Workspace account is complete is not known from this, so it still ends with exit 8. When a test with real mail has shown that it is, the owner can write \"lists_complete_until\" with a date into gmail-routes.json (docs/google-mcp-route.md).");
}
