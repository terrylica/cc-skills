/**
 * Which directory does each matching command of a shell line run in? Pure text analysis over
 * shell-command-quote-aware-static-lexer.ts; only `isDirectory` touches the disk, and nothing runs.
 *
 * It follows `cd`, `pushd`, `popd`, `(…)`, `$(…)`, `bash -c`, `eval`, `pueue add`, heredocs fed to a
 * shell, and directory flags (`git -C`, `env -C`, `yarn --cwd`, …). When the text cannot settle the
 * directory it says so ("unknown") instead of guessing: a caller that measures a guessed directory
 * judges the wrong repository. `ssh` is "remote": no local directory answers for it.
 *
 * First consumer: the release-notes guard, which used to measure the session's directory whatever
 * the command said (2026-12-27).
 */

import { homedir } from "node:os";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveDirectoryArgument } from "./review-round-artifact.ts";
import { basename, skipAssignmentsAndWrappers } from "./shell-command-invocation-walker.ts";
import {
  lexShellCommands,
  type JoinOperator,
  type ShellScope,
  type Word,
} from "./shell-command-quote-aware-static-lexer.ts";

export type CommandLocation =
  | { readonly kind: "directory"; readonly dir: string; readonly text: string }
  | { readonly kind: "unknown"; readonly why: string }
  | { readonly kind: "remote" };

export interface DirectoryTrackerOptions {
  readonly home?: string;
  readonly isDirectory?: (path: string) => boolean;
}

/** A known directory, or the reason it is not known. */
type Dir = { readonly path: string } | { readonly why: string };

