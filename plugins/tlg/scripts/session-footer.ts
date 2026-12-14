// session-footer.ts — provenance footer appended to every composed Telegram send.
//
// Project policy: every COMPOSED send — `send`, a `send-file` caption, and a `draft` — ends with ONE short footer line, for
// all recipients, so the Telegram history doubles as a provenance trail. `forward` is exempt (it relays existing messages,
// composing no new text). `--no-footer` (opts.noFooter) opts out for a message whose provenance must not travel (e.g. an
// external/sensitive chat, or relaying a one-time code).
//
// Format: ONE line, in italic, on the last line, right after the text (one newline: no rule line, no blank line), as small
// as Telegram allows natively (it has no font size):
//   a person's session:  <i>via Claude Code · cc:<8 hex></i>
//   an Orca bot's send:  <i>via <bot name> · bot:<8 hex> · cc:<8 hex></i>
// `<i>` in an --html send, `__…__` in the default markdown mode, plain in a plain-text send. No "Claude Code" word in a bot's
// line, no context label and no time (Telegram shows the time); `--context` is accepted and no longer shown. `cc:` is the
// first 8 hex characters of CLAUDE_CODE_SESSION_ID and is left out when there is none.
//
// A bot session is told apart by ORCA_BOT_NAME / ORCA_BOT_ID in the environment (or --bot-name / --bot-id). Any one of them
// makes it a bot's; then name, id and CLAUDE_CODE_SESSION_ID must all be there, or nothing is sent. A hand-written
// "— <name> · bot:<id>" line, a second footer, the old two-line form (------ / via Claude Code | …) and --no-footer on a
// bot's message are refused.
//
// The message's own ID (2026-12-06): once sent, the footer line ends with ` · #<id>`, Telegram's number for the message in
// that chat (per chat in supergroups and channels, per account in DMs and basic groups). The text a caller hands in never
// carries it: tg-cli sends, takes the ID from the read-back, and edits the message once (msg-id.ts); `--no-msg-id` skips it.
//
// iMessage (2026-12-13): the same line, plain text (iMessage has no italics), ending with ` · im:<6 hex>`, a reference the
// sender (imsg-say.ts) mints BEFORE sending, because iMessage has no message ID before the send and, with SIP on, no edit
// after it. The sender's ledger maps the ref to chat.db's ROWID and GUID afterwards. Pass the channel to footerLine; the
// Telegram line is the default and does not change. imessageBodyProblem is the iMessage refusal check.
//
// Lark (2026-12-13): the same line ending with ` · lk:<6 hex>`, minted by lark-say.ts BEFORE the send for the same reason:
// Lark's edit API refuses a user token, so the om_ id cannot be appended afterwards. The line is plain text here; lark-say
// puts it in its own italic text element of a rich-text (post) message. larkBodyProblem is the Lark refusal check.
//
// Idempotent: content that already ends with this footer line — or, for a person, with a Claude Code footer of the old form
// such as the "Parked by Claude Code …" marker of a draft tool — is NOT re-stamped, so its own marker survives.

import process from "node:process";

export const FOOTER_RULE = "------";

