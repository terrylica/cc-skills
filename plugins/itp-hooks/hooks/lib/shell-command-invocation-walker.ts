/**
 * Shell-command invocation walker — pure, dependency-free, never executes or expands anything.
 *
 * Statically lexes a shell command into simple commands and calls a visitor with every program
 * invocation, looking through the wrappers an agent actually writes: assignments, `sudo`, `env`,
 * `nice`, `timeout`, `nohup`, `command`, `exec`, `time`, `caffeinate`, `xargs`, command substitution
 * (`kill $(pgrep -f x)`), `bash|sh|zsh -c '…'`, `ssh host '…'`, `pueue add -- …`, and heredoc bodies
 * fed to a shell (`bash <<'EOF'`).
 *
 * Text that merely MENTIONS a command is never visited: quoted arguments (`git commit -m "…"`),
 * comments, and heredoc bodies fed to anything other than a shell (`cat`, `python3 -`, `git commit
 * -F -`). Redirections and their targets are dropped, so they never look like arguments.
 *
 * Extracted 2026-09-27 from pkill-option-after-pattern-detector.ts so the broad-process-signal
 * detector shares one lexer instead of growing a second one with different blind spots.
 */

/** Where an invocation was found, for deny messages. */
export type InvocationContext =
  | "command"
  | "shell -c script"
  | "ssh remote command"
  | "pueue task"
  | "heredoc fed to a shell";

import {
  lexShellCommands,
  type Word,
} from "./shell-command-quote-aware-static-lexer.ts";

export type { Word } from "./shell-command-quote-aware-static-lexer.ts";

const MAX_RECURSION_DEPTH = 4;

export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

