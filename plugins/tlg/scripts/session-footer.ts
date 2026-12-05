// session-footer.ts — provenance footer appended to every composed Telegram send (footer v3).
//
// Project policy: every COMPOSED send — `send`, a `send-file` caption, and a `draft` — ends with ONE short footer line, for
// all recipients, so the Telegram history doubles as a provenance trail. `forward` is exempt (it relays existing messages,
// composing no new text). `--no-footer` (opts.noFooter) opts out for a message whose provenance must not travel (e.g. an
// external/sensitive chat, or relaying a one-time code).
//
// Format (v3, byte for byte the same as the staff relay's footer module): ONE line, in italic, on the last line, right
// after the text (one newline: no rule line, no blank line), as small as Telegram allows natively (it has no font size):
//   an Orca bot's send:  <i><bot name> · cc:<8 hex></i>
//   a person's session:  <i>cc:<8 hex></i>
// No `via`, no `bot:<8 hex>`, no "Claude Code" word, no context label, no time (Telegram shows the time); `--context` is
// accepted and no longer shown. `cc:` is the first 8 hex characters of CLAUDE_CODE_SESSION_ID. A person's session with no
// session id has no footer line at all. `<i>` in an --html send (the name HTML-escaped), `__…__` in the default markdown
// mode, plain in a plain-text send.
//
// A bot session is told apart by ORCA_BOT_NAME / ORCA_BOT_ID in the environment (or --bot-name / --bot-id). Any one of them
// makes it a bot's; then the id and CLAUDE_CODE_SESSION_ID must be there, or nothing is sent. The bot's NAME comes from its
// id, as the relay takes it: with a bot registry (--bot-registry / TLG_BOT_REGISTRY, a TOML with `schema = "…/v1"` and
// `[[bot]] id, name`) the name is the one registered under the id's first 8 hex, a given name that differs is refused as a
// forged one, and an id that is not listed is refused. With no registry (the relay's own fallback when it has none) the
// name is ORCA_BOT_NAME / --bot-name as given, and is then required.
//
// A hand-written "— <name> · cc:<8 hex>" or "· bot:<8 hex>" line, a second footer, the old two-line form
// (------ / via Claude Code | …) and --no-footer on a bot's message are refused.
//
// Recognised, never written: the 2026-12-03 line (`via Claude Code · cc:…` / `via <name> · bot:<8 hex> · cc:…`), which the
// relay still recognises so a message sent before 2026-12-04 can be taken back; tlg treats it as an existing footer (a
// person's content ending with one is not re-stamped; a bot's is refused, as it is not this bot's line).
//
// Idempotent: content that already ends with this footer line — or, for a person, with a Claude Code footer of the old form
// such as the "Parked by Claude Code …" marker of a draft tool — is NOT re-stamped, so its own marker survives.

import { readFileSync } from "node:fs";
import process from "node:process";

export const FOOTER_RULE = "------";

// The OLD two-line footer under any marker wording (a person's draft-park marker still uses it). Anchored to the rule line
// so prose that merely mentions it does not match. A bot's text may not carry it.
export const FOOTER_RE = /\n------\n(?:Parked by|Sent via|via) Claude Code(?: \| |\n|$)/;

// The footer text, as the relay's bot-footer.ts has it: v3 `<name> · cc:<8 hex>` or `cc:<8 hex>`, and the 2026-12-03 line
// (`via Claude Code[ · cc:…]` / `via <name> · bot:<8 hex>[ · cc:…]`), recognised only.
const NEW_BODY = "(?:(?![—–\\-\\s])[^\\n<>]{1,120}? · )?cc:[0-9a-f]{8}";
const LEGACY_BODY = "via (?:Claude Code(?: · cc:[0-9a-f]{8})?|[^\\n<>]{1,120}? · bot:[0-9a-f]{8}(?: · cc:[0-9a-f]{8})?)";
const LINE_BODY = `(?:${NEW_BODY}|${LEGACY_BODY})`;
// The one-line footer as the text's last line, in any of its three wrappings (a stored message has none).
const TRAILING_LINE = new RegExp(`(^|\\n)(?:<i>${LINE_BODY}</i>|__${LINE_BODY}__|${LINE_BODY})[ \\t]*$`);
// Any wrapped one-line footer anywhere in the text (to refuse a second one).
const ANY_LINE = new RegExp(`^(?:<i>${LINE_BODY}</i>|__${LINE_BODY}__)[ \\t]*$`, "m");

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

/** The schema line of a bot registry file: a version-1 name (`<name>/v1`), as the staff relay's own bot list declares it. */
export const BOT_REGISTRY_SCHEMA = /^[a-z0-9][a-z0-9-]*\/v1$/;

/** The Orca bots a footer may name: the first 8 hex of a bot id, to its registered name. */
export interface BotRegistry {
  readonly names: ReadonlyMap<string, string>;
}