// The OLD two-line footer under any marker wording (a person's draft-park marker still uses it). Anchored to the rule line
// so prose that merely mentions it does not match. A bot's text may not carry it.
export const FOOTER_RE = /\n------\n(?:Parked by|Sent via|via) Claude Code(?: \| | · #\d+$|\n|$)/;

// The message's own Telegram ID, appended to the footer line after the send (2026-12-06): ` · #<id>`. Telegram assigns the
// ID only once the message exists, so the sender sends, reads the ID back and edits the message once (msg-id.ts).
export const MSG_ID_SUFFIX_RE = / · #(\d+)$/;
/** The suffix that ends a sent message's footer line: ` · #<id>`. */
export function msgIdSuffix(id: number): string {
  return ` · #${id}`;
}

// What follows `via ` in the one-line footer: a person's `Claude Code [· cc:<8 hex>]` or a bot's `<name> · bot:<8 hex> [· cc:<8 hex>]`,
// either one optionally ending with the message's own ID ` · #<id>` once it has been sent.
const LINE_BODY =
  "(?:Claude Code(?: · cc:[0-9a-f]{8})?|[^\\n<>_*~`\\[\\]]{1,120}? · bot:[0-9a-f]{8}(?: · cc:[0-9a-f]{8})?)(?: · #[0-9]+)?";
// The one-line footer as the text's last line, in any of its three wrappings.
const TRAILING_LINE = new RegExp(`(^|\\n)(?:<i>via ${LINE_BODY}</i>|__via ${LINE_BODY}__|via ${LINE_BODY})[ \\t]*$`);
// Any one-line footer anywhere in the text (to refuse a second one).
const ANY_LINE = new RegExp(`^(?:<i>via ${LINE_BODY}</i>|__via ${LINE_BODY}__)[ \\t]*$`, "m");

// British Columbia's own abbreviation (2026-11-08). Since 1 Nov 2026 BC keeps UTC-7 all year and the
// province names it "Pacific Time", abbreviated PCT (BC government, "No falling back with B.C.'s new time
// zone code, Pacific Time: PCT"). tzdb 2026f labels the same offset MST for America/Vancouver and has not
// adopted PCT (tz list thread "British Columbia (BC) announced PCT abbreviation for Pacific Time"), and
// Apple's ICU still prints PDT. Keyed on the ZONE and the instant, never a blanket MST rewrite: Arizona,
// America/Edmonton, Fort_Nelson, Dawson_Creek and Creston really are MST, and BC's PST/PDT before the
// change were correct then.
const BC_ZONES = new Set(["America/Vancouver", "Canada/Pacific"]);
/** 2026-11-01 02:00 PDT = 09:00 UTC, the first instant of BC's permanent UTC-7. */
export const BC_PCT_FROM_MS = Date.UTC(2026, 10, 1, 9, 0, 0);

/** The short zone name for `d` in `zone`: ICU's, except "PCT" for British Columbia from 2026-11-01. */
export function zoneAbbrev(d: Date, zone: string): string {
  if (BC_ZONES.has(zone) && d.getTime() >= BC_PCT_FROM_MS) {
    return "PCT";
  }
  return (
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
      .formatToParts(d)
      .find((p) => p.type === "timeZoneName")?.value ?? ""
  );
}

/** Local wall-clock stamp, e.g. "2026-11-08 19:14 PCT". `zone` defaults to the process's own zone. */
export function localTimestamp(
  d: Date = new Date(),
  zone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  const date = d.toLocaleDateString("en-CA", { timeZone: zone }); // YYYY-MM-DD
  const time = d.toLocaleTimeString("en-US", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false });
  return `${date} ${time} ${zoneAbbrev(d, zone)}`.trim();
}

/** A bot's identity for the footer: its name, its id and the Claude Code session it works in. */
export interface BotIdentity {
  readonly name: string;
  readonly id: string;
  readonly session: string;
}

/** A footer rule broken: the message is not sent. */
export class FooterError extends Error {}

/** The first 8 hex characters of an id (dashes dropped, lower-cased), or null when it is not hex. */
export function short8(id: string | undefined): string | null {
  const h = (id ?? "").trim().toLowerCase().replace(/-/g, "");
  return /^[0-9a-f]{8,}$/.test(h) ? h.slice(0, 8) : null;
}

const BOT_NAME_MAX = 48;

/**
 * Is this session a bot's? None of the signals set: null (a person's session). Any one set: name, id and session must all be
 * present and valid, else a FooterError names what is missing (nothing is sent).
 */
export function resolveBot(
  env: Record<string, string | undefined> = process.env,
  flags: { botName?: string | undefined; botId?: string | undefined } = {},
): BotIdentity | null {
  const name = (flags.botName ?? env.ORCA_BOT_NAME ?? "").trim();
  const id = (flags.botId ?? env.ORCA_BOT_ID ?? "").trim();
  if (!name && !id && flags.botName === undefined && flags.botId === undefined) {
    return null;
  }
  const session = (env.CLAUDE_CODE_SESSION_ID ?? "").trim();
  const missing: string[] = [];
  if (!name) missing.push("the bot name (ORCA_BOT_NAME or --bot-name)");
  else if (name.length > BOT_NAME_MAX || /[\p{C}\u2028\u2029]/u.test(name) || name.includes(" | "))
    missing.push(`a bot name of 1 to ${BOT_NAME_MAX} printable characters on one line, without ' | '`);
  if (!id) missing.push("the bot id (ORCA_BOT_ID or --bot-id)");
  else if (short8(id) === null) missing.push("a bot id that is hex (at least 8 hex characters)");
  if (!session) missing.push("the Claude Code session id (CLAUDE_CODE_SESSION_ID)");
  else if (short8(session) === null) missing.push("a valid Claude Code session id (a UUID)");
  if (missing.length) {
    throw new FooterError(`a bot's message must end with its telemetry footer, and this session lacks: ${missing.join("; ")}. Nothing was sent.`);
  }
  return { name, id, session };
}