export function basename(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

const isAssignment = (w: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);

/**
 * Shell reserved words that can start a simple command in the lexer's output and are never the program: the lexer splits
 * at `;` and newlines, so `for x in a; do cmd; done` yields the command `do cmd`, `if c; then cmd; fi` yields `if c` and
 * `then cmd`, and `{ cmd; }` yields `{ cmd`. `!` negates a pipeline. (Review of PR 61: these hid `imsg send` in a loop
 * body from every guard built on this walker.)
 */
export const LEADING_RESERVED_WORDS: ReadonlySet<string> = new Set(["do", "then", "else", "elif", "if", "while", "until", "{", "!"]);

/** Index of the real program word after reserved words, assignments and wrapper commands, or -1. */
export function skipAssignmentsAndWrappers(words: Word[]): number {
  let k = 0;
  const len = words.length;
  const isOpt = (idx: number): boolean => idx < len && words[idx].value.startsWith("-");
  while (k < len && (LEADING_RESERVED_WORDS.has(words[k].value) || isAssignment(words[k].value))) k++;
  for (;;) {
    if (k >= len) return -1;
    const prog = basename(words[k].value);
    if (prog === "sudo") {
      k++;
      while (isOpt(k)) {
        const o = words[k].value;
        k++;
        if (/^-[ugpCDhrtTU]$/.test(o)) k++;
      }
      continue;
    }
    if (prog === "env") {
      k++;
      while (k < len && (isOpt(k) || isAssignment(words[k].value))) {
        const o = words[k].value;
        k++;
        if (o === "-u" || o === "-C" || o === "-P") k++;
      }
      continue;
    }
    if (prog === "nice") {
      k++;
      while (isOpt(k)) {
        const o = words[k].value;
        k++;
        if (o === "-n") k++;
      }
      continue;
    }
    if (prog === "timeout" || prog === "gtimeout") {
      k++;
      while (isOpt(k)) {
        const o = words[k].value;
        k++;
        if (o === "-s" || o === "-k" || o === "--signal" || o === "--kill-after") k++;
      }
      k++; // the duration
      continue;
    }
    if (prog === "xargs") {
      k++;
      while (isOpt(k)) {
        const o = words[k].value;
        k++;
        if (/^-[IJLnPRsES]$/.test(o)) k++;
      }
      continue;
    }
    if (prog === "caffeinate") {
      k++;
      while (isOpt(k)) {
        const o = words[k].value;
        k++;
        if (o === "-t" || o === "-w") k++;
      }
      continue;
    }
    if (["command", "exec", "nohup", "time", "builtin", "noglob"].includes(prog)) {
      k++;
      while (isOpt(k)) k++;
      continue;
    }
    return k;
  }
}

const SSH_OPTIONS_WITH_VALUE = new Set("BbcDEeFIiJLlmOoPpQRSWw".split(""));

/** Index of the first word of the remote command of an `ssh` call; the word before it is the destination. */
export function sshRemoteCommandStart(args: readonly string[]): number {
  let a = 0;
  while (a < args.length && args[a].startsWith("-")) {
    const t = args[a];
    a++;
    if (t === "--") break;
    const letters = t.slice(1);
    for (let li = 0; li < letters.length; li++) {
      if (SSH_OPTIONS_WITH_VALUE.has(letters[li])) {
        if (li === letters.length - 1) a++;
        break;
      }
    }
  }
  return a + 1;
}

/** One program invocation, after assignments and wrappers are skipped. */
export interface ShellInvocation {
  /** Basename of the program word (`/usr/bin/pkill` → `pkill`). */
  readonly program: string;
  readonly programWord: Word;
  readonly args: Word[];
  readonly context: InvocationContext;
  /** Every word of the simple command, assignments and wrappers (`sudo`, `timeout`, …) included. */
  readonly commandWords: Word[];
  /** True when the command's list or pipeline is closed by a single `&`. */
  readonly backgrounded: boolean;
}

/**
 * Called when a (sub)script that passes the prefilter could not be walked completely: the lexer
 * reported an unclosed quote, substitution or heredoc, or nesting exceeded the recursion limit.
 * Invocations already visited still stand; this says some text may hold more that were not seen.
 */
export type OnIncomplete = (src: string, context: InvocationContext) => void;

function walk(
  src: string,
  context: InvocationContext,
  depth: number,
  prefilter: RegExp,
  visit: (invocation: ShellInvocation) => void,
  onIncomplete: OnIncomplete | undefined,
): void {
  if (!src) return;
  // Cheap pre-filter: nothing to do unless a program the caller cares about appears at all.
  if (!prefilter.test(src)) return;
  if (depth > MAX_RECURSION_DEPTH) {
    onIncomplete?.(src, context);
    return;
  }

  const { commands, heredocs, incomplete, backgrounded } = lexShellCommands(src);
  if (incomplete) onIncomplete?.(src, context);

  for (const [commandIndex, words] of commands.entries()) {
    const k = skipAssignmentsAndWrappers(words);
    if (k === -1) continue;
    const prog = basename(words[k].value);
    const args = words.slice(k + 1);

    visit({
      program: prog,
      programWord: words[k],
      args,
      context,
      commandWords: words,
      backgrounded: backgrounded.has(commandIndex),
    });

    if (SHELL_INTERPRETERS.has(prog)) {
      for (let a = 0; a < args.length; a++) {
        const t = args[a].value;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
          if (a + 1 < args.length) walk(args[a + 1].value, "shell -c script", depth + 1, prefilter, visit, onIncomplete);
          break;
        }
        if (!t.startsWith("-") && !t.startsWith("+")) break; // a script file, not -c
      }
      continue;
    }

    if (prog === "ssh") {
      const a = sshRemoteCommandStart(args.map((w) => w.value));
      const remote = args
        .slice(a)
        .map((w) => w.value)
        .join(" ");
      walk(remote, "ssh remote command", depth + 1, prefilter, visit, onIncomplete);
      continue;
    }

    if (prog === "pueue" && args[0]?.value === "add") {
      let a = 1;
      while (a < args.length && args[a].value.startsWith("-") && args[a].value !== "--") {
        const t = args[a].value;
        a++;
        if (/^-[wdgalo]$/.test(t) || /^--(working-directory|delay|group|after|label|priority)$/.test(t)) a++;
      }
      if (args[a]?.value === "--") a++;
      const task = args
        .slice(a)
        .map((w) => w.value)
        .join(" ");
      walk(task, "pueue task", depth + 1, prefilter, visit, onIncomplete);
    }
  }

  for (const h of heredocs) {
    const k = skipAssignmentsAndWrappers(h.commandWords);
    if (k === -1) continue;
    if (SHELL_INTERPRETERS.has(basename(h.commandWords[k].value))) {
      walk(h.body, "heredoc fed to a shell", depth + 1, prefilter, visit, onIncomplete);
    }
  }
}

/**
 * Call `visit` for every program invocation in `command`, including those nested in `$(…)`,
 * backticks, `sh -c`, ssh remote commands, `pueue add` tasks and heredocs fed to a shell.
 * `prefilter` is tested against each (sub)script before lexing it; pass a regex matching the
 * program names you care about. Never throws on malformed input.
 *
 * `onIncomplete`, when given, is told about every prefilter-matching (sub)script the walk could
 * not cover with certainty, so a caller that must FAIL CLOSED can fall back to a coarser check.
 */
export function walkShellInvocations(
  command: string,
  prefilter: RegExp,
  visit: (invocation: ShellInvocation) => void,
  onIncomplete?: OnIncomplete,
): void {
  walk(command, "command", 0, prefilter, visit, onIncomplete);
}