/** Parses and checks a registry document (`schema`, `[[bot]] id, name`) by the relay's rules; throws on the first broken one. */
export function parseBotRegistry(doc: unknown): BotRegistry {
  const d = doc as { schema?: unknown; bot?: unknown } | null | undefined;
  if (typeof d?.schema !== "string" || !BOT_REGISTRY_SCHEMA.test(d.schema)) {
    throw new FooterError('bot registry: schema must be a version-1 name, "<name>/v1"');
  }
  const extraTop = Object.keys(d).filter((k) => k !== "schema" && k !== "bot");
  if (extraTop.length) throw new FooterError(`bot registry: unknown top-level keys: ${extraTop.join(", ")}`);
  if (!Array.isArray(d.bot) || d.bot.length === 0) throw new FooterError("bot registry: no [[bot]] entries");
  const names = new Map<string, string>();
  for (const [i, raw] of d.bot.entries()) {
    const b = raw as Record<string, unknown>;
    const where = `bot registry: bot #${i + 1}`;
    const extra = Object.keys(b).filter((k) => k !== "id" && k !== "name");
    if (extra.length) throw new FooterError(`${where}: unknown keys ${extra.join(", ")}`);
    if (typeof b.id !== "string" || typeof b.name !== "string") throw new FooterError(`${where}: id and name are strings`);
    const id8 = short8(b.id);
    if (id8 === null) throw new FooterError(`${where}: id is a hex id or UUID`);
    const name = b.name.trim();
    if (!name || name.length > BOT_NAME_MAX || /[\p{C}\u2028\u2029]/u.test(name) || name !== b.name) {
      throw new FooterError(`${where}: name is 1 to ${BOT_NAME_MAX} printable characters, no edge spaces`);
    }
    if (names.has(id8)) throw new FooterError(`${where}: id ${id8} is listed twice`);
    names.set(id8, name);
  }
  return { names };
}

/** Reads and parses a registry TOML file. */
export function loadBotRegistry(path: string): BotRegistry {
  let doc: unknown;
  try {
    doc = Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new FooterError(`bot registry ${path} cannot be read: ${(e as Error).message}`);
  }
  return parseBotRegistry(doc);
}

/** The registered name of a bot id, as the relay resolves it; a given name that differs is a forged one. */
export function registeredName(reg: BotRegistry, id: string, given?: string): { name: string } | { problem: string } {
  const id8 = short8(id);
  const name = id8 === null ? undefined : reg.names.get(id8);
  if (name === undefined) {
    return { problem: `the bot id ${id8 ?? "(not a hex id)"} is not in the bot registry; ask for it to be added` };
  }
  if (given !== undefined && given.trim() !== "" && given.trim() !== name) {
    return { problem: `the bot id ${id8} is registered as "${name}", not "${given.trim()}": a session signs only as its own bot` };
  }
  return { name };
}

/** Does this session carry any bot signal (ORCA_BOT_NAME / ORCA_BOT_ID, or a --bot-name / --bot-id flag)? */
export function isBotSession(
  env: Record<string, string | undefined>,
  flags: { botName?: string | undefined; botId?: string | undefined } = {},
): boolean {
  return (
    flags.botName !== undefined || flags.botId !== undefined || Boolean(env.ORCA_BOT_NAME?.trim()) || Boolean(env.ORCA_BOT_ID?.trim())
  );
}

/**
 * Is this session a bot's? None of the signals set: null (a person's session). Any one set: the id and the session must be
 * present and valid. With a `registry` the name is the one registered under the id (a given name that differs, or an id not
 * listed, is refused); without one it is ORCA_BOT_NAME / --bot-name, then required. Anything wrong is a FooterError.
 */
export function resolveBot(
  env: Record<string, string | undefined> = process.env,
  flags: { botName?: string | undefined; botId?: string | undefined } = {},
  registry: BotRegistry | null = null,
): BotIdentity | null {
  if (!isBotSession(env, flags)) {
    return null;
  }
  const given = (flags.botName ?? env.ORCA_BOT_NAME ?? "").trim();
  const id = (flags.botId ?? env.ORCA_BOT_ID ?? "").trim();
  const session = (env.CLAUDE_CODE_SESSION_ID ?? "").trim();
  const missing: string[] = [];
  const idOk = short8(id) !== null;
  let name = given;
  if (!id) missing.push("the bot id (ORCA_BOT_ID or --bot-id)");
  else if (!idOk) missing.push("a bot id that is hex (at least 8 hex characters)");
  if (registry && idOk) {
    const reg = registeredName(registry, id, given);
    if ("problem" in reg) missing.push(reg.problem);
    else name = reg.name;
  } else if (!given) {
    missing.push("the bot name (ORCA_BOT_NAME or --bot-name)");
  } else if (given.length > BOT_NAME_MAX || /[\p{C}\u2028\u2029]/u.test(given) || given.includes(" | ")) {
    missing.push(`a bot name of 1 to ${BOT_NAME_MAX} printable characters on one line, without ' | '`);
  }
  if (!session) missing.push("the Claude Code session id (CLAUDE_CODE_SESSION_ID)");
  else if (short8(session) === null) missing.push("a valid Claude Code session id (a UUID)");
  if (missing.length) {
    throw new FooterError(`a bot's message must end with its footer line, and this session lacks: ${missing.join("; ")}. Nothing was sent.`);
  }
  return { name, id, session };
}