const MAX_DEPTH = 4;
const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const CHANGES_DIRECTORY = /(?:^|[\s;&|({`'"])(?:cd|pushd|popd|chdir)(?=$|[\s;&|)}'"])/;
const DEFINES_FUNCTION = /(?:^|[\s;&|({])(?:function\s+\S+|[\w.:-]+\s*\(\s*\)\s*\{)/;
const BLOCK_OPEN: ReadonlySet<string> = new Set(["if", "while", "until", "for", "select"]);
const BLOCK_CLOSE: ReadonlySet<string> = new Set(["fi", "done"]);
/** Commands that do not fail in practice, so a `&& cd x` after them is as good as unconditional. */
const ALWAYS_SUCCEEDS: ReadonlySet<string> = new Set([":", "true", "echo", "export", "set", "unset"]);

/** Flags that set the directory a program runs its work in. */
const DIRECTORY_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
  ["git", ["-C"]],
  ["env", ["-C", "--chdir"]],
  ["sudo", ["-D", "--chdir"]],
  ["make", ["-C", "--directory"]],
  ["pnpm", ["-C", "--dir"]],
  ["yarn", ["--cwd"]],
  ["bun", ["--cwd"]],
  ["bunx", ["--cwd"]],
  ["uv", ["--directory"]],
  ["just", ["-d", "--working-directory"]],
  ["pueue", ["-w", "--working-directory"]],
  ["systemd-run", ["--working-directory"]],
  ["tmux", ["-c"]],
]);
/** A flag that reads like a directory on a program not listed above: its meaning is not known here. */
const LOOKS_LIKE_DIRECTORY_FLAG = /^--(?:cwd|dir|directory|chdir|workdir|working-dir|working-directory|prefix|root)(?:=|$)/;

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The state of one shell process: the top level, or one subshell. */
interface ShellState {
  readonly scopeId: number | null;
  dir: Dir;
  /** `dir` when the current `;`-separated list began; `cmd &` runs in a subshell, so `&` restores it. */
  listDir: Dir;
  /** False once a command of the current list may have failed. */
  sureSoFar: boolean;
  /** Set when a `cd` ran only if something before it succeeded: outside its `&&` chain it is unsure. */
  conditionalFrom: Dir | null;
  readonly pushed: Dir[];
  readonly blocks: Dir[];
}

function newState(scopeId: number | null, dir: Dir): ShellState {
  return { scopeId, dir, listDir: dir, sureSoFar: true, conditionalFrom: null, pushed: [], blocks: [] };
}

const sameDir = (a: Dir, b: Dir): boolean => "path" in a && "path" in b && a.path === b.path;
const CONDITIONAL: Dir = { why: "whether the `cd` before it runs depends on another command" };

/** Apply the operator before a command. Returns false when the command certainly does not run. */
function step(state: ShellState, before: JoinOperator): boolean {
  const settleConditional = (): void => {
    if (state.conditionalFrom && !sameDir(state.conditionalFrom, state.dir)) state.dir = CONDITIONAL;
    state.conditionalFrom = null;
  };
  switch (before) {
    case "&&":
    case "|":
      return true;
    case "||":
      if (state.sureSoFar) return false;
      settleConditional();
      return true;
    default:
      if (before === "&") {
        state.dir = state.listDir;
        state.conditionalFrom = null;
      } else {
        settleConditional();
      }
      state.listDir = state.dir;
      state.sureSoFar = true;
      return true;
  }
}

/** Where every simple command whose text satisfies `matches` runs, in order, for a line started in `cwd`. */
export function locateCommands(
  command: string,
  cwd: string,
  matches: (commandText: string) => boolean,
  options: DirectoryTrackerOptions = {},
): CommandLocation[] {
  const home = options.home ?? homedir();
  const isDirectory = options.isDirectory ?? isExistingDirectory;
  const found: CommandLocation[] = [];

  function enter(base: Dir, word: Word): Dir {
    // An absolute path is known whatever came before it.
    const anchored = /^(?:\/|~(?:\/|$)|\$HOME(?:\/|$)|\$\{HOME\})/.test(word.value);
    if (!("path" in base) && !anchored) return base;
    const quotedTilde = /^['"\\]/.test(word.raw) && word.value.startsWith("~");
    // resolveDirectoryArgument knows `~`, $HOME and $PWD; a glob, a brace list or `~user` is left to the shell.
    const target =
      quotedTilde || /[*?[{]/.test(word.value.replace(/^\$\{(?:HOME|PWD)\}/, "")) || /^~[^/]/.test(word.value)
        ? null
        : resolveDirectoryArgument(word.value, "path" in base ? base.path : "/", home);
    if (target === null) return { why: `\`${word.raw}\` is not a literal path` };
    return isDirectory(target) ? { path: target } : { why: `${target} does not exist` };
  }

  function changeDirectory(state: ShellState, program: string, args: readonly Word[]): Dir {
    if (program === "popd") {
      return args.length === 0 ? (state.pushed.pop() ?? { why: "`popd` has no matching `pushd`" }) : { why: "`popd` with an argument" };
    }
    const end = args.findIndex((w) => w.value === "--");
    const operands = args.filter((w, i) => i !== end && (w.value === "-" || (end !== -1 && i > end) || !w.value.startsWith("-")));
    if (operands.length === 0 && program === "cd") return { path: home };
    if (operands.length !== 1 || operands[0]!.value === "-" || operands[0]!.value.startsWith("+")) {
      return { why: `\`${[program, ...args.map((w) => w.raw)].join(" ")}\` depends on the shell's history` };
    }
    const next = enter(state.dir, operands[0]!);
    if (program === "pushd") state.pushed.push(state.dir);
    return next;
  }

  /** The directory after the flags of every program in one simple command (`env -C a yarn --cwd b …`). */
  function afterFlags(dir: Dir, words: readonly Word[]): Dir {
    let current = dir;
    let flags: readonly string[] | undefined;
    for (let i = 0; i < words.length; i++) {
      const value = words[i]!.value;
      const table = DIRECTORY_FLAGS.get(basename(value));
      if (table) {
        flags = table;
        continue;
      }
      const name = value.startsWith("--") ? value.split("=", 1)[0]! : value;
      if (flags?.includes(name)) {
        const inline = value.length > name.length;
        const operand = inline ? { value: value.slice(name.length + 1), raw: value.slice(name.length + 1) } : words[++i];
        current = operand ? enter(current, operand) : { why: `\`${name}\` has no value` };
      } else if (LOOKS_LIKE_DIRECTORY_FLAG.test(value)) {
        current = { why: `\`${value}\` may change the directory` };
      }
    }
    return current;
  }

  function report(dir: Dir, text: string): void {
    found.push("path" in dir ? { kind: "directory", dir: dir.path, text } : { kind: "unknown", why: dir.why });
  }

  function analyse(src: string, start: Dir, depth: number): void {
    if (!matches(src)) return;
    if (depth > MAX_DEPTH) {
      report({ why: "the command is nested too deeply" }, src);
      return;
    }
    const lexed = lexShellCommands(src);
    // Shapes whose order of execution is not modelled. They only matter when a `cd` is involved.
    let unmodelled: string | null = null;
    if (CHANGES_DIRECTORY.test(src)) {
      if (lexed.incomplete) unmodelled = "the command has an unclosed quote or bracket";
      else if (lexed.commands.some((words) => words[0]!.value === "case")) unmodelled = "the command uses `case`";
      else if (DEFINES_FUNCTION.test(src)) unmodelled = "the command defines a function";
    }

    const stack: ShellState[] = [newState(null, unmodelled ? { why: unmodelled } : start)];
    const top = (): ShellState => stack[stack.length - 1]!;

    function enterScopes(scopes: readonly ShellScope[]): void {
      let shared = 1;
      while (shared < stack.length && stack[shared]!.scopeId === scopes[shared - 1]?.id) shared++;
      while (stack.length > shared) {
        stack.pop();
        top().sureSoFar = false;
      }
      for (const scope of scopes.slice(shared - 1)) {
        step(top(), scope.before);
        stack.push(newState(scope.id, top().dir));
      }
    }

    for (const [i, words] of lexed.commands.entries()) {
      const { before, scopes } = lexed.placements[i]!;
      enterScopes(scopes);
      const state = top();
      if (!step(state, before)) continue;

      const head = words[0]!.value;
      if (BLOCK_OPEN.has(head)) state.blocks.push(state.dir);
      const leavesBranch = BLOCK_CLOSE.has(head) ? state.blocks.pop() : head === "else" || head === "elif" ? state.blocks.at(-1) : undefined;
      if (leavesBranch && !sameDir(leavesBranch, state.dir)) state.dir = CONDITIONAL;

      const k = skipAssignmentsAndWrappers(words);
      const program = k === -1 ? "" : basename(words[k]!.value);
      const args = k === -1 ? [] : words.slice(k + 1);

      if (!unmodelled && (program === "cd" || program === "pushd" || program === "popd" || program === "chdir")) {
        const inPipeline = before === "|" || lexed.placements[i + 1]?.before === "|";
        const from = state.dir;
        state.dir = inPipeline ? { why: "a `cd` in a pipeline" } : changeDirectory(state, program === "chdir" ? "cd" : program, args);
        if (before === "||") state.dir = CONDITIONAL; // `a || cd x && b`: b also runs, unmoved, when a succeeds
        if (!state.sureSoFar && state.conditionalFrom === null) state.conditionalFrom = from;
        if ("why" in state.dir) state.sureSoFar = false;
        continue;
      }

      const heredocs = lexed.heredocs.filter((h) => h.commandWords === words).map((h) => h.body);
      locate(state.dir, words, program, args, depth, heredocs);

      if ((program === "eval" || program === "source" || program === ".") && !unmodelled) {
        if (args.some((w) => CHANGES_DIRECTORY.test(w.value))) state.dir = { why: `\`${program}\` runs a \`cd\`` };
      }
      if (k !== -1 && !ALWAYS_SUCCEEDS.has(program)) state.sureSoFar = false;
    }
  }

  /** Report one simple command, looking inside the scripts it carries. */
  function locate(dir: Dir, words: readonly Word[], program: string, args: readonly Word[], depth: number, heredocs: readonly string[]): void {
    const text = words.map((w) => w.value).join(" ");
    if (program === "ssh") {
      if (matches(text) || heredocs.some(matches)) found.push({ kind: "remote" });
      return;
    }
    const wrappers = words.slice(0, words.length - args.length);
    if (SHELLS.has(program)) for (const body of heredocs) analyse(body, afterFlags(dir, wrappers), depth + 1);
    if (!matches(text)) return;

    let script: string | undefined;
    let ownWords = wrappers;
    if (SHELLS.has(program)) {
      const c = args.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
      if (c !== -1) script = args[c + 1]?.value;
    } else if (program === "eval") {
      script = args.map((w) => w.value).join(" ");
    } else if (program === "pueue" && args[0]?.value === "add") {
      let a = 1;
      while (a < args.length && args[a]!.value.startsWith("-") && args[a]!.value !== "--") {
        a += /^(?:-[wdgalo]|--(?:working-directory|delay|group|after|label|priority))$/.test(args[a]!.value) ? 2 : 1;
      }
      ownWords = [...wrappers, ...args.slice(0, a)];
      script = args.slice(args[a]?.value === "--" ? a + 1 : a).map((w) => w.value).join(" ");
    }
    if (script !== undefined && matches(script)) {
      analyse(script, afterFlags(dir, ownWords), depth + 1);
    } else if (words.some((w) => /\s/.test(w.value) && CHANGES_DIRECTORY.test(w.value))) {
      // A script handed to another runner, such as `tmux new -d 'cd x && …'`.
      report({ why: "a quoted script changes the directory" }, text);
    } else {
      report(afterFlags(dir, words), text);
    }
  }

  analyse(command, { path: resolve(cwd) }, 0);
  return found;
}
