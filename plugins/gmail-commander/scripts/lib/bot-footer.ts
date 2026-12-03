// bot-footer.ts — the ONE footer line every message this Telegram bot sends ends with.
//
//   <i>via <bot name> · bot:<8 hex></i>
//
// One italic line on the last line, right after the text (one newline: no rule line, no blank line), as small as Telegram
// allows natively (it has no font size). The responsible bot is always in it. No "Claude Code" word, no context and no time
// (Telegram shows the time). The bot has no Claude Code session of its own, so there is no `cc:` part. The id is the first
// 8 hex characters of the SHA-256 of the numeric Telegram bot id (the token's part before the colon). `<i>` in an HTML send,
// `_…_` in MarkdownV2, none in plain text. Dependency-free; identical copies live in gmail-commander and calcom-commander
// (a plugin cannot import another's file).

// The footer line as the text's last line, in any of its wrappings (italic tags, underscores, plain).
const LAST_LINE = /(^|\n)(?:<i>via [^\n<>]{1,120}? · bot:[0-9a-f]{8}<\/i>|_via [^\n_]{1,120}? · bot:[0-9a-f]{8}_|via [^\n<>]{1,120}? · bot:[0-9a-f]{8})[ \t]*$/;
// The old two-line block, which is no longer written and which a text may not carry.
const OLD_BLOCK = /(^|\n)------[ \t]*\nvia Claude Code/;
const HAND_BOT_LINE = /(^|\n)(?:[^\n]*·[^\n]*|[ \t]*[—–-][^\n]*)\bbot:[0-9a-f]{8}\b[^\n]*/i;

export class FooterError extends Error {}

/**
 * Characters a caller must leave free under Telegram's 4,096-character message limit for the line appended here:
 * "\n<i>via " (8) + a name of at most 48 + " · bot:<8 hex></i>" (18), well under this. Telegram counts the text after HTML
 * parsing, so an escaped name costs no more than the plain one.
 */
export const BOT_FOOTER_RESERVE = 128;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// MarkdownV2 reserves these characters; the footer's own "." and "·"-free text among them.
const escapeMdV2 = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
const unescapeMdV2 = (s: string) => s.replace(/\\([_*[\]()~`>#+\-=|{}.!\\])/g, "$1");

export async function botId8(token: string): Promise<string> {
  const numeric = /^(\d+):/.exec(token)?.[1];
  if (!numeric) throw new FooterError("bot token has an unexpected shape");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(numeric));
  return [...new Uint8Array(d)].slice(0, 4).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the caller's own text may not carry: the old two-line footer, a second footer, or a hand-written `— name · bot:id` line. */
export function ownTextProblem(text: string): string | null {
  const body = text.replace(LAST_LINE, "");
  if (OLD_BLOCK.test(body)) return "the old ------ footer, which is no longer written";
  if (HAND_BOT_LINE.test(body)) return "a bot line of its own (the bot is in the one footer line)";
  return null;
}

/**
 * `text` with the one footer line. HTML texts get the name escaped and the line in `<i>`; MarkdownV2 texts
 * (`markdownV2: true`) get the whole line escaped inside `_…_`. A text that already ends with this bot's line is returned as
 * it is; one with a hand-written bot line, the old block, or another bot's line is refused (FooterError), never sent.
 */
export async function withBotFooter(
  text: string,
  o: { token: string; name: string; html: boolean; markdownV2?: boolean; now?: Date },
): Promise<string> {
  const name = o.name.trim();
  if (!name || name.length > 48 || /[\p{C}\u2028\u2029]/u.test(name))
    throw new FooterError("the bot name is 1 to 48 printable characters on one line");
  const plain = `via ${name} · bot:${await botId8(o.token)}`;
  // Under MarkdownV2 the checks read the text as the reader sees it, without its escapes.
  const seen = o.markdownV2 ? unescapeMdV2(text) : text;
  const m = LAST_LINE.exec(seen);
  if (m) {
    const theirs = m[0].trim().replace(/^<i>|<\/i>$/g, "").replace(/^_|_$/g, "");
    if (theirs === plain || theirs === (o.html ? escapeHtml(plain) : plain)) return text;
    throw new FooterError("the text already ends with a footer line that is not this bot's");
  }
  const problem = ownTextProblem(seen);
  if (problem) throw new FooterError(`${problem}; nothing was sent`);
  const line = o.html ? `<i>${escapeHtml(plain)}</i>` : o.markdownV2 ? `_${escapeMdV2(plain)}_` : plain;
  return `${text.replace(/\s+$/, "")}\n${line}`;
}