/** The segment that names the bot: `<name> · bot:<8 hex>`. */
export function botSegment(bot: BotIdentity): string {
  return `${bot.name.trim()} · bot:${short8(bot.id)}`;
}

/** How the footer line is wrapped: `<i>` in an --html send, `__` in the default markdown mode, none in plain text. */
export type FooterMode = "html" | "markdown" | "plain";

const escapeHtml = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Which messenger a footer line is for. Telegram's (the default) is unchanged. iMessage's is plain text and ends with
 * ` · im:<6 hex>`, the reference the sender mints before sending (see the header).
 */
export type FooterChannel =
  | { readonly kind: "telegram" }
  | { readonly kind: "imessage"; readonly ref: string }
  | { readonly kind: "lark"; readonly ref: string };
export const TELEGRAM: FooterChannel = { kind: "telegram" };

/** An iMessage reference: 6 lowercase hex characters, written `im:<ref>` in the footer. */
export const IM_REF_RE = /^[0-9a-f]{6}$/;
/** The suffix that ends an iMessage footer line: ` · im:<ref>`. */
export function imRefSuffix(ref: string): string {
  if (!IM_REF_RE.test(ref)) {
    throw new FooterError(`an iMessage reference is 6 lowercase hex characters, not '${ref}'. Nothing was sent.`);
  }
  return ` · im:${ref}`;
}

/** A Lark reference: 6 lowercase hex characters, written `lk:<ref>` in the footer. */
export const LK_REF_RE = /^[0-9a-f]{6}$/;
/** The suffix that ends a Lark footer line: ` · lk:<ref>`. */
export function lkRefSuffix(ref: string): string {
  if (!LK_REF_RE.test(ref)) {
    throw new FooterError(`a Lark reference is 6 lowercase hex characters, not '${ref}'. Nothing was sent.`);
  }
  return ` · lk:${ref}`;
}

/**
 * The footer line: `via <bot name> · bot:<8 hex> · cc:<8 hex>` for a bot, `via Claude Code · cc:<8 hex>` for a person's
 * session; on iMessage the same, plain, followed by ` · im:<6 hex>`; on Lark the same, plain (the sender styles it
 * italic), followed by ` · lk:<6 hex>`.
 */
