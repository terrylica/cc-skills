/**
 * Finds commands that post a Lark (Larksuite IM) message AS THE OWNER around the one sender, tlg's lark-say, which adds the
 * provenance footer with its lk: reference, writes the request ledger and reads the message back (owner, 2026-12-13).
 *
 * A raw send is any of:
 *   - `lark-cli im +messages-send` or `+messages-reply` whose identity is the user: `--as user`, or no `--as` at all (the
 *     CLI's default identity can be `auto`, which picks the user when it is signed in);
 *   - `lark-cli api POST /open-apis/im/v1/messages` (or `…/messages/<id>/reply`) as the user, the same rule;
 *   - the owner's older local scripts: `lark-send.mjs <target>` and `lark-msg.mjs send|reply|quote|thread`, and
 *     `mcp-call.mjs call im.v1.message.create|im.v1.message.reply` (the patched Lark MCP server, run by hand);
 *   - inline or piped interpreter code that spawns one of those;
 *   - any of these behind a runner or an indirection (shared with the iMessage detector: `uv run`, `npx`, `bunx`,
 *     `find -exec`, `watch`, `eval`, `echo … | bash`, `$(which lark-cli)`, `$VAR`, an alias).
 * Passes: `--as bot` (the app's own messages, which need no owner footer), `--dry-run` (lark-cli prints the request and
 * sends nothing), `--dry` for the local scripts, `--help`, every read (`+chat-messages-list`, `api GET`), forwards and
 * recalls (no new text), and lark-say itself (its lark-cli runs as its own child, which no Bash hook sees).
 *
 * A text-matching guard cannot see a script file that sends and is run later, or the Lark MCP server's tools called
 * directly by an agent (those are MCP tool calls, not Bash commands). Pure and bounded: no I/O.
 */

import { asWritten, INTERPRETERS, type RawSendFinding, resolveProgram, runnerInner, SHELLS, SPAWN_API } from "./imessage-raw-send-detector.ts";
import { basename, type ShellInvocation, walkShellInvocations } from "./shell-command-invocation-walker.ts";

export type { RawSendFinding };

/** Nothing can send unless one of these is somewhere in the command. */
const CHEAP = /lark|im\.v1\.message/i;
const SEND_SHORTCUTS = new Set(["+messages-send", "+messages-reply"]);
const MESSAGES_PATH = /^\/?open-apis\/im\/v1\/messages(?:\/[^/?\s]+\/reply)?\/?(?:\?.*)?$/;
const LOCAL_SCRIPTS = new Set(["lark-send.mjs", "lark-msg.mjs", "mcp-call.mjs"]);
const LARK_MSG_SENDS = new Set(["send", "reply", "quote", "thread"]);
const MCP_SEND_TOOL = /^im\.v1\.message\.(?:create|reply)$/;
/** A send written in code or shell text (lark-cli's shortcut, its raw API call, a local script, an MCP tool name). */
const TEXT_SEND =
  /lark-cli\b[^\n]*?\+messages-(?:send|reply)\b|lark-cli\b[^\n]*?\bapi\b[^\n]*?\bPOST\b[^\n]*?\/im\/v1\/messages|lark-send\.mjs|lark-msg\.mjs[^\n]*?\b(?:send|reply|quote|thread)\b|\bim\.v1\.message\.(?:create|reply)\b/;
