/**
 * Finds commands that send an iMessage or SMS directly, around the one sender (tlg's imsg-say), which adds the provenance
 * footer, mints the im: reference, writes the request ledger and confirms the row in chat.db (owner, 2026-12-13).
 *
 * A raw send is any of:
 *   - `imsg` with a sending subcommand (send, send-rich, send-multipart, send-attachment, send-sticker, send-balloon, poll);
 *   - `imessage-reply` without --dry-run (it presses Return in Messages);
 *   - `osascript` whose AppleScript or JXA addresses Messages (by name or bundle id) and says `send`;
 *   - `shortcuts run` of a shortcut whose name says message, iMessage, SMS or text;
 *   - inline code (`python3 -c`, `node -e`, `bun -e`, `ruby -e`, `perl -e`, or a heredoc fed to one) that runs
 *     `imsg send` or `imessage-reply`.
 * Read-only use passes: `imsg history|chats|watch|group|stats|status|…`, `imsg send --help`, `imessage-reply --dry-run`,
 * sqlite3 on chat.db. imsg-say itself never matches: its program word is `imsg-say` (or a path ending in imsg-say.ts), and
 * the imsg and imessage-reply it runs are its own children, which no Bash hook sees.
 *
 * Parsing goes through the shared invocation walker, so a send named inside a quoted argument, a comment, a commit message
 * or a heredoc written to a file is a mention, not a send; `bash -c`, `env`, `sudo`, assignments, `$(…)`, ssh remote
 * commands and pueue tasks are looked through. Pure: no I/O except reading an AppleScript file named on the command line.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { walkShellInvocations, type ShellInvocation } from "./shell-command-invocation-walker.ts";

export interface RawSendFinding {
  /** Which door: imsg, imessage-reply, osascript, shortcuts, inline code. */
  readonly route: string;
  /** The invocation as written (trimmed to 100 characters). */
  readonly asWritten: string;
}

const PREFILTER = /imsg|imessage-reply|osascript|shortcuts|python|node|bun|ruby|perl|deno/;
const IMSG_SENDING = new Set(["send", "send-rich", "send-multipart", "send-attachment", "send-sticker", "send-balloon", "poll"]);
const HELP = new Set(["--help", "-h", "help", "--version"]);
const MESSAGES_APP = /(?:tell\s+application\s+(?:id\s+)?|Application\(\s*)\\*["'](?:Messages|com\.apple\.(?:iChat|MobileSMS))\\*["']/i;
const SAYS_SEND = /\bsend\b/i;
const SEND_SHORTCUT = /message|imessage|\bsms\b|\btext/i;
const INLINE_INTERPRETERS = new Set(["python", "python3", "node", "bun", "ruby", "perl", "deno"]);
const INLINE_SEND = /\bimsg["'`]?[\s,[]*["'`]?\s*(?:send|send-rich|send-multipart|send-attachment|send-sticker|send-balloon|poll)\b|\bimessage-reply\b(?![^\n]*--dry-run)/;

function asWritten(inv: ShellInvocation): string {
  const programAt = inv.commandWords.length - inv.args.length - 1;
  const text = inv.commandWords
    .slice(programAt)
    .map((w) => w.raw)
    .join(" ");
  return text.length > 100 ? `${text.slice(0, 97)}...` : text;
}

/** The AppleScript/JXA an osascript invocation runs, as far as the command shows it. */
function osascriptSource(inv: ShellInvocation, whole: string): string {
  const parts: string[] = [];
  let fileArg: string | null = null;
  for (let i = 0; i < inv.args.length; i++) {
    const a = inv.args[i]!.value;
    if (a === "-e" && i + 1 < inv.args.length) {
      parts.push(inv.args[++i]!.value);
      continue;
    }
    if (a === "-l" || a === "-s") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    fileArg = a;
    break;
  }
  if (parts.length) return parts.join("\n");
  if (fileArg && fileArg !== "-") {
    try {
      if (existsSync(fileArg) && statSync(fileArg).size < 256_000) return readFileSync(fileArg, "utf8");
    } catch {
      // unreadable: fall through to the command text
    }
    return "";
  }
  // The script comes on stdin (a pipe or a heredoc): it is somewhere in the command's own text.
  return whole;
}

export function findRawImessageSends(command: string): RawSendFinding[] {
  const found: RawSendFinding[] = [];
  if (!PREFILTER.test(command)) return found;
  walkShellInvocations(command, PREFILTER, (inv) => {
    const args = inv.args.map((w) => w.value);
    switch (inv.program) {
      case "imsg": {
        const sub = args.find((a) => !a.startsWith("-"));
        // `--help` passes only when nothing to send is given (a body of "--help" is still a send).
        const helpOnly = args.some((a) => HELP.has(a)) && !args.some((a) => /^--(?:text|file|to|chat-id|chat-guid|chat-identifier)(?:=|$)/.test(a));
        if (sub && IMSG_SENDING.has(sub) && !helpOnly) found.push({ route: `imsg ${sub}`, asWritten: asWritten(inv) });
        return;
      }
      case "imessage-reply": {
        if (!args.some((a) => a === "--dry-run" || a === "--help=json" || HELP.has(a))) found.push({ route: "imessage-reply", asWritten: asWritten(inv) });
        return;
      }
      case "osascript": {
        const src = osascriptSource(inv, command);
        if (MESSAGES_APP.test(src) && SAYS_SEND.test(src)) found.push({ route: "osascript to Messages", asWritten: asWritten(inv) });
        return;
      }
      case "shortcuts": {
        if (args[0] === "run" && args[1] !== undefined && SEND_SHORTCUT.test(args[1])) found.push({ route: "shortcuts run", asWritten: asWritten(inv) });
        return;
      }
      default: {
        if (!INLINE_INTERPRETERS.has(inv.program.replace(/\d+(\.\d+)*$/, "")) && !INLINE_INTERPRETERS.has(inv.program)) return;
        const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-");
        if (flag === -1) return;
        const code = args[flag] === "-" ? command : (args[flag + 1] ?? "");
        if (INLINE_SEND.test(code)) found.push({ route: `inline ${inv.program} code`, asWritten: asWritten(inv) });
      }
    }
  });
  return found;
}
