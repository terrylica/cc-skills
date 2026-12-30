/**
 * Says whether a Bash call is made only of plain commands that this file knows in every part: reading, printing,
 * writing a text into a file, sending a message. It only reads text, starts no program and needs no network or package.
 *
 * What it is for: guards used to search the whole text of a call, so a message, a search pattern or a stored document
 * that named a command was refused like the command itself (owner decision 2026-12-30). When a call is `complete`, its
 * texts run nowhere, and a guard looks at `commands` only. In every other case the guard keeps its old
 * rule on the whole call. It frees plain text from a refusal; it does not defend against somebody hiding a command.
 *
 * An entry stands in the tables only because a refusal of the measured week needs it. A program, an option, a
 * variable or a form that is not listed makes the call unreadable, with the reason: docs/what-really-runs.md.
 */

import { type HeredocBody, type LexResult, lexShellCommands, type Word } from "./shell-command-quote-aware-static-lexer.ts";

export interface PlainCommand {
  readonly program: string;
  readonly args: readonly string[];
}

export interface Reading {
  /** Every part of the call is known. Only then does `commands` tell the whole story. */
  readonly complete: boolean;
  /** Why it is not. */
  readonly unread: readonly string[];
  readonly commands: readonly PlainCommand[];
}

interface Form {
  /** Single letters without a value; they may stand together: `-la`. */
  readonly flags?: string;
  /** Single letters with a value, attached or as the next word: `-c40`, `-c 40`. */
  readonly valued?: string;
  /** Long options; all of them take a value: `--body x`, `--body=x`. */
  readonly longValued?: readonly string[];
  /** `-20` */
  readonly count?: true;
  /** It only prints its words, so a word that is not known does no harm. */
  readonly prints?: true;
  /** What the words that are no options have to look like. */
  readonly words?: RegExp;
}

/** Reading, printing and waiting. `words` is tested on the words without options, joined by a blank. */
export const PLAIN_PROGRAMS: ReadonlyMap<string, Form> = new Map<string, Form>([
  ["echo", { prints: true }],
  ["cat", {}],
  ["cd", {}],
  ["cut", { valued: "c" }],
  ["date", { words: /^(?:\+.*)?$/ }],
  ["grep", { flags: "Eilnrv" }],
  ["head", { valued: "c", count: true }],
  ["ls", { flags: "al" }],
  ["sed", { flags: "n", words: /^\d+(?:,\d+)?p(?: |$)/ }],
  ["sleep", {}],
  ["tail", { count: true }],
  // Python whose code stands in a heredoc; `isPlainPython` looks at it.
  ["python3", { words: /^-?$/ }],
]);

const MESSAGE = ["body", "body-file", "title", "repo"];
/** Programs whose first words decide. All of these take texts as data. */
export const PLAIN_SUBCOMMANDS: ReadonlyMap<string, Form> = new Map<string, Form>([
  ["git status", { flags: "sb" }],
  // The next five: a message whose text stands in the call or in a file (asked for on 2026-12-30).
  ["git commit", { valued: "mF" }],
  ["gh issue comment", { longValued: MESSAGE }],
  ["gh issue create", { longValued: MESSAGE }],
  ["gh pr comment", { longValued: MESSAGE }],
  ["gh pr create", { longValued: MESSAGE }],
  ["orca orchestration ask", { longValued: ["question", "from"] }],
  ["orca orchestration reply", { longValued: ["id", "body", "body-file"] }],
  ["orca orchestration send", { longValued: ["to", "on", "from", "type", "subject", "body", "body-file", "task-id", "dispatch-id", "outcome", "files-modified"] }],
  ["orca orchestration worker-start", { longValued: ["agent", "display-name", "for", "item", "model", "repo", "spec", "spec-file", "task-title", "worktree"] }],
  ["orca orchestration worker-release", { longValued: ["dispatch"] }],
  ["orca bot list", {}],
  ["orca bot item", { longValued: ["note", "status", "text"] }],
]);

/** The command of Orca as its own guide writes it. Orca sets this variable to the path of that command. */
const ORCA = /^"?\$\{ORCA_CLI_COMMAND:-orca\}"?$/;
const ORCA_ASSIGNED = /^([A-Z])="?\$\{ORCA_CLI_COMMAND:-orca\}"?$/;