const AS_BOT_TEXT = /--as(?:\s+|=|["'`]\s*,\s*["'`])bot\b/;
const MAX_DEPTH = 3;

/** The `--as` value (`--as user`, `--as=user`), or undefined when the command names none. */
function identity(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--as") return args[i + 1];
    if (a.startsWith("--as=")) return a.slice(5);
  }
  return undefined;
}

function asUser(args: readonly string[]): string | null {
  const who = identity(args);
  if (who === "bot") return null;
  return who === undefined ? "with no --as (the default identity may be the user)" : `--as ${who}`;
}

/** A send by lark-cli, as written: its route, or null when it is a read, a dry run, help or a bot's send. */
function larkCliSend(args: readonly string[]): string | null {
  if (args.includes("--dry-run") || args.includes("--help") || args.includes("-h")) return null;
  const shortcut = args.find((a) => SEND_SHORTCUTS.has(a));
  if (shortcut !== undefined && args.includes("im")) {
    const who = asUser(args);
    return who ? `lark-cli im ${shortcut} ${who}` : null;
  }
  const api = args.indexOf("api");
  if (api !== -1 && args[api + 1]?.toUpperCase() === "POST" && MESSAGES_PATH.test(args[api + 2] ?? "")) {
    const who = asUser(args);
    return who ? `lark-cli api POST ${args[api + 2]} ${who}` : null;
  }
  return null;
}

/** A send by one of the owner's local scripts: `script` is its file name, `rest` the arguments after it. */
function localScriptSend(script: string, rest: readonly string[]): string | null {
  const positional = rest.filter((a) => !a.startsWith("-"));
  if (script === "lark-send.mjs") return rest.includes("--dry") ? null : "lark-send.mjs";
  if (script === "lark-msg.mjs") {
    const verb = positional[0];
    return verb !== undefined && LARK_MSG_SENDS.has(verb) && !rest.includes("--dry") ? `lark-msg.mjs ${verb}` : null;
  }
  if (script === "mcp-call.mjs") {
    return positional[0] === "call" && MCP_SEND_TOOL.test(positional[1] ?? "") ? `mcp-call.mjs call ${positional[1]}` : null;
  }
  return null;
}

function codeSends(code: string): boolean {
  return SPAWN_API.test(code) && TEXT_SEND.test(code) && !AS_BOT_TEXT.test(code);
}

function check(inv: ShellInvocation, whole: string, depth: number, found: RawSendFinding[]): void {
  const program = resolveProgram(inv, whole);
  const args = inv.args.map((w) => w.value);
  const add = (route: string) => found.push({ route, asWritten: asWritten(inv) });

  if (program === "lark-cli") {
    const route = larkCliSend(args);
    if (route) add(route);
    return;
  }
  if (LOCAL_SCRIPTS.has(program)) {
    const route = localScriptSend(program, args);
    if (route) add(route);
    return;
  }
  const inner = runnerInner(program, args);
  if (inner !== null) {
    if (depth < MAX_DEPTH) {
      for (const f of scan(inner, depth + 1)) found.push({ route: `${program}: ${f.route}`, asWritten: asWritten(inv) });
    }
    return;
  }
  if (SHELLS.has(program)) {
    const readsStdin = args.every((a) => a.startsWith("-") && !/^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (readsStdin && inv.context === "command" && TEXT_SEND.test(whole) && !AS_BOT_TEXT.test(whole)) add(`${program} reading stdin`);
    return;
  }
  const interpreter = program.replace(/\d+(?:\.\d+)*$/, "");
  if (!INTERPRETERS.has(interpreter)) return;
  // A script file: the owner's local senders, by file name.
  const script = args.findIndex((a) => !a.startsWith("-"));
  if (script !== -1 && LOCAL_SCRIPTS.has(basename(args[script]!))) {
    const route = localScriptSend(basename(args[script]!), args.slice(script + 1));
    if (route) add(route);
    return;
  }
  if (interpreter === "deno" && args[0] === "eval") {
    if (codeSends(args.slice(1).join(" "))) add("inline deno code");
    return;
  }
  const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-");
  let code: string | null = null;
  if (flag !== -1 && args[flag] !== "-" && (script === -1 || script > flag)) code = args[flag + 1] ?? "";
  else if (flag !== -1 && args[flag] === "-") code = whole;
  else if (script === -1) code = whole; // reads its program from stdin: a heredoc or a pipe
  if (code !== null && codeSends(code)) add(`inline ${program} code`);
}

function scan(command: string, depth: number): RawSendFinding[] {
  const found: RawSendFinding[] = [];
  if (!CHEAP.test(command) && !CHEAP.test(command.replace(/['"\\]/g, ""))) return found;
  walkShellInvocations(command, /[\s\S]/, (inv) => check(inv, command, depth, found));
  return found;
}

export function findRawLarkSends(command: string): RawSendFinding[] {
  return scan(command, 0);
}
