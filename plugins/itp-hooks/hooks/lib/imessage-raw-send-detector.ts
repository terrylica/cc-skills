/**
 * Finds commands that send an iMessage or SMS directly, around the one sender (tlg's imsg-say), which adds the provenance
 * footer, mints the im: reference, writes the request ledger and confirms the row in chat.db (owner, 2026-12-13).
 *
 * A raw send is any of:
 *   - `imsg` with an outgoing subcommand: send and its siblings, poll, edit, react, tapback, typing, unsend,
 *     notify-anyways and the chat-* writers (imsg-say offers none of the others, so they need the escape);
 *   - `imessage-reply` without a standalone --dry-run (it presses Return in Messages);
 *   - `osascript` whose AppleScript or JXA addresses Messages (`tell app|application [id] "Messages"`, the bundle ids,
 *     `Application('Messages')`, in any quoting) and says `send`;
 *   - `shortcuts run` of a shortcut whose name reads as messaging;
 *   - inline or piped interpreter code (python, node, bun, deno, ruby, perl, tsx; `-c`/`-e`, a heredoc, a pipe) that
 *     spawns one of those;
 *   - any of these behind a runner or indirection: `uv run`, `uvx`, `npx`, `bunx`, `pnpm dlx`, `pipx run`, `poetry run`,
 *     `watch`, `find -exec`, `eval`, `echo … | bash`, `$(which imsg)`, `$VAR` or an alias set to imsg.
 * Read-only use passes: `imsg history|chats|watch|group|stats|status|rpc`, `--help`, `imessage-reply --dry-run`, sqlite3 on
 * chat.db, imsg-say itself (its tools run as its own children, which no Bash hook sees), and plain mentions.
 *
 * A text-matching guard cannot see what is not in the command: a script file run later, a program that sends through
 * Messages' private frameworks, a shortcut with an unrelated name, keystrokes into the Messages window, or a value built
 * at run time. The spoke lists these; the sender's own tests and a repository-level sender audit cover them.
 *
 * Parsing goes through the shared invocation walker. Pure, bounded: the only I/O is reading an AppleScript file named on
 * the command line, and only when it is a regular file under 256 KB (never a FIFO, device or directory).
 *
 * The program resolution (runners, `$(which …)`, `$VAR`, aliases), the spawn-API and interpreter lists are exported for
 * lark-raw-send-detector.ts, which guards Lark sends the same way.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, walkShellInvocations, type ShellInvocation } from "./shell-command-invocation-walker.ts";

export interface RawSendFinding {
  /** Which door: imsg, imessage-reply, osascript, shortcuts, inline code, a shell reading stdin. */
  readonly route: string;
  /** The invocation as written (trimmed to 100 characters). */
  readonly asWritten: string;
}

