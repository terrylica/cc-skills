#!/usr/bin/env bun
/**
 * Tells gmail-draft-guard.sh whether a command that names scripts/gmail-draft.ts can be a run of it.
 *
 * Reads the command from stdin and prints "text" when every mention of the script is only text: no option
 * of the builder follows it in the same command. Prints "run" for a run and for every doubt.
 */

const SCRIPT_RE = /scripts\/gmail-draft\.ts/g;
const OPTION_RE = /--(?:account|body|from)(?:\s|=)/;
/** The name goes into a variable, a loop, the positional parameters or a copy: the run may stand elsewhere. */
const PASSED_ON_RE = /\w\s*\+?=|\b(?:for|set|cp|ln|mv|install|rsync)\s/;
/** The name's own command is a substitution, or its output is a program: another command runs what it finds. */
const inSubstitution = (line: string) => /\$\([^)]*$/.test(line) || line.split("`").length % 2 === 0;
const HANDED_ON_RE = /\b(?:xargs|parallel|eval)\b|\|\s*(?:bun|node|deno|tsx|ssh)\b/;
/** An argument that is a whole variable or substitution can hold the options. */
const VARIABLE_ARGUMENT_RE = /\s["']?(?:\$[\w{@*(]|`)/;

/** From `start` to the end of the command: quotes, continued lines and brackets belong to it. */
function restOfCommand(cmd: string, start: number): string {
  let quote = "";
  let depth = 0;
  for (let i = start; i < cmd.length; i++) {
    const c = cmd.charAt(i);
    if (c === "\\" && quote !== "'") i++;
    else if (quote) quote = c === quote ? "" : quote;
    else if ("'\"`".includes(c)) quote = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (depth-- === 0) return cmd.slice(start, i);
    } else if (depth === 0 && ";|&\n".includes(c)) {
      const redirection = "&|".includes(c) && ("<>".includes(cmd.charAt(i - 1)) || cmd.charAt(i + 1) === ">");
      if (!redirection) return cmd.slice(start, i);
    }
  }
  return cmd.slice(start);
}

export function canRunDraftScript(cmd: string): boolean {
  if (HANDED_ON_RE.test(cmd)) return true;
  for (const mention of cmd.matchAll(SCRIPT_RE)) {
    const before = cmd.slice(0, mention.index);
    const line = before.slice(before.lastIndexOf("\n") + 1);
    if (PASSED_ON_RE.test(line) || inSubstitution(line)) return true;
    if (/=\([^)]*$/.test(before)) return true; // a list that is still open, also over lines: c=( bun … )
    let after = mention.index + mention[0].length;
    if (/['"]/.test(cmd.charAt(after))) {
      after++;
      if (/[,\]]/.test(cmd.charAt(after))) return true; // an argument list in a program
    }
    if (!/^(?:\s|\\\n)/.test(cmd.slice(after, after + 2))) continue;
    const rest = restOfCommand(cmd, after);
    if (OPTION_RE.test(rest) || VARIABLE_ARGUMENT_RE.test(rest)) return true;
  }
  return false;
}

if (import.meta.main) console.log(canRunDraftScript(await Bun.stdin.text()) ? "run" : "text");
