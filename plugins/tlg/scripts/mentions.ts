/**
 * mentions.ts — native mentions, so a message that wants a person's attention notifies them.
 *
 * The rule: whenever a message addresses a person, it mentions them natively. Their `@username` when they have one;
 * otherwise a mention of their user id, `<a href="tg://user?id=ID">Name</a>` with `--html`, which GramJS sends as an
 * InputMessageEntityMentionName. GramJS's default markdown parser has no link syntax (only ** __ ~~ ` ```), so
 * `[Name](tg://user?id=ID)` would arrive as literal text: an id mention needs `--html`, and the markdown form is
 * refused (`markdownIdLink`). Telegram notifies a mentioned person, also inside a forum topic and in a muted group. A name typed as plain text ("Alex, can you …") notifies nobody, and
 * "@Alex" typed for someone whose username is not "alex" notifies a stranger or nobody.
 *
 * Two halves, both pure and tested in `mentions.test.ts`:
 *   - building: `parseAttn` reads an `--attn` value, `mentionMarkup` writes the mention for a parse mode, `withAttn`
 *     puts the mentions in front of the text;
 *   - checking: `bareNameAddresses` finds a line that addresses a chat member by bare first name (start of a line or
 *     sentence, optionally after a greeting, followed by "," ":" or "!") with no native mention of that member anywhere
 *     in the message, and an "@Name" that is not that member's username. tg-cli refuses such a send (exit 2, nothing
 *     sent) unless `--allow-bare-name`.
 * `mentionUserIds` lists the id mentions in a text; `mentionEntities` turns each into an InputMessageEntityMentionName
 * with a real InputUser, refusing one that does not resolve (GramJS would drop it silently, and its own conversion puts
 * an InputPeerUser where Telegram's schema has InputUser); `storedMentionIds` reads a sent message back, so tg-cli can
 * prove each id mention arrived.
 */

import { Api } from "./vendor/telegram.js";

/** One `--attn` value: `@username`, a numeric user id, or `ID=Name`. */
export interface AttnTarget {
  readonly username?: string;
  readonly id?: string;
  readonly name?: string;
}

export class MentionError extends Error {}

const USERNAME_RE = /^@([A-Za-z][A-Za-z0-9_]{3,31})$/;
const ID_RE = /^(\d{3,20})(?:=(.+))?$/;

/** Read one `--attn` value; throws MentionError on anything else, so a typo never sends a plain name. */
export function parseAttn(spec: string): AttnTarget {
  const s = spec.trim();
  const u = s.match(USERNAME_RE);
  if (u) {
    return { username: u[1] as string };
  }
  const i = s.match(ID_RE);
  if (i) {
    const name = i[2]?.trim();
    const id = i[1] as string;
    return name ? { id, name } : { id };
  }
  throw new MentionError(`--attn "${spec}" is not @username, a user id, or ID=Name`);
}

/** Every value of a comma-separated `--attn` list. */
export function parseAttnList(list: string): AttnTarget[] {
  return list
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map(parseAttn);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The native mention of one person: `@username` in either mode, else (HTML only) a tg://user link around their name. */
export function mentionMarkup(t: AttnTarget, mode: "html" | "markdown"): string {
  if (t.username) {
    return `@${t.username}`;
  }
  if (!t.id) {
    throw new MentionError("a mention needs a username or a user id");
  }
  const name = (t.name ?? "").trim();
  if (!name) {
    throw new MentionError(`a mention of user ${t.id} needs a name to show`);
  }
  if (mode !== "html") {
    throw new MentionError(`a mention of user ${t.id} needs --html: tg-cli's default mode has no link syntax`);
  }
  return `<a href="tg://user?id=${t.id}">${escapeHtml(name)}</a>`;
}

/** A markdown-style id link, `[Name](tg://user?id=ID)`, which the default mode would send as literal text. */
export function markdownIdLink(text: string): string | undefined {
  return text.match(/\[[^\]\n]*\]\(tg:\/\/user\?id=\d+\)/)?.[0];
}

/** The commands that take `--attn`. It always puts the mentions in FRONT of the text, which is what a new message
 *  wants ("@a can you check?") but rewrites an edit's wording ("Name Welcome Name and …" from "Welcome Name and …").
 *  So `edit` and `send-file` refuse it: a name inside the text, or any edit, uses an inline
 *  `<a href="tg://user?id=ID">Name</a>` anchor with `--html` (or `@username`), which keeps the wording. */
export const ATTN_COMMANDS: ReadonlySet<string> = new Set(["send", "draft"]);

/** Why `--attn` is refused for this command, or undefined when the command takes it. */
export function attnRefusal(command: string): string | undefined {
  if (ATTN_COMMANDS.has(command)) {
    return undefined;
  }
  const what = command === "edit" ? "an edit keeps its wording" : "a caption is written in full";
  return `${command} takes no --attn (it would put the mention in front of the text, and ${what}): write the mention where the name stands, <a href="tg://user?id=ID">Name</a> with --html, or @username`;
}