/** The segment that names the bot: its name alone (the id is not shown). */
export function botSegment(bot: BotIdentity): string {
  return bot.name.trim();
}

/** How the footer line is wrapped: `<i>` in an --html send, `__` in the default markdown mode, none in plain text. */
export type FooterMode = "html" | "markdown" | "plain";

const escapeHtml = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The footer line: `<bot name> · cc:<8 hex>` for a bot, `cc:<8 hex>` for a person's session, and the empty string for a
 * person's session with no session id (no footer at all).
 */
export function footerLine(bot: BotIdentity | null = null, mode: FooterMode = "html"): string {
  const sid = bot ? bot.session : process.env.CLAUDE_CODE_SESSION_ID?.trim();
  const s8 = short8(sid);
  if (bot && /[_*~`[\]\\]/.test(bot.name) && mode === "markdown") {
    throw new FooterError("a bot name has none of _ * ~ ` [ ] \\ in a markdown send (use --html). Nothing was sent.");
  }
  const who = bot ? [mode === "html" ? escapeHtml(botSegment(bot)) : botSegment(bot)] : [];
  const body = [...who, ...(s8 ? [`cc:${s8}`] : [])].join(" · ");
  if (!body) return "";
  return mode === "html" ? `<i>${body}</i>` : mode === "markdown" ? `__${body}__` : body;
}

// A hand-written bot tag outside the footer: a line with an older `· bot:<8 hex>`, or a `— <name> · cc:<8 hex>` paragraph.
const HAND_BOT_LINE =
  /(^|\n)(?:[^\n]*·[^\n]*\bbot:[0-9a-f]{8}\b[^\n]*|[ \t]*[—–-][^\n]*\bbot:[0-9a-f]{8}\b[^\n]*|[ \t]*[—–][^\n]* · cc:[0-9a-f]{8}[ \t]*(?=\n|$))/i;
// An old-form footer block of any wording at the end of the message.
const TRAILING_OLD_BLOCK = /(^|\n)------\n(?:Parked by|Sent via|via) Claude Code[^\n]*\s*$/;

/** What the caller's own text may not carry: a hand-written bot line (ignoring a real trailing footer), or a second footer. */
export function ownTextProblem(text: string): string | null {
  const body = text.replace(TRAILING_LINE, "").replace(TRAILING_OLD_BLOCK, "");
  if (/(^|\n)------[ \t]*\n(?:Parked by|Sent via|via) Claude Code/.test(body) || ANY_LINE.test(body)) {
    return "the message carries two footers; the sender adds the one footer line";
  }
  if (HAND_BOT_LINE.test(body)) {
    return "the bot's name is in the one footer line the sender adds (<name> · cc:<8 hex>), never a line of the text; leave out the '— <name> · cc:' line";
  }
  return null;
}

/** The footer to append: a newline and the one line, or nothing when there is no line. `context` and `now` are not shown. */
export function sessionFooter(
  _context?: string,
  _now: Date = new Date(),
  bot: BotIdentity | null = null,
  mode: FooterMode = "html",
): string {
  const line = footerLine(bot, mode);
  return line ? `\n${line}` : "";
}

export interface FooterOptions {
  readonly noFooter?: boolean | undefined;
  /** accepted for old callers; no longer shown in the footer */
  readonly context?: string | undefined;
  readonly now?: Date | undefined;
  /** Set for a bot's session (see resolveBot): its name is in the one footer line. */
  readonly bot?: BotIdentity | null | undefined;
  /** how the line is wrapped; default `html` */
  readonly mode?: FooterMode | undefined;
}

const unwrap = (t: string): string => t.replace(/^(?:<i>|__)|(?:<\/i>|__)$/g, "");

/** Does a trailing footer line name a bot: a v3 `<name> · cc:<8 hex>`, or an older `· bot:<8 hex>`? */
function namesBot(line: string): boolean {
  const bare = unwrap(line);
  return / · bot:[0-9a-f]{8}/.test(bare) || (!bare.startsWith("via ") && / · cc:[0-9a-f]{8}$/.test(bare));
}

/**
 * Append the one footer line unless opted out (noFooter) or one is already present. A bot's message is never opted out; one
 * already ending with a footer must end with THIS bot's line (an older line and the old two-line form are refused); a
 * hand-written bot line or a second footer is refused. A person's message keeps a footer it already ends with, the old
 * draft-park marker included, unless that footer names a bot. A person's session with no session id gets no footer.
 */
export function applyFooter(message: string, opts: FooterOptions = {}): string {
  const bot = opts.bot ?? null;
  const mode = opts.mode ?? "html";
  if (opts.noFooter) {
    if (bot) {
      throw new FooterError("a bot's message always ends with its footer line: --no-footer is refused. Nothing was sent.");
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
    if (bot && unwrap(trailing) !== unwrap(mine)) {
      throw new FooterError("the text already ends with a footer line that is not this bot's; leave it out so the sender adds the one line. Nothing was sent.");
    }
    if (!bot && namesBot(trailing)) {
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
  return mine ? `${message.replace(/\s+$/, "")}\n${mine}` : message;
}