export function footerLine(bot: BotIdentity | null = null, mode: FooterMode = "html", channel: FooterChannel = TELEGRAM): string {
  const sid = bot ? bot.session : process.env.CLAUDE_CODE_SESSION_ID?.trim();
  const s8 = short8(sid);
  const cc = s8 ? ` · cc:${s8}` : "";
  if (bot && /[_*~`[\]\\]/.test(bot.name) && mode === "markdown") {
    throw new FooterError("a bot name has none of _ * ~ ` [ ] \\ in a markdown send (use --html). Nothing was sent.");
  }
  if (channel.kind === "imessage" && mode !== "plain") {
    throw new FooterError("an iMessage footer is plain text (iMessage has no italics). Nothing was sent.");
  }
  if (channel.kind === "lark" && mode !== "plain") {
    throw new FooterError("a Lark footer line is plain text; the sender makes it italic with a rich-text style. Nothing was sent.");
  }
  const who = bot ? (mode === "html" ? escapeHtml(botSegment(bot)) : botSegment(bot)) : "Claude Code";
  const body = `via ${who}${cc}`;
  if (channel.kind === "imessage") {
    return `${body}${imRefSuffix(channel.ref)}`;
  }
  if (channel.kind === "lark") {
    return `${body}${lkRefSuffix(channel.ref)}`;
  }
  return mode === "html" ? `<i>${body}</i>` : mode === "markdown" ? `__${body}__` : body;
}

// A line carrying `· bot:<8 hex>` (the old `— name · bot:id · cc:id` paragraph, or a copy of the footer) outside the footer.
const HAND_BOT_LINE = /(^|\n)(?:[^\n]*·[^\n]*|[ \t]*[—–-][^\n]*)\bbot:[0-9a-f]{8}\b[^\n]*/i;
// An old-form footer block of any wording at the end of the message.
const TRAILING_OLD_BLOCK = /(^|\n)------\n(?:Parked by|Sent via|via) Claude Code[^\n]*\s*$/;

/**
 * The message ID a stored (plain, already parsed) text's footer ends with, or null when its last line is no footer or carries
 * no ID. Reads both the one-line footer and the old two-line marker.
 */
export function footerMsgId(raw: string): number | null {
  const tail = TRAILING_LINE.exec(raw)?.[0] ?? TRAILING_OLD_BLOCK.exec(raw)?.[0];
  const m = tail === undefined ? null : MSG_ID_SUFFIX_RE.exec(tail.replace(/[ \t]+$/, ""));
  return m ? Number(m[1]) : null;
}

/** Does a stored (plain, already parsed) text end with a footer, one-line or the old two-line marker? */
export function endsWithFooter(raw: string): boolean {
  return TRAILING_LINE.test(raw) || TRAILING_OLD_BLOCK.test(raw);
}

/**
 * What the caller's own text may not carry: a hand-written bot line (ignoring a real trailing footer), a second footer, or a
 * footer that already names a message ID (only the sender can know it, after the send).
 */
export function ownTextProblem(text: string): string | null {
  const tail = (TRAILING_LINE.exec(text)?.[0] ?? TRAILING_OLD_BLOCK.exec(text)?.[0] ?? "").replace(/(?:<\/i>|__)?[ \t]*$/, "");
  if (MSG_ID_SUFFIX_RE.test(tail)) {
    return "the footer carries a message ID ' · #<id>', which the sender adds after the send (it is this message's own number, unknown before); leave the footer out";
  }
  const body = text.replace(TRAILING_LINE, "").replace(TRAILING_OLD_BLOCK, "");
  if (/(^|\n)------[ \t]*\n(?:Parked by|Sent via|via) Claude Code/.test(body) || ANY_LINE.test(body)) {
    return "the message carries two footers; the sender adds the one footer line";
  }
  if (HAND_BOT_LINE.test(body)) {
    return "the bot's name and id are in the one footer line the sender adds (via <name> · bot:<8 hex> · cc:<8 hex>), never a line of the text; leave out the '— <name> · bot:' line";
  }
  return null;
}

/** The footer to append: a newline and the one line. `context` and `now` are accepted and no longer shown. */
export function sessionFooter(
  _context?: string,
  _now: Date = new Date(),
  bot: BotIdentity | null = null,
  mode: FooterMode = "html",
): string {
  return `\n${footerLine(bot, mode)}`;
}

export interface FooterOptions {
  readonly noFooter?: boolean | undefined;
  /** accepted for old callers; no longer shown in the footer */
  readonly context?: string | undefined;
  readonly now?: Date | undefined;
  /** Set for a bot's session (see resolveBot): its name and id are in the one footer line. */
  readonly bot?: BotIdentity | null | undefined;
  /** how the line is wrapped; default `html` */
  readonly mode?: FooterMode | undefined;
}

/**
 * Append the one footer line unless opted out (noFooter) or one is already present. A bot's message is never opted out; one
 * already ending with a footer must end with THIS bot's line (the old two-line form is refused); a hand-written bot line or
 * a second footer is refused. A person's message keeps a footer it already ends with, the old draft-park marker included.
 */
export function applyFooter(message: string, opts: FooterOptions = {}): string {
  const bot = opts.bot ?? null;
  const mode = opts.mode ?? "html";
  if (opts.noFooter) {
    if (bot) {
      throw new FooterError("a bot's message always ends with its telemetry footer: --no-footer is refused. Nothing was sent.");
    }
    return message;
  }
  const problem = ownTextProblem(message) ?? ownTextProblem(opts.context ?? "");
  if (problem) {
    throw new FooterError(`${problem}. Nothing was sent.`);
  }
  const mine = footerLine(bot, mode);
  const trailing = TRAILING_LINE.exec(message)?.[0].trim();
  if (trailing !== undefined) {
    const plain = (t: string): string => t.replace(/^(?:<i>|__)|(?:<\/i>|__)$/g, "");
    if (bot && plain(trailing) !== plain(mine)) {
      throw new FooterError("the text already ends with a footer line that is not this bot's; leave it out so the sender adds the one line. Nothing was sent.");
    }
    if (!bot && / · bot:[0-9a-f]{8}/.test(trailing)) {
      throw new FooterError("a person's message carries no bot in its footer. Nothing was sent.");
    }
    return message;
  }
  if (FOOTER_RE.test(`\n${message}`)) {
    if (bot) {
      throw new FooterError("the old two-line footer (------ / via Claude Code | …) is refused for a bot; leave it out so the sender adds the one line. Nothing was sent.");
    }
    return message;
  }
  return `${message.replace(/\s+$/, "")}\n${mine}`;
}

// Any line that reads as a provenance footer of any messenger: `via …` carrying a `bot:`, `cc:`, `im:` or `lk:` tag, in any
// wrapping (HTML, Telegram markdown, or Lark/CommonMark `*…*` / `_…_` italics).
const ANY_PROVENANCE_LINE = /(^|\n)[ \t]*(?:<i>|__|\*{1,2}|_)?via [^\n]*\b(?:bot:[0-9a-f]{8}|cc:[0-9a-f]{8}|im:[0-9a-f]{6}|lk:[0-9a-f]{6})(?![0-9a-f])/i;
// A person's footer with no tags at all (`via Claude Code` alone) as the last line.
const BARE_PERSON_LINE = /(^|\n)[ \t]*(?:<i>|__|\*{1,2}|_)?via Claude Code(?:<\/i>|__|\*{1,2}|_)?[ \t]*$/;

/**
 * Why an iMessage body may not be sent as given, or null. The sender alone writes the footer, so the body may carry none:
 * no footer line of any form (Telegram's, iMessage's, the old two-line block), no hand-typed `… · bot:<8 hex>` line, and no
 * `im:<6 hex>` reference anywhere (only the sender mints one, and a copied ref would point the ledger at the wrong message).
 */
export function imessageBodyProblem(body: string): string | null {
  if (!body.trim()) {
    return "the message is empty";
  }
  if (/\bim:[0-9a-f]{6}\b/i.test(body)) {
    return "the text carries an 'im:<6 hex>' reference, which only the sender mints (one per message); leave it out";
  }
  if (/\blk:[0-9a-f]{6}\b/i.test(body)) {
    return "the text carries an 'lk:<6 hex>' reference, which only the Lark sender mints (one per message); leave it out";
  }
  if (endsWithFooter(body) || BARE_PERSON_LINE.test(body.replace(/\s+$/, ""))) {
    return "the text already ends with a footer line; the sender adds the one footer line";
  }
  if (ANY_PROVENANCE_LINE.test(body) || FOOTER_RE.test(`\n${body}`)) {
    return "the text carries a footer line; the sender adds the one footer line";
  }
  if (HAND_BOT_LINE.test(body)) {
    return "the bot's name and id are in the one footer line the sender adds (via <name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>), never a line of the text; leave out the '— <name> · bot:' line";
  }
  return null;
}

/** The final iMessage text: the body (trailing whitespace dropped), one newline, the footer line. Throws FooterError. */
export function applyImessageFooter(body: string, ref: string, bot: BotIdentity | null): string {
  const problem = imessageBodyProblem(body);
  if (problem) {
    throw new FooterError(`${problem}. Nothing was sent.`);
  }
  return `${body.replace(/\s+$/, "")}\n${footerLine(bot, "plain", { kind: "imessage", ref })}`;
}

/**
 * Why a Lark body may not be sent as given, or null: the same rules as iMessage (no footer of any form, no hand-typed bot
 * line, no `im:` or `lk:` reference), since lark-say alone writes the one footer line.
 */
export function larkBodyProblem(body: string): string | null {
  const p = imessageBodyProblem(body);
  return p === null ? null : p.replace("(via <name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>)", "(via <name> · bot:<8 hex> · cc:<8 hex> · lk:<6 hex>)");
}