/** The text with the mentions in front: `@a @b text`. No mentions: the text unchanged. */
export function withAttn(text: string, markups: readonly string[]): string {
  return markups.length === 0 ? text : `${markups.join(" ")} ${text.replace(/^\s+/, "")}`;
}

/** A person the message may address: a member of the chat it goes to. */
export interface Member {
  readonly id: string;
  readonly firstName: string;
  readonly username?: string;
}

/** A line that addresses a member by bare name. */
export interface BareName {
  readonly name: string;
  readonly line: string;
  readonly why: string;
}

const ID_LINK_RE = /tg:\/\/user\?id=(\d+)/g;

/** User ids the text mentions through tg://user?id= links (HTML or markdown), in order, without repeats. */
export function mentionUserIds(text: string): string[] {
  return [...new Set([...text.matchAll(ID_LINK_RE)].map((m) => m[1] as string))];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Does the text mention this member natively: their @username, or a tg://user link to their id? */
export function isMentioned(text: string, m: Member): boolean {
  if (m.username && new RegExp(`@${escapeRe(m.username)}(?![A-Za-z0-9_])`, "i").test(text)) {
    return true;
  }
  return mentionUserIds(text).includes(m.id);
}

/** The text a reader sees: HTML tags dropped and the common entities decoded. */
function visible(text: string, mode: "html" | "markdown"): string {
  if (mode !== "html") {
    return text;
  }
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** The first word of a first name: what a message would address the member by. */
export function addressName(m: Member): string {
  return m.firstName.trim().split(/\s+/)[0] ?? "";
}

const GREETING =
  "(?:(?:hi|hello|hey|dear|morning|good (?:morning|afternoon|evening)|thanks|thank you|attn:?|fyi:?|cc:?)\\s+)?";

/**
 * Every place the text addresses a member by bare name: the member's first name at the start of a line or sentence,
 * optionally after a greeting ("Hi", "Thanks", "Attn"), followed by ",", ":" or "!"; or "@FirstName" when that is not
 * the member's username. A member mentioned natively anywhere in the message is never reported.
 */
export function bareNameAddresses(text: string, members: readonly Member[], mode: "html" | "markdown"): BareName[] {
  const lines = visible(text, mode).split("\n");
  const out: BareName[] = [];
  for (const m of members) {
    const name = addressName(m);
    if (name.length < 2 || isMentioned(text, m)) {
      continue;
    }
    const n = escapeRe(name);
    const addressed = new RegExp(`(?:^|[.!?]\\s+)${GREETING}${n}\\s*[,:!]`, "i");
    const atName = new RegExp(`(?:^|[^A-Za-z0-9_])@${n}(?![A-Za-z0-9_])`, "i");
    for (const raw of lines) {
      const line = raw.trim();
      if (atName.test(line)) {
        out.push({ name, line, why: `"@${name}" is not their username, so it notifies a stranger or nobody` });
      } else if (addressed.test(line)) {
        out.push({ name, line, why: "the name is plain text, which notifies nobody" });
      }
    }
  }
  return out;
}

/** The refusal tg-cli prints: each bare address and how to mention that member instead. */
export function describeBareNames(found: readonly BareName[], members: readonly Member[]): string {
  return found
    .map((f) => {
      const m = members.find((x) => addressName(x) === f.name);
      const fix = m?.username ? `@${m.username}` : m ? `--attn ${m.id}=${f.name}` : "--attn";
      return `  ${f.name}: ${f.why}\n    line: ${f.line.slice(0, 120)}\n    fix: mention them natively (${fix})`;
    })
    .join("\n");
}

/**
 * The entities with each TextUrl to tg://user?id=N made an InputMessageEntityMentionName whose userId is the InputUser
 * `resolve` returns. GramJS's own conversion puts an InputPeerUser in that InputUser slot and drops the mention silently
 * when the user cannot be resolved (mention-request.test.ts records both); this throws MentionError naming the id.
 */
export async function mentionEntities(
  entities: readonly Api.TypeMessageEntity[],
  resolve: (userId: string) => Promise<Api.TypeInputUser>,
): Promise<Api.TypeMessageEntity[]> {
  const out: Api.TypeMessageEntity[] = [];
  for (const e of entities) {
    const hit = e instanceof Api.MessageEntityTextUrl ? e.url.match(/^tg:\/\/user\?id=(\d+)$/) : null;
    if (!hit) {
      out.push(e);
      continue;
    }
    let userId: Api.TypeInputUser;
    try {
      userId = await resolve(hit[1] as string);
    } catch (err) {
      throw new MentionError(`cannot mention user ${hit[1]}: ${err instanceof Error ? err.message : String(err)}`);
    }
    out.push(new Api.InputMessageEntityMentionName({ offset: e.offset, length: e.length, userId }));
  }
  return out;
}

/** The user ids a read-back message mentions natively (MessageEntityMentionName). */
export function storedMentionIds(message: { entities?: readonly unknown[] | null }): string[] {
  return (message.entities ?? [])
    .filter((e): e is Api.MessageEntityMentionName => e instanceof Api.MessageEntityMentionName)
    .map((e) => String(e.userId));
}
