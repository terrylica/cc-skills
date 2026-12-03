// bot-footer.ts — the ONE footer block every message this Telegram bot sends ends with.
//
//   ------
//   via Claude Code | <bot name> · bot:<8 hex> | <YYYY-MM-DD HH:MM zone>
//
// The bot's name and id are a segment INSIDE the block's one line, never a line of their own above it (project policy).
// The bot has no Claude Code session of its own, so there is no session segment. The id is the first
// 8 hex characters of the SHA-256 of the numeric Telegram bot id (the token's part before the colon). Dependency-free;
// identical copies live in gmail-commander and calcom-commander (a plugin cannot import another's file).

const BLOCK = /(^|\n)------\nvia Claude Code[^\n]*\s*$/;
const HAND_BOT_LINE = /(^|\n)(?:[^\n]*·[^\n]*|[ \t]*[—–-][^\n]*)\bbot:[0-9a-f]{8}\b[^\n]*/i;

export class FooterError extends Error {}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function botId8(token: string): Promise<string> {
  const numeric = /^(\d+):/.exec(token)?.[1];
  if (!numeric) throw new FooterError("bot token has an unexpected shape");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(numeric));
  return [...new Uint8Array(d)].slice(0, 4).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function stamp(now: Date = new Date(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const date = now.toLocaleDateString("en-CA", { timeZone: zone });
  const time = now.toLocaleTimeString("en-US", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false });
  const abbr = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
    .formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? "";
  return `${date} ${time} ${abbr}`.trim();
}

/** What the caller's own text may not carry: a hand-written `— name · bot:id` line, or a footer block of its own. */
export function ownTextProblem(text: string): string | null {
  if (/(^|\n)------[ \t]*\nvia Claude Code/.test(text.replace(BLOCK, ""))) return "a second footer block";
  if (HAND_BOT_LINE.test(text.replace(BLOCK, ""))) return "a bot line of its own (the bot is a segment of the one footer line)";
  return null;
}

/**
 * `text` with the one footer block. HTML texts get the name escaped. A text that already ends with this bot's block is
 * returned as it is; one with a hand-written bot line, or another bot's block, is refused (FooterError), never sent.
 */
export async function withBotFooter(
  text: string,
  o: { token: string; name: string; html: boolean; now?: Date },
): Promise<string> {
  const name = o.name.trim();
  if (!name || name.length > 48 || name.includes(" | ") || /[\p{C}\u2028\u2029]/u.test(name))
    throw new FooterError("the bot name is 1 to 48 printable characters on one line, without ' | '");
  const seg = `${o.html ? escapeHtml(name) : name} · bot:${await botId8(o.token)}`;
  const m = BLOCK.exec(text);
  if (m) {
    if (m[0].includes(`| ${seg} |`) || m[0].includes(`| ${seg}\n`) || m[0].trimEnd().endsWith(seg)) return text;
    throw new FooterError("the text already ends with a footer that does not carry this bot");
  }
  const problem = ownTextProblem(text);
  if (problem) throw new FooterError(`${problem}; nothing was sent`);
  return `${text.replace(/\s+$/, "")}\n\n------\nvia Claude Code | ${seg} | ${stamp(o.now)}`;
}
