// session-footer.ts — provenance footer appended to every composed Telegram send.
//
// Project policy: every COMPOSED send — `send`, a `send-file` caption, and a `draft` —
// carries a session-reference footer, for all recipients, so the Telegram history doubles
// as a provenance trail. `forward` is exempt (it relays existing messages, composing no new
// text). `--no-footer` (opts.noFooter) opts out for a message whose provenance must not
// travel (e.g. an external/sensitive chat, or relaying a one-time code); `--context` adds
// an optional label.
//
// Format:
//   ------
//   via Claude Code | session <uuid> | <context> | <timestamp>
//
// A message sent for an Orca bot has the SAME one block, with the bot inside the line, never a line of its own:
//   ------
//   via Claude Code | <bot name> · bot:<8 hex> | session <8 hex> | <context> | <timestamp>
// A bot session is told apart by ORCA_BOT_NAME / ORCA_BOT_ID in the environment (or --bot-name / --bot-id). Any one of
// them makes it a bot's; then name, id and CLAUDE_CODE_SESSION_ID must all be there, or nothing is sent. A hand-written
// "— <name> · bot:<id>" line, a second footer, and --no-footer on a bot's message are refused. A person's session keeps
// "via Claude Code | session <uuid> | <context> | <timestamp>".
//
// The context label is OPT-IN: it is included only when `--context` is passed. It never
// defaults to the working-directory name, which would disclose a project or client folder
// name to every recipient. The session id and timestamp carry the reference on their own.
//
// Idempotent: content that already contains a Claude Code footer — e.g. text piped from a
// draft tool whose marker reads "Parked by Claude Code …" — is NOT re-stamped, so its own
// marker survives.

import process from "node:process";

export const FOOTER_RULE = "------";

// Matches an existing Claude Code provenance footer under any marker wording so we never
// double-stamp. Anchored to the rule line to avoid matching prose that merely mentions it. A footer
// made without a session id ("via Claude Code | 2026-11-26 12:00 PCT") counts too (2026-11-26).
export const FOOTER_RE = /\n------\n(?:Parked by|Sent via|via) Claude Code(?: \| |\n|$)/;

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

/** The segment inside the block: `<name> · bot:<8 hex>`. */
export function botSegment(bot: BotIdentity): string {
  return `${bot.name.trim()} · bot:${short8(bot.id)}`;
}

// A line carrying `· bot:<8 hex>` (the old `— name · bot:id · cc:id` paragraph, or a copy of the segment) outside the block.
const HAND_BOT_LINE = /(^|\n)(?:[^\n]*·[^\n]*|[ \t]*[—–-][^\n]*)\bbot:[0-9a-f]{8}\b[^\n]*/i;
// A footer block of any wording at the end of the message.
const TRAILING_BLOCK = /(^|\n)------\n(?:Parked by|Sent via|via) Claude Code[^\n]*\s*$/;

/** What the caller's own text may not carry: a hand-written bot line (ignoring a real trailing block), or a second footer. */
export function ownTextProblem(text: string): string | null {
  const body = text.replace(TRAILING_BLOCK, "");
  if (/(^|\n)------[ \t]*\n(?:Parked by|Sent via|via) Claude Code/.test(body)) {
    return "the message carries two footer blocks; the sender adds the one block";
  }
  if (HAND_BOT_LINE.test(body)) {
    return "the bot's name and id are a segment of the one footer line (via Claude Code | <name> · bot:<8 hex> | session …), never a line of the text; leave out the '— <name> · bot:' line";
  }
  return null;
}

/** The footer block to append. `context` is an opt-in label; omitted when not supplied. A bot's name and id go inside the line. */
export function sessionFooter(context?: string, now: Date = new Date(), bot: BotIdentity | null = null): string {
  const sid = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  const ctx = (context ?? "").trim();
  const parts = ["via Claude Code"];
  if (bot) {
    parts.push(botSegment(bot), `session ${short8(bot.session)}`);
  } else if (sid) {
    parts.push(`session ${sid}`);
  }
  if (ctx) {
    parts.push(ctx);
  }
  parts.push(localTimestamp(now));
  return `\n\n${FOOTER_RULE}\n${parts.join(" | ")}`;
}

export interface FooterOptions {
  readonly noFooter?: boolean | undefined;
  readonly context?: string | undefined;
  readonly now?: Date | undefined;
  /** Set for a bot's session (see resolveBot): its name and id go inside the one footer line. */
  readonly bot?: BotIdentity | null | undefined;
}

/**
 * Append the session footer unless opted out (noFooter) or one is already present. A bot's message is never opted out; one
 * already carrying a footer must carry THIS bot's segment in it; a hand-written bot line or a second block is refused.
 */
export function applyFooter(message: string, opts: FooterOptions = {}): string {
  const bot = opts.bot ?? null;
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
  if (FOOTER_RE.test(`\n${message}`)) {
    if (bot && !message.includes(`| ${botSegment(bot)} |`)) {
      throw new FooterError("the text already ends with a footer that does not carry this bot's segment; leave the footer out so the sender adds the one block. Nothing was sent.");
    }
    if (!bot && HAND_BOT_LINE.test(message.match(TRAILING_BLOCK)?.[0] ?? "")) {
      throw new FooterError("a person's message carries no bot segment in its footer. Nothing was sent.");
    }
    return message;
  }
  return message + sessionFooter(opts.context, opts.now, bot);
}