/** Nothing can send unless one of these words is somewhere in the command. */
const CHEAP = /imsg|imessage|osascript|shortcuts|Messages|MobileSMS|iChat/i;
const IMSG_OUTGOING = new Set([
  "send",
  "send-rich",
  "send-multipart",
  "send-attachment",
  "send-sticker",
  "send-balloon",
  "poll",
  "edit",
  "react",
  "tapback",
  "typing",
  "unsend",
  "notify-anyways",
  "chat-create",
  "chat-name",
  "chat-photo",
  "chat-add-member",
  "chat-remove-member",
  "chat-leave",
]);
const HELP = new Set(["--help", "-h", "help", "--version"]);
const IMSG_TARGET_FLAG = /^--(?:text|file|to|chat-id|chat-guid|chat-identifier)(?:=|$)/;
const REPLY_VALUE_FLAGS = new Set(["--to", "--reply-to-guid", "--reply-to-text", "--text", "--text-file", "--needle", "--pick", "--confirm-timeout-s"]);
const MESSAGES_APP = /(?:tell\s+(?:application|app)\s+(?:id\s+)?|Application\s*\(\s*)\\*["']?\\*(?:Messages|com\.apple\.(?:iChat|MobileSMS))\b/i;
const SAYS_SEND = /\bsend\b/i;
const OUTGOING_ALT = [...IMSG_OUTGOING].map((s) => s.replace(/-/g, "\\-")).join("|");
/** `imsg send` (or a sibling) in shell text or an argv list: imsg, quotes/commas/brackets, the subcommand. */
const TEXT_SEND = new RegExp(
  `\\bimsg["'\`]?[\\s,[]*(?:\\{\\s*args\\s*:\\s*\\[\\s*)?["'\`]?\\s*(?:${OUTGOING_ALT})\\b|\\bimessage-reply\\b(?![^\\n]*--dry-run)`,
);
/** Code that starts a process: only then can inline code send (a print() that mentions imsg send cannot). */
export const SPAWN_API = /subprocess|os\.system|popen|spawn|Deno\.Command|Deno\.run|\bexec(?:File|Sync|FileSync|vp?|lp?)?\s*\(|child_process|Bun\.\$|\$`|\bsystem\s*\(|Open3|qx|`[^`]*\bimsg\b|`[^`]*osascript/i;
export const INTERPRETERS = new Set(["python", "node", "bun", "deno", "ruby", "perl", "tsx", "ts-node", "pypy"]);
export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const SHORTCUT_VALUE_FLAGS = new Set(["-i", "--input-path", "-o", "--output-path", "--output-type"]);
const SEND_SHORTCUT = [
  /\b(?:i?messages?|sms|mms)\b/i,
  /^send\b/i,
  /^text\s+(?!(?:expander|edit(?:or)?|replace(?:ment)?|case|clean(?:er|up)?|extract(?:or)?|format(?:ter)?|to\s+speech|recogni|size)\b)/i,
];
const MAX_DEPTH = 3;

function trim(text: string): string {
  return text.length > 100 ? `${text.slice(0, 97)}...` : text;
}

export function asWritten(inv: ShellInvocation): string {
  const programAt = inv.commandWords.length - inv.args.length - 1;
  return trim(
    inv.commandWords
      .slice(programAt)
      .map((w) => w.raw)
      .join(" "),
  );
}

/** Re-quote argument values so a runner's inner command can be walked again. */
function quote(v: string): string {
  return /^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** `$(which imsg)`, `` `command -v imsg` ``, `"$(type -p imsg)"` and the like → the program they look up; else null. */
function lookedUp(text: string): string | null {
  const m = /^["']?(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p|whence\s+-p)\s+["']?([^\s)`"']+)["']?\s*(?:\)|`)["']?$/.exec(text.trim());
  return m ? basename(m[1]!) : null;
}

/** The program a word names, looking through `$(which imsg)` (quoted or not), `$VAR`/`"$VAR"` set in the command, and an alias. */
export function resolveProgram(inv: ShellInvocation, whole: string): string {
  const sub = lookedUp(inv.programWord.raw);
  if (sub) return sub;
  if (inv.program.startsWith("$")) {
    const name = inv.program.replace(/^\$\{?|\}$/g, "");
    if (/^\w+$/.test(name)) {
      const set = new RegExp(`(?:^|[\\s;&|(])${name}=("\\$\\([^)]*\\)"|\\$\\([^)]*\\)|\`[^\`]*\`|["']?[^\\s;"'&|)]+["']?)`).exec(whole);
      if (set) return lookedUp(set[1]!) ?? basename(set[1]!.replace(/^["']|["']$/g, ""));
    }
  }
  for (const m of whole.matchAll(/\balias\s+([\w.-]+)=["']?([^\s"';&|]+)/g)) {
    if (m[1] === inv.program) return basename(m[2]!);
  }
  return inv.program;
}

/** The AppleScript/JXA an osascript invocation runs, as far as the command shows it. Reads only regular files. */
function osascriptSource(args: readonly string[], whole: string): string {
  const parts: string[] = [];
  let fileArg: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-e" && i + 1 < args.length) {
      parts.push(args[++i]!);
      continue;
    }
    if (a === "-l" || a === "-s") {
      i++;
      continue;
    }
    if (a.startsWith("-") && a !== "-") continue;
    fileArg = a;
    break;
  }
  if (parts.length) return parts.join("\n");
  if (fileArg && fileArg !== "-") {
    try {
      if (existsSync(fileArg)) {
        const st = statSync(fileArg);
        if (st.isFile() && st.size < 256_000) return readFileSync(fileArg, "utf8");
      }
    } catch {
      // unreadable: fall through to the command text
    }
  }
  // stdin, a file written earlier in the same command, or a file it cannot read: the command's own text.
  return whole;
}

/** The command a runner runs (uv run, npx, find -exec, …), re-quoted; null when this is not a runner. */
export function runnerInner(program: string, args: readonly string[]): string | null {
  const after = (from: number, valueFlags: ReadonlySet<string>): string | null => {
    let i = from;
    while (i < args.length && args[i]!.startsWith("-")) {
      if (args[i] === "--") {
        i++;
        break;
      }
      if (valueFlags.has(args[i]!)) i++;
      i++;
    }
    return i < args.length ? args.slice(i).map(quote).join(" ") : null;
  };
  const UV = new Set(["--with", "--python", "-p", "--project", "--directory", "--env-file", "--with-requirements", "--from", "--index", "--extra", "--group", "--package"]);
  const NPX = new Set(["-p", "--package", "--call", "-c"]);
  switch (program) {
    case "uv":
      if (args[0] === "run") return after(1, UV);
      if (args[0] === "tool" && args[1] === "run") return after(2, UV);
      return null;
    case "uvx":
    case "npx":
    case "bunx":
      return after(0, program === "uvx" ? UV : NPX);
    case "pnpm":
    case "yarn":
      return args[0] === "dlx" || args[0] === "exec" ? after(1, NPX) : null;
    case "pipx":
    case "poetry":
    case "pdm":
    case "hatch":
      return args[0] === "run" ? after(1, UV) : null;
    case "watch":
      return after(0, new Set(["-n", "--interval", "-c"]));
    case "eval":
      return args.join(" ");
    case "script": {
      // script [-adeFkpqr] [-t time] [file [command ...]]: the first positional is the typescript file.
      let i = 0;
      while (i < args.length && args[i]!.startsWith("-")) i += args[i] === "-t" || args[i] === "-T" ? 2 : 1;
      return i + 1 < args.length ? args.slice(i + 1).map(quote).join(" ") : null;
    }
    case "parallel": {
      const cmd: string[] = [];
      let i = 0;
      while (i < args.length && args[i]!.startsWith("-")) i += /^(?:-j|--jobs|-S|--sshlogin|--joblog|--delay|--timeout)$/.test(args[i]!) ? 2 : 1;
      for (; i < args.length && !/^:::+$/.test(args[i]!); i++) cmd.push(args[i]!);
      return cmd.length ? cmd.map(quote).join(" ") : null;
    }
    case "find": {
      const out: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i]!)) continue;
        const cmd: string[] = [];
        for (i++; i < args.length && args[i] !== ";" && args[i] !== "+"; i++) cmd.push(args[i]!);
        out.push(cmd.map(quote).join(" "));
      }
      return out.length ? out.join("; ") : null;
    }
    default:
      return null;
  }
}

/** Inline code that spawns a send: a process API and an imsg/imessage-reply send or an osascript send to Messages. */
function codeSends(code: string): boolean {
  return SPAWN_API.test(code) && (TEXT_SEND.test(code) || (MESSAGES_APP.test(code) && SAYS_SEND.test(code)));
}

function check(inv: ShellInvocation, whole: string, depth: number, found: RawSendFinding[]): void {
  const program = resolveProgram(inv, whole);
  const args = inv.args.map((w) => w.value);
  const add = (route: string) => found.push({ route, asWritten: asWritten(inv) });

  if (program === "imsg") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === undefined && inv.commandWords.some((w) => basename(w.value) === "xargs")) {
      add("imsg via xargs (the subcommand arrives on stdin)");
      return;
    }
    const helpOnly = args.some((a) => HELP.has(a)) && !args.some((a) => IMSG_TARGET_FLAG.test(a));
    if (sub && IMSG_OUTGOING.has(sub) && !helpOnly) add(`imsg ${sub}`);
    return;
  }
  if (program === "imessage-reply") {
    let dryRun = false;
    for (let i = 0; i < args.length; i++) {
      if (REPLY_VALUE_FLAGS.has(args[i]!)) i++;
      else if (args[i] === "--dry-run" || args[i] === "--help=json" || HELP.has(args[i]!)) dryRun = true;
    }
    if (!dryRun) add("imessage-reply");
    return;
  }
  if (program === "osascript") {
    const src = osascriptSource(args, whole);
    if (MESSAGES_APP.test(src) && SAYS_SEND.test(src)) add("osascript to Messages");
    return;
  }
  if (program === "shortcuts") {
    if (args[0] !== "run") return;
    let name: string | undefined;
    for (let i = 1; i < args.length; i++) {
      if (SHORTCUT_VALUE_FLAGS.has(args[i]!)) i++;
      else if (!args[i]!.startsWith("-")) {
        name = args[i];
        break;
      }
    }
    if (name !== undefined && SEND_SHORTCUT.some((r) => r.test(name))) add("shortcuts run");
    return;
  }
  const inner = runnerInner(program, args);
  if (inner !== null) {
    if (depth < MAX_DEPTH) {
      for (const f of scan(inner, depth + 1)) found.push({ route: `${program}: ${f.route}`, asWritten: asWritten(inv) });
    }
    return;
  }
  const interpreter = program.replace(/\d+(?:\.\d+)*$/, "");
  if (SHELLS.has(program)) {
    // `bash -c` and heredocs fed to a shell are walked by the shared walker; a shell reading a pipe is not.
    const readsStdin = args.every((a) => a.startsWith("-") && !/^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (readsStdin && (TEXT_SEND.test(whole) || (MESSAGES_APP.test(whole) && SAYS_SEND.test(whole))) && inv.context === "command") {
      add(`${program} reading stdin`);
    }
    return;
  }
  if (INTERPRETERS.has(interpreter)) {
    if (interpreter === "deno" && args[0] === "eval") {
      if (codeSends(args.slice(1).join(" "))) add("inline deno code");
      return;
    }
    const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-");
    const positional = args.findIndex((a) => !a.startsWith("-"));
    let code: string | null = null;
    if (flag !== -1 && args[flag] !== "-" && (positional === -1 || positional > flag)) code = args[flag + 1] ?? "";
    else if (flag !== -1 && args[flag] === "-") code = whole;
    else if (positional === -1) code = whole; // reads its program from stdin: a heredoc or a pipe
    if (code !== null && codeSends(code)) add(`inline ${program} code`);
  }
}

function scan(command: string, depth: number): RawSendFinding[] {
  const found: RawSendFinding[] = [];
  // Quotes and backslashes split a name without changing it to the shell ('im'sg, i\msg are imsg).
  if (!CHEAP.test(command) && !CHEAP.test(command.replace(/['"\\]/g, ""))) return found;
  walkShellInvocations(command, /[\s\S]/, (inv) => check(inv, command, depth, found));
  return found;
}

export function findRawImessageSends(command: string): RawSendFinding[] {
  return scan(command, 0);
}