/** Python as it is used to edit a text: these two modules and nothing with which it could start a program or load code. */
const PYTHON_IMPORT = /^[ \t]*import (?:json|os|json, ?os|os, ?json)[ \t]*$/gm;
const PYTHON_MAY_RUN = /\bimport\b|\bexec\b|\beval\b|\bcompile\b|__|getattr|globals|locals|\bvars\b|breakpoint|\.git\b|\bos\b(?!\.(?:path|environ|listdir|getcwd)\b)/;

const MAX_CHARACTERS = 2_000_000;
const MAX_COMMANDS = 5000;

/** Never throws: an error in here makes the call unreadable. */
export function whatReallyRuns(command: string): Reading {
  const unread = new Set<string>();
  const commands: PlainCommand[] = [];
  try {
    if (command.length > MAX_CHARACTERS) unread.add("too long");
    else {
      const lexed = lexShellCommands(command);
      const shell = shellText(command, lexed.heredocs);
      if (lexed.incomplete || isBroken(shell)) unread.add("broken syntax");
      if (/=\(|\(\s*\)/.test(shell)) unread.add("a list or a function");
      if (lexed.commands.length > MAX_COMMANDS) unread.add("too many commands");
      else readAll(lexed, shell, commands, unread);
    }
  } catch {
    unread.add("the reader failed");
  }
  return { complete: unread.size === 0, unread: [...unread], commands };
}

function readAll(lexed: LexResult, shell: string, commands: PlainCommand[], unread: Set<string>): void {
  const isOrca = orcaNames(lexed);
  for (const all of lexed.commands) {
    const words = [...all];
    if (words.every((w) => /^\w+=/.test(w.value))) {
      if (!words.every((w) => ORCA_ASSIGNED.test(w.raw))) unread.add("a variable that is not listed");
      continue;
    }
    if (isOrca(words[0])) words[0] = { value: "orca", raw: "orca" };
    const program = words[0].value;
    const why = readCommand(words, lexed.heredocs.filter((h) => h.commandWords === all), lexed.quoted);
    if (why) unread.add(`${why}: ${/^[\w./[-]{1,40}$/.test(program) ? program : "(no plain name)"}`);
    commands.push({ program, args: words.slice(1).map((w) => w.value) });
  }
  if (lexed.heredocs.some((h) => !h.quoted && /[$`]/.test(h.body))) unread.add("a heredoc in which the shell fills something in");
  const targets = [...lexed.outputs.values()].flat();
  if (targets.some((w) => isOpen(w) || !isPlainTarget(w.value))) unread.add("it writes a file whose name is not known, or that may be a setting");
  const python = commands.some((c) => c.program === "python3");
  // A commit or a new pull request can start hooks, and a hook could run what the call has just written.
  const messages = commands.filter((c) => /^(?:git|gh)$/.test(c.program) && !c.args.includes("status"));
  const own = messages.flatMap((c) => c.args);
  if (messages.length > 0 && (python || targets.some((w) => !own.includes(w.value) && w.value !== "/dev/null"))) unread.add("it writes more than the message, and a hook of git could run that");
  if (python && (targets.some((w) => w.value.endsWith(".py")) || /(?<!<)<(?![<(])/.test(shell))) unread.add("Python may get its code from a file");
}

/** Not a file that begins with a dot, and in a folder that does, only a document: `~/.orca/bots/x/memory/y.md`. */
const isPlainTarget = (path: string): boolean => !/(?:^|\/)\.[^/]*$/.test(path) && (!/(?:^|\/)\.\w/.test(path) || /\.(?:md|txt)$/.test(path));

/** Is this word the command of Orca, written out or held by a variable? Any other use of a variable is unreadable. */
function orcaNames({ commands }: LexResult): (word: Word) => boolean {
  const names = commands.flat().flatMap((w) => w.raw.match(ORCA_ASSIGNED)?.[1] ?? []);
  return ({ raw }) => ORCA.test(raw) || names.some((name) => raw === `$${name}` || raw === `"$${name}"`);
}

/** Looks one command up in the tables. Returns what is not listed about it. */
function readCommand(words: readonly Word[], heredocs: readonly HeredocBody[], quoted: ReadonlySet<Word>): string | undefined {
  const program = words[0].value;
  let form = PLAIN_PROGRAMS.get(program);
  let from = 1;
  if (/^(?:git|gh|orca)$/.test(program)) {
    if (program === "git" && words[1]?.value === "-C" && !isOpen(words[2])) from = 3;
    const first = from;
    from += program === "git" ? 1 : 2;
    const name = words.slice(first, from).map((w) => w.value);
    form = PLAIN_SUBCOMMANDS.get([program, ...name].join(" "));
  }
  if (!form) return "a program that is not listed";
  const read = readOptions(words.slice(from), form, quoted);
  if (typeof read === "string") return read;
  if (form.words && !form.words.test(read.join(" "))) return "a form that is not listed";
  if (program !== "python3") return undefined;
  return heredocs.length === 1 && isPlainPython(heredocs[0].body) ? undefined : "code that may start a program or load code";
}

/** The words of a command that are no options, or what is not listed about it. */
function readOptions(args: readonly Word[], form: Form, quoted: ReadonlySet<Word>): string[] | string {
  const words: string[] = [];
  if (form.prints) return words;
  const NOT_LISTED = "an option that is not listed";
  const NOT_KNOWN = "a word that is not known";
  for (let i = 0; i < args.length; i++) {
    const { value } = args[i];
    if (isOpen(args[i])) return NOT_KNOWN;
    // The value of an option stays one word in quotes, whatever it holds: `--body "$(cat text.md)"`.
    const next = (): string | undefined => {
      const word = args[++i];
      return word && (!isOpen(word) || quoted.has(word)) ? word.value : undefined;
    };
    if (/^--./.test(value)) {
      if (!form.longValued?.includes(value.slice(2).split("=", 1)[0])) return NOT_LISTED;
      if (!value.includes("=") && next() === undefined) return NOT_KNOWN;
    } else if (/^-./.test(value) && !(form.count && /^-\d+$/.test(value))) {
      for (let at = 1; at < value.length; at++) {
        if (form.flags?.includes(value[at])) continue;
        if (!form.valued?.includes(value[at])) return NOT_LISTED;
        if (at === value.length - 1 && next() === undefined) return NOT_KNOWN;
        break;
      }
    } else if (!/^-./.test(value)) words.push(value);
  }
  return words;
}

/** The shell would fill something in: a variable, a substitution, or names of files, which could look like options. */
function isOpen(word: Word | undefined): boolean {
  if (word && /^(?:'[^']*'|"[^"$`\\]*"|[\w./:,@%+=-])+$/.test(word.raw)) return false; // '…' and "…" without anything to fill in
  return !word || ((/[$`]/.test(word.raw) || /^[*?[{]|\{.*[,.].*\}/.test(word.raw)));
}

const isPlainPython = (code: string): boolean => !PYTHON_MAY_RUN.test(code.replace(PYTHON_IMPORT, ""));

/** The shell text without heredocs, quoted texts and comments. A quote that holds a substitution stays. */
function shellText(src: string, heredocs: readonly HeredocBody[]): string {
  const outside = heredocs.reduce((s, h) => (h.body ? s.replace(`\n${h.body}`, () => "") : s), src);
  if (outside.includes("$'")) return outside;
  return outside.replace(/\\[\s\S]|'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(^|[\s;&|(])#[^\n]*/g, (all, before?: string) => {
    if (before !== undefined) return before;
    if (all.startsWith('"') && /\$\(|`/.test(all)) return all;
    return all === "\\\n" ? " " : "''";
  });
}

/** An operator or a redirection with nothing behind it, or a bracket without its partner. */
function isBroken(shell: string): boolean {
  return /(?:&&|\||[<>]&?)\s*(?:$|[;)])|(?:^|[;(])\s*(?:&&|\||;(?!;))|(?:&&|(?<!\|)\|\|?(?!\|))\s*(?:&|\|)|\|&/.test(shell.trim()) || shell.split("(").length !== shell.split(")").length;
}
