/**
 * What a Bash call really runs. This file only reads text: it starts no program and imports nothing that can, and it
 * needs no network, build or package.
 *
 * Guards used to search the whole text of a call, so a commit message, a search pattern or a stored document that
 * named a command was refused like the command itself (owner decision 2026-12-30: guards judge what really runs).
 * This is the one shared reader. Its answer:
 *
 *   complete  true only when every part of the call has a form this reader fully knows
 *   unread    otherwise, why not
 *   commands  the programs that run, with their arguments
 *   shell     the shell text that runs, for rules about loops and `&`, without stored text, quotes and comments
 *   code      Python or JavaScript handed to an interpreter
 *   files     the files the call writes, with their text when it stands in the call
 *
 * "Complete" must be earned. A form that is not in the tables below makes the call unreadable, never silently read.
 * A guard keeps its old rule on the whole call while `complete` is false, and judges the lists alone when it is true.
 * So a gap here costs a needless refusal at worst. What is known, what is not, and the limits: docs/what-really-runs.md.
 */

import { basename, LEADING_RESERVED_WORDS, SHELL_INTERPRETERS, skipAssignmentsAndWrappers, sshRemoteCommandStart, type Word } from "./shell-command-invocation-walker.ts";
import { type HeredocBody, type LexResult, lexShellCommands } from "./shell-command-quote-aware-static-lexer.ts";

export interface Argument {
  readonly value: string;
  /** Holds spaces or lines: a message, a pattern, a document, not a command word. */
  readonly text: boolean;
  /** False when a variable or a substitution in it could not be filled in. */
  readonly known: boolean;
}

export interface Run {
  /** `/usr/bin/git` → `git`. */
  readonly program: string;
  /** The program as written, with its path. */
  readonly word: string;
  /** False: this reader does not know what the program does with its arguments. It may run them: see `runsOf`. */
  readonly known: boolean;
  readonly args: readonly Argument[];
  /** What stands in front of the program: assignments, `sudo`, `timeout 5`. */
  readonly wrappers: readonly string[];
  readonly background: boolean;
  /** The script file that a shell or an interpreter runs. It is named, not opened. */
  readonly runsFile?: string;
  /** From the outside in: "`ssh host`", "`bash -c`". Empty for the call itself. */
  readonly where: readonly string[];
}

export interface RunText {
  readonly text: string;
  readonly where: readonly string[];
}

export interface WrittenFile {
  /** Ends with a question mark when the name is not known: "$F?", or "code?" for whatever code writes. */
  readonly path: string;
  /** Undefined when the text does not stand in the call. */
  readonly text: string | undefined;
}

export interface Reading {
  readonly complete: boolean;
  readonly unread: readonly string[];
  readonly commands: readonly Run[];
  readonly shell: readonly RunText[];
  readonly code: readonly (RunText & { readonly language: "python" | "javascript" })[];
  readonly files: readonly WrittenFile[];
}

/** Never throws: an error in here makes the call unreadable. */
export function whatReallyRuns(command: string): Reading {
  const reader = new Reader();
  try {
    reader.call(command);
  } catch {
    reader.unread.add("the reader failed");
  }
  const { unread, commands, shell, code, files } = reader;
  return { complete: unread.size === 0, unread: [...unread], commands, shell, code, files };
}

/** Every run of a program, also as a further command of a program the reader does not know: `op run -- gh …`. */
export function runsOf(reading: Reading, program: RegExp): Run[] {
  return reading.commands.flatMap((run) => {
    if (program.test(run.program)) return [run];
    const at = run.known ? -1 : run.args.findIndex((a) => !a.text && program.test(programOf(a.value)));
    if (at < 0) return [];
    const { value } = run.args[at];
    const before = run.args.slice(0, at).map((a) => a.value);
    return [{ ...run, program: programOf(value), word: value, args: run.args.slice(at + 1), wrappers: [...run.wrappers, run.word, ...before] }];
  });
}

/** For a message: "`gh release create v1` (in `bash -c`, in `ssh host`)". */
export function describeRun(run: Run): string {
  const line = [run.program, ...run.args.map((a) => (a.text ? `'${a.value}'` : a.value))].join(" ").replace(/\s+/g, " ");
  const where = run.where.toReversed().map((w) => `in ${w}`);
  return `\`${line.length > 80 ? `${line.slice(0, 79)}…` : line}\`${where.length > 0 ? ` (${where.join(", ")})` : ""}`;
}

// ── the forms this reader knows ──────────────────────────────────────────────

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/** Programs that only read, change, check or send what they are given: they run none of it. */
const TEXT = set(
  "ls cat grep egrep fgrep rg sed gsed awk gawk head tail chmod chown cp mv ln rm mkdir rmdir touch mktemp shellcheck diff " +
    "cmp comm jq yq wc echo printf file stat cd pushd popd test [ [[ ]] true false : sort cut tr tee nl od xxd date " +
    "uptime sleep wait ps pgrep pkill kill lsof df du basename dirname realpath readlink pwd which type whence export " +
    "local declare typeset readonly unset set shopt trap return exit break continue read shift for case select in esac " +
    "fi done } curl scp tar zip unzip shasum sha256sum md5 md5sum pbcopy pbpaste seq umask find git gh orca plutil",
);
/** Arguments with which one of them does run something, or writes a file this reader does not look for. */
const RUNS_AFTER_ALL: ReadonlyMap<string, RegExp> = new Map([
  ["rg", /^--pre\b/],
  ["sed", /^-[a-zA-Z]*f|^--file/],
  ["awk", /^-[a-zA-Z]*f|system|getline|print[^;}\n]*(?:>|\|(?!\|))|>>|@/],
  ["sort", /^--compress-program|^-[a-zA-Z]*o|^--output/],
  ["curl", /^-[a-zA-Z]*[OK]|^--(?:output-dir|remote-name|config)/],
  ["scp", /^-[a-zA-Z]*[SoF]/],
  ["tar", /^--(?:to-command|use-compress-program|checkpoint-action|rsh-command)|^-?[a-zA-Z]*I/],
  ["zip", /^-[a-zA-Z]*T|^--unzip-command/],
  ["find", /^-(?:fprint|fls)/],
  ["gh", /^(?:alias|extension|ext|codespace|cs)$/],
  ["orca", /^(?:float|computer|browser|--command)$/],
  ["git", /^(?:--exec|--extcmd|--upload-pack|--receive-pack|--ext-diff|--textconv|--open-files-in-pager|--output|ext::)|^-O/],
]);
/** In these areas orca can start programs; the named words only look or tidy up. */
const ORCA_AREA = /^(?:terminal|automations?)$/;
const ORCA_LOOKS = /^(?:list|show|read|rename|close|wait|remove|trigger-options|runs)$/;
/** Subcommands of git that run nothing they are given. An alias is not one of them. */
const GIT_KNOWN = set(
  "status log diff show add commit push pull fetch tag branch checkout switch restore merge worktree rev-parse rev-list " +
    "stash reset clean rm mv remote config ls-files ls-tree ls-remote cat-file blame grep describe init clone apply " +
    "cherry-pick revert merge-base symbolic-ref for-each-ref check-ignore diff-tree shortlog reflog rebase merge-tree notes version help",
);
/** Settings and variables whose value is a command. */
const HOLDS_COMMAND = /helper|sshcommand|editor|pager|fsmonitor|hookspath|textconv|external|cmd|program|command|alias/i;
const COMMAND_VARIABLE = /^(?:BASH_ENV|ENV|ZDOTDIR|PROMPT_COMMAND|SHELL|LESSOPEN|NODE_OPTIONS|PYTHON\w+|PERL5\w+|RUBY\w+|LD_\w+|DYLD_\w+|\w*(?:EDITOR|PAGER|ASKPASS|_COMMAND|_DIFF))$/;
/** The options of each wrapper that do not change which program runs. */
const WRAPPER_OPTIONS: ReadonlyMap<string, RegExp> = new Map([
  ["sudo", /^-[nEHu]+$/],
  ["env", /^-[iu]$/],
  ["nice", /^-n$|^-\d+$|^-n-?\d+$/],
  ["timeout", /^--foreground$|^-[sk]$|^--(?:signal|kill-after)(?:=|$)/],
  ["gtimeout", /^--foreground$|^-[sk]$|^--(?:signal|kill-after)(?:=|$)/],
  ["xargs", /^-[0rtnPL]$|^-[nPL]\d+$/],
  ["caffeinate", /^-[dimsu]+$|^-t$/],
  ["time", /^-[pl]$/],
]);
const INTERPRETER = /^(?:python[\d.]*|node|bun|deno)$/;
/** Code in which none of this stands starts no program and loads none. Names in comments and texts count as well. */
const PYTHON_MAY_RUN =
  /subprocess|system|popen|spawn|\bexec|\beval|compile|__|getattr|globals|locals|\bvars\b|pty|ctypes|runpy|importlib|import_module|multiprocessing|asyncio|\bos\s+import|import\s+os\s+as|webbrowser|pickle|marshal/i;
const PYTHON_IMPORTS = set("json re sys os pathlib io csv math collections itertools functools datetime time hashlib base64 textwrap string glob fnmatch statistics random difflib html urllib tomllib typing dataclasses shutil tempfile unicodedata struct zlib gzip zipfile operator copy enum uuid");
const JS_MAY_RUN = /child_process|spawn|\bexec|\beval|Function|\bfork\b|worker|\bvm\b|cluster|\$\s*`|\bshell\b|Deno|dlopen|binding|constructor|execa|\bzx\b|globalThis|Reflect|Proxy/;
const JS_IMPORTS = set("fs path os url util crypto assert buffer events stream zlib readline fs/promises");
const DOCUMENT = /\.(?:md|mdx|txt|json|jsonl|ya?ml|toml|html?|css|csv|tsv|svg|log|lock)$/i;

const MAX_DEPTH = 5;
const MAX_COMMANDS = 5000;
const MAX_CHARACTERS = 2_000_000;
const MAX_VALUE = 10_000;

const programOf = (value: string): string => basename(value).replace(/(?<=.)@[\w.^~-]+$/, ""); // npx tool@4
const isOption = (p: Part): boolean => p.v.startsWith("-");
const hasText = (p: Part): boolean => /\s/.test(p.v);
/** The last part of the path is not known. Which folder it lies in decides nothing here: files are compared by name. */
const nameOpen = (p: Part): boolean => p.open && /[$`…]/.test(basename(p.v));

/** Shell text without comments and quoted texts. A quote that holds a substitution stays, as does all text around `$'`. */
const withoutTexts = (src: string): string =>
  src.includes("$'")
    ? src
    : src.replace(/\\[\s\S]|'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(^|[\s;&|(])#[^\n]*/g, (all, before?: string) => {
        if (before !== undefined) return before;
        if (all.startsWith("\\") || !/\s/.test(all)) return all;
        return all.startsWith('"') && /\$\(|`/.test(all) ? all : "''";
      });

/** An argument with its variables filled in; `open` when part of it is not known. */
type Part = { v: string; open: boolean };
/** One simple command: its words, what surrounds it, and what it reads. */
type Command = { row: Part[]; wrappers: string[]; background: boolean; where: readonly string[]; depth: number; heredocs: HeredocBody[]; input: Part | undefined; piped: boolean };

class Reader {
  readonly unread = new Set<string>();
  readonly commands: Run[] = [];
  readonly shell: RunText[] = [];
  readonly code: (RunText & { language: "python" | "javascript" })[] = [];
  readonly files: WrittenFile[] = [];
  /** Names of files that may be run: scripts, programs, and the arguments of programs this reader does not know. */
  private readonly runNames = new Set<string>();
  /** Of these, the scripts and programs, and the names given to programs this reader does not know. */
  private readonly scripts = new Set<string>();
  private readonly givenNames: string[] = [];
  private characters = 0;

  call(command: string): void {
    this.script(command, [], 0, false);
    // A file that the call writes and may then run is not followed.
    const written = this.files.map((f) => basename(f.path));
    if (written.some((name) => this.runNames.has(name))) this.unread.add("it writes a file and may run it");
    if (this.givenNames.some((name) => this.scripts.has(name))) this.unread.add("it runs a file that a program which is not known may have written");
    const opaque = this.commands.some((c) => !c.known || c.runsFile !== undefined);
    if (opaque && this.files.some((f) => !DOCUMENT.test(f.path))) {
      this.unread.add("it writes a file, and a program this reader cannot see into may run it");
    }
  }

  /** `given` are heredocs from outside, for the one command of a remote call: `ssh host 'bash -s' <<E`. */
  private script(src: string, where: readonly string[], depth: number, background: boolean, given: HeredocBody[] = []): void {
    this.characters += src.length;
    if (depth > MAX_DEPTH || this.characters > MAX_CHARACTERS) {
      this.unread.add("too long or too deeply nested");
      return;
    }
    let lexed = lexShellCommands(src);
    if (given.length > 0) {
      const [words] = lexed.commands;
      if (lexed.commands.length === 1 && lexed.heredocs.length === 0) lexed = { ...lexed, heredocs: given.map((h) => ({ ...h, commandWords: words })) };
      else this.unread.add("a remote command that reads a text");
    }
    if (lexed.incomplete) this.unread.add("a quote, a substitution or a heredoc is not closed");
    if (this.commands.length + lexed.commands.length > MAX_COMMANDS) {
      this.unread.add("too many commands");
      return;
    }
    const outside = lexed.heredocs.reduce((s, h) => (h.body && given.length === 0 ? s.replace(`\n${h.body}`, () => "") : s), src);
    this.shell.push({ text: withoutTexts(outside), where });
    const changing = changingNames(lexed);
    // Behind `| while …; do`, `| {` or `| (`, every command up to the end can read what comes through the pipe.
    const groups = [...lexed.behindPipe].filter((i) => LEADING_RESERVED_WORDS.has(lexed.commands[i]?.[0]?.value ?? "") || /\|\s*\(/.test(src));
    const firstGroup = Math.min(...groups, Number.POSITIVE_INFINITY);
    const reads = (i: number): boolean => lexed.behindPipe.has(i) || i >= firstGroup;
    const vars = new Map<string, Part>();
    for (const [i, words] of lexed.commands.entries()) {
      this.command(words, i, lexed, vars, where, depth, background, reads(i));
      remember(words, vars, changing);
    }
    for (const [words, targets] of lexed.outputs) if (words.length === 0) for (const w of targets) this.write(expand(w, vars), undefined);
  }

  /** A simple command as the splitter gives it: reserved words, assignments and wrappers come off first. */
  private command(all: Word[], index: number, lexed: LexResult, vars: Map<string, Part>, where: readonly string[], depth: number, background: boolean, piped: boolean): void {
    const first = all.findIndex((w) => !LEADING_RESERVED_WORDS.has(w.value));
    if (first < 0) return;
    const words = all[first].value === "function" ? all.slice(first + 2) : all.slice(first);
    const heredocs = lexed.heredocs.filter((h) => h.commandWords === all);
    for (const h of heredocs) if (!h.quoted && /(?<!\\)(?:\$\((?!\()|`)/.test(h.body)) this.unread.add("a substitution inside a heredoc");
    const outputs = (lexed.outputs.get(all) ?? []).map((w) => expand(w, vars));
    const [input] = lexed.inputs.get(all) ?? [];
    const lookup = words[0]?.value === "command" && /^-[vV]$/.test(words[1]?.value ?? "");
    const k = lookup ? -1 : skipAssignmentsAndWrappers(words);
    const row = k < 0 ? [] : words.slice(k).map((w) => expand(w, vars));
    const wrappers = words.slice(0, k < 0 ? undefined : k).map((w) => w.value);
    if (!lookup) this.checkWrappers(words.slice(0, k < 0 ? undefined : k), vars);
    // The splitter puts "…" in place of a substitution; what stands in it is a command of its own.
    if (row.length > 0 && row[0].v !== "…") {
      this.run({ row, wrappers, background: background || lexed.backgrounded.has(index), where, depth, heredocs, input: input && expand(input, vars), piped }, outputs);
    } else for (const target of outputs) this.write(target, undefined);
  }

  private checkWrappers(words: Word[], vars: Map<string, Part>): void {
    let options: RegExp | undefined;
    for (const word of words) {
      const { v } = expand(word, vars);
      const name = v.match(/^(\w+)\+?=/)?.[1];
      if (name) {
        if (COMMAND_VARIABLE.test(name) && !/=(?:true|:|cat|)$/.test(v)) this.unread.add("a variable that holds a command for another program");
      } else if (v.startsWith("-")) {
        if (!options?.test(v)) this.unread.add("an option of a wrapper that is not known");
      } else if (WRAPPER_OPTIONS.has(basename(v)) || /^(?:exec|nohup|command|builtin|noglob)$/.test(basename(v))) options = WRAPPER_OPTIONS.get(basename(v));
    }
  }

  private run(command: Command, outputs: Part[]): void {
    const { row, wrappers, background, where } = command;
    const [program, ...args] = row;
    const prog = programOf(program.v);
    const isShell = SHELL_INTERPRETERS.has(prog);
    const isInterpreter = INTERPRETER.test(prog);
    const known = TEXT.has(prog) || isShell || isInterpreter || prog === "eval" || prog === "ssh";
    const runsFile = isShell ? this.shellRuns(prog, args, command) : isInterpreter ? this.interpreterRuns(prog, args, command) : /^(?:source|\.)$/.test(prog) ? args[0]?.v : undefined;
    this.commands.push({
      program: prog,
      word: program.v,
      known: (known || runsFile !== undefined) && runsFile !== null && !nameOpen(program),
      args: args.map((p) => ({ value: p.v, text: hasText(p), known: !p.open })),
      wrappers,
      background,
      where,
      ...(runsFile ? { runsFile } : {}),
    });
    if (nameOpen(program) || !/^[\w.+:@~/[\]}-]+$/.test(basename(program.v))) this.unread.add("the program's name is not written out");
    if (runsFile) this.runsScript(basename(runsFile));
    if (/\/(?!usr\/|bin\/|opt\/)/.test(program.v.replace(/^\/(?:usr|bin|sbin|opt)\//, ""))) this.runsScript(prog);
    // A script and an unknown program may run the text they read.
    if ((runsFile !== undefined || !known) && (command.heredocs.length > 0 || command.input || command.piped)) this.unread.add("a text for a program or a script this reader cannot see into");
    if (/^(?:alias|hash|enable|complete|bind)$/.test(prog) || (/^(?:source|\.)$/.test(prog) && args.length === 0)) this.unread.add(`a form of ${prog} that may run something`);

    // xargs adds words that are not in the call: harmless only for a program that runs none of its arguments.
    if (wrappers.includes("xargs") && !TEXT.has(prog)) this.unread.add("xargs gives this program words that are not in the call");
    if (prog === "ssh") this.ssh(args, command);
    else if (prog === "eval") this.eval(args, command);
    else if (TEXT.has(prog)) this.textProgram(prog, args, command);
    else if (!known && runsFile === undefined) this.unknownProgram(program, args);

    const text = printedText(prog, args, command.heredocs);
    for (const target of outputs) this.write(target, text);
    if (prog === "tee") for (const target of args) if (!isOption(target)) this.write(target, text);
  }

  private runsScript(name: string): void {
    this.runNames.add(name);
    this.scripts.add(name);
  }

  /** Its arguments may name a program or a file it runs: the guard sees them. A longer text could be a script. */
  private unknownProgram(program: Part, args: Part[]): void {
    this.runNames.add(basename(program.v));
    for (const p of args) {
      const name = basename(p.v.replace(/^[\w-]+=/, ""));
      this.runNames.add(name);
      this.givenNames.push(name);
    }
    if (args.some(hasText)) this.unread.add("a text for a program that is not known");
    if (args.some(nameOpen)) this.unread.add("an unknown program gets a value that is not known");
  }

  // ── programs that run what they are given ──────────────────────────────────

  private eval(args: Part[], { where, depth, background }: Command): void {
    if (args.some((p) => p.open)) this.unread.add("eval of a value that is not known");
    const text = args.map((p) => p.v);
    this.script(text.join(" "), [...where, "`eval`"], depth + 1, background);
  }

  private ssh(args: Part[], { where, depth, background, heredocs, input }: Command): void {
    const at = sshRemoteCommandStart(args.map((p) => p.v));
    const here = [...where, `\`ssh ${args[at - 1]?.v ?? ""}\``];
    if (args.slice(0, at).some((p) => p.open || /command|^-[a-zA-Z]*[FEI]/i.test(p.v))) this.unread.add("an option of ssh that may run something");
    const remote = args.slice(at);
    if (remote.some((p) => p.open)) this.unread.add("a remote command that is not known");
    const text = remote.map((p) => p.v).join(" ");
    if (text.trim() === "") this.standardInput(heredocs, input, here, depth);
    else {
      if (input) this.unread.add("a remote command that reads a text");
      this.script(text, here, depth + 1, background, heredocs);
    }
  }

  /** `bash [options] -c TEXT`, `bash [options] FILE`, or a script on standard input. Returns the file it runs. */
  private shellRuns(prog: string, args: Part[], { where, depth, background, heredocs, input }: Command): string | undefined {
    if (args.length === 1 && args[0].v === "--version") return undefined;
    for (let i = 0; i < args.length; i++) {
      const { v } = args[i];
      if (nameOpen(args[i])) break;
      if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(v)) return undefined; // checks the syntax, runs nothing
      if (/^-[eluvx]*c$/.test(v)) {
        const text = args[i + 1];
        if (!text || text.open) this.unread.add(`a text for ${prog} that is not known`);
        if (text) this.script(text.v, [...where, `\`${prog} -c\``], depth + 1, background);
        return undefined;
      }
      if (/^-[eluvx]*o$/.test(v) && /^\w+$/.test(args[i + 1]?.v ?? "")) i++;
      else if (v === "-" || v === "/dev/stdin" || v === "-s") return this.standardInput(heredocs, input, where, depth);
      else if (!/^-[eluvx]+$/.test(v)) {
        if (isOption(args[i]) || v.startsWith("+")) break;
        return v;
      }
      if (i === args.length - 1) return this.standardInput(heredocs, input, where, depth);
    }
    if (args.length === 0) return this.standardInput(heredocs, input, where, depth);
    this.unread.add(`a call of ${prog} whose form is not known`);
    return undefined;
  }

  /** A shell that reads its script. Only one quoted heredoc can be read; a file is named. */
  private standardInput(heredocs: HeredocBody[], input: Part | undefined, where: readonly string[], depth: number): string | undefined {
    const [heredoc] = heredocs;
    if (heredocs.length === 1 && !input && (heredoc.quoted || !/[$`\\]/.test(heredoc.body))) {
      this.script(heredoc.body, [...where, "a heredoc for a shell"], depth + 1, false);
      return undefined;
    }
    this.unread.add("a shell runs what it reads from its input");
    return heredocs.length === 0 && input && !input.open && !hasText(input) ? input.v : undefined;
  }

  /** `python3 -c CODE`, `bun -e CODE`, `node FILE` or code in a heredoc. Null: a task such as `bun test`, which runs files nobody names. */
  private interpreterRuns(prog: string, args: Part[], { where, heredocs, input }: Command): string | null | undefined {
    const python = prog.startsWith("python");
    if (args.length === 1 && /^(?:--version|-V|-v|--help)$/.test(args[0].v)) return undefined;
    const at = args.findIndex((p) => !(python ? /^-[uIBsE]+$/ : /^--(?:no-install|silent|no-warnings)$/).test(p.v));
    const p = args[at];
    if (!p || p.v === "-") {
      const [heredoc] = heredocs;
      if (heredocs.length === 1 && !input && (heredoc.quoted || !/[$`\\]/.test(heredoc.body))) this.readCode(heredoc.body, python, where);
      else this.unread.add(`${prog} runs what it reads from its input`);
      return undefined;
    }
    if (python ? p.v === "-c" : /^(?:-e|-p|--eval|--print)$/.test(p.v)) {
      const code = args[at + 1];
      if (!code || code.open) this.unread.add(`code for ${prog} that is not known`);
      if (code) this.readCode(code.v, python, where);
      return undefined;
    }
    if (nameOpen(p)) this.unread.add(`a file for ${prog} that is not known`);
    if (args.some(hasText)) this.unread.add(`a text for a script of ${prog}`);
    // A script, a module, or a subcommand such as `bun test`: all of them run files that are not in the call.
    if (isOption(p) && !(python && p.v === "-m")) this.unread.add(`an option of ${prog} that is not known`);
    for (const a of args) this.runNames.add(basename(a.v));
    const file = p.v === "run" ? args[at + 1] : p;
    return file && p.v !== "-m" && /[./]/.test(file.v) ? file.v : null;
  }

  private readCode(text: string, python: boolean, where: readonly string[]): void {
    this.code.push({ language: python ? "python" : "javascript", text, where });
    if (/\bopen\b|write|copy|rename|move|save|dump/i.test(text)) this.write({ v: "code", open: true }, undefined);
    if ((python ? PYTHON_MAY_RUN : JS_MAY_RUN).test(text)) this.unread.add("code that names something which can start a program");
    const modules = python
      ? Array.from(text.matchAll(/\b(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))/g), (m) => (m[1] ?? m[2]).split(",").map((n) => n.trim().split(/[\s.]/)[0])).flat()
      : Array.from(text.matchAll(/\b(?:from|import|require)\b\s*\(?\s*(?:["'`]([^"'`]*)["'`])?/g), (m) => (m[0].startsWith("import") && m[1] === undefined && !m[0].includes("(") ? "fs" : (m[1] ?? "?").replace(/^node:/, "")));
    if (modules.some((name) => !(python ? PYTHON_IMPORTS : JS_IMPORTS).has(name))) this.unread.add("code that loads a module which is not known");
  }

  // ── programs that run nothing they are given ───────────────────────────────

  private textProgram(prog: string, args: Part[], command: Command): void {
    const values = args.map((p) => p.v);
    const plain = args.filter((p) => !isOption(p));
    const risk = RUNS_AFTER_ALL.get(prog === "gsed" ? "sed" : prog === "gawk" ? "awk" : prog);
    // A script or a pattern can hold what the table looks for; a message can too, so only words count there.
    if (risk && args.some((p) => (prog === "sed" || prog === "gsed" || prog.endsWith("awk") || isOption(p) || !hasText(p)) && risk.test(p.v))) this.unread.add(`a form of ${prog} that may run something`);
    if (prog === "git") this.git(values);
    if (prog === "find") this.find(args, command);
    if (/^g?sed$/.test(prog) && sedScripts(values).some(sedDoesMore)) this.unread.add("a sed script that may run or write something");
    if (prog === "orca" && ORCA_AREA.test(values[0] ?? "") && !ORCA_LOOKS.test(values[1] ?? "")) this.unread.add("orca may start a program");
    if (prog === "curl") for (const [i, p] of args.entries()) if (/^-[a-zA-Z]*o$|^--output$/.test(values[i - 1] ?? "")) this.write(p, undefined);
    if (prog === "trap" && args.length > 1 && !/^(?:-|)$/.test(values[0])) {
      if (args[0].open) this.unread.add("a trap that is not known");
      this.script(values[0], [...command.where, "`trap`"], command.depth + 1, false);
    }
    if (/^(?:cp|mv|ln|scp|unzip|tar)$/.test(prog)) {
      const target = plain.at(-1);
      if (/^(?:unzip|tar)$/.test(prog)) this.write({ v: "an archive", open: true }, undefined);
      else if (target) {
        this.write(target, undefined);
        // The target may be a folder: then the file keeps its name in there.
        for (const from of plain.slice(0, -1)) this.write({ v: `${target.v.replace(/\/$/, "")}/${basename(from.v)}`, open: target.open || from.open }, undefined);
      }
    }
    if (/^g?sed$/.test(prog) && values.some((v) => /^(?:-[a-zA-Z]*i|--in-place)/.test(v))) for (const p of plain.filter((p) => p.v).slice(1)) if (!hasText(p)) this.write(p, undefined);
  }

  private git(values: string[]): void {
    let i = 0;
    for (; i < values.length && values[i].startsWith("-"); i++) {
      if (values[i] === "-c") {
        const setting = values[++i] ?? "";
        if (HOLDS_COMMAND.test(setting) || setting.includes("=!")) this.unread.add("a git setting that holds a command");
      } else if (values[i] === "-C") i++;
      else if (!/^(?:--no-pager|--version|--help|-P|--no-optional-locks|--(?:git-dir|work-tree)=.*)$/.test(values[i])) this.unread.add("an option of git that is not known");
    }
    const [sub, ...rest] = values.slice(i);
    if (sub !== undefined && !GIT_KNOWN.has(sub)) this.unread.add("a git command that is not known, perhaps an alias");
    if (sub === "config" && rest.some((v) => HOLDS_COMMAND.test(v) || v.startsWith("!"))) this.unread.add("a git setting that holds a command");
    if ((sub === "rebase" || sub === "grep") && rest.some((v) => /^-(?:x|O)/.test(v))) this.unread.add("a git command that runs another one");
  }

  /** Every `-exec PROGRAM … ;` of find runs. */
  private find(args: Part[], command: Command): void {
    for (let i = 0; i < args.length; i++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i].v)) continue;
      const end = args.findIndex((p, at) => at > i && (p.v === ";" || (p.v === "+" && args[at - 1].v === "{}")));
      const words = args.slice(i + 1, end < 0 ? undefined : end);
      if (end < 0 || words.length === 0) this.unread.add("a call of find that is not closed");
      // The names of the files found are not in the call.
      const row = words.map((p) => ({ v: p.v, open: p.open || p.v.includes("{}") }));
      const k = skipAssignmentsAndWrappers(row.map((p) => ({ value: p.v, raw: p.v })));
      if (k > 0) this.unread.add("find runs a program behind a wrapper");
      if (k === 0) this.run({ ...command, row, wrappers: [...command.wrappers, "find", "-exec"], heredocs: [], input: undefined, piped: false }, []);
      if (end < 0) return;
      i = end;
    }
  }

  // ── files ──────────────────────────────────────────────────────────────────

  private write(target: Part, text: string | undefined): void {
    if (/^\/dev\/(?:null|stdout|stderr|tty)$/.test(target.v)) return;
    // A name that is not known could be the name of any file the call runs: not a document, whatever its ending.
    this.files.push({ path: nameOpen(target) || target.v === "code" ? `${target.v}?` : target.v, text });
  }
}

/** The scripts of a sed call: after every `-e`, or else its first word that is no option. */
function sedScripts(values: string[]): string[] {
  const marked = values.filter((_, i) => /^(?:-[a-zA-Z]*e|--expression)$/.test(values[i - 1] ?? ""));
  return marked.length > 0 ? marked : values.filter((v) => v && !v.startsWith("-")).slice(0, 1);
}

/** Anything but substitutions without the flags e and w, addresses, and commands that print, delete or add text. */
function sedDoesMore(script: string): boolean {
  let risky = false;
  const rest = script
    .replace(/[sy]([^\w\s\\])(?:\\[\s\S]|(?!\1)[^\\])*\1(?:\\[\s\S]|(?!\1)[^\\])*\1(\w*)/g, (_all, _mark, flags: string) => {
      risky ||= /[^gpiIm\d]/.test(flags);
      return "";
    })
    .replace(/\/(?:\\.|[^/\\\n])*\//g, "")
    .replace(/[aic]\\[\s\S]*/, "");
  return risky || !/^[\d\s,;$!{}~+pdqnNDPGHhgxI=]*$/.test(rest);
}

/** What `cat <<E`, `tee <<E` or a plain `echo` puts out, or undefined when it does not simply stand in the call. */
function printedText(prog: string, args: Part[], heredocs: HeredocBody[]): string | undefined {
  if ((prog === "cat" && args.length === 0) || prog === "tee") {
    const [heredoc] = heredocs;
    return heredocs.length === 1 && (heredoc.quoted || !/[$`\\]/.test(heredoc.body)) ? heredoc.body : undefined;
  }
  const plain = prog === "echo" && !args.some((p, i) => p.open || p.v.includes("\\") || (i === 0 && isOption(p)));
  return plain ? args.map((p) => p.v).join(" ") : undefined;
}

// ── variables ────────────────────────────────────────────────────────────────

const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const DECLARES = /^(?:export|local|declare|readonly|typeset)$/;

/**
 * The names whose value this reader does not follow: set more than once, set by a loop, by `read` and the like, or
 * given to one command only. After `eval` or `source` that is every name.
 */
function changingNames({ commands }: LexResult): (name: string) => boolean {
  const times = new Map<string, number>();
  const add = (name: string, n: number): void => void times.set(name, (times.get(name) ?? 0) + n);
  for (const all of commands) {
    const start = all.findIndex((w) => !LEADING_RESERVED_WORDS.has(w.value));
    const words = start < 0 ? [] : all.slice(start);
    const [first] = words;
    if (/^(?:eval|source|\.)$/.test(first?.value ?? "")) return () => true;
    if (/^(?:for|select|read|unset|getopts|mapfile|readarray|let|printf)$/.test(first?.value ?? "")) for (const w of words.slice(1)) add(w.value, 2);
    const own = DECLARES.test(first?.value ?? "") ? words.slice(1) : words;
    const alone = own.every((w) => ASSIGNMENT.test(w.value) || w.value.startsWith("-"));
    for (const w of own) {
      const m = w.value.match(ASSIGNMENT);
      if (!m) break;
      add(m[1], m[2] || !alone || start > 0 ? 2 : 1);
    }
  }
  return (name) => (times.get(name) ?? 0) > 1;
}

/** Keeps `NAME=value` for the commands behind it. */
function remember(words: Word[], vars: Map<string, Part>, changing: (name: string) => boolean): void {
  for (const w of words) {
    const m = w.value.match(ASSIGNMENT);
    if (!m) {
      if (DECLARES.test(w.value)) continue;
      return;
    }
    const value = expand({ value: m[3], raw: w.raw.slice(w.raw.indexOf("=") + 1) }, vars);
    vars.set(m[1], changing(m[1]) ? { v: `$${m[1]}`, open: true } : value);
  }
}

/** Fills in the variables whose one value is known. `${NAME:-default}` is the default when the call never sets NAME. */
function expand(w: Word, vars: ReadonlyMap<string, Part>): Part {
  if (/^'[^']*'$/.test(w.raw)) return { v: w.value, open: false };
  if (/\$'[^']*\\/.test(w.raw)) return { v: `$'${w.value}'`, open: true }; // letters written as escapes
  let open = false;
  let length = 0;
  const v = w.value.replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?-([^}$`]*))?\})/g, (all, bare?: string, braced?: string, fallback?: string) => {
    const known = vars.get(bare ?? braced ?? "");
    const value = known && fallback === undefined ? known.v : known ? undefined : fallback;
    length += value?.length ?? 0;
    // Without quotes around it, a value with spaces becomes several words.
    if (value === undefined || known?.open || length > MAX_VALUE || (/[\s*?]/.test(value) && !w.raw.includes('"') && !w.raw.includes("="))) {
      open = true;
      return all;
    }
    return value.replaceAll("$", "\u0000");
  });
  if (/\$[({\w@*#?!$-]|`/.test(v)) open = true;
  return { v: v.replaceAll("\u0000", "$"), open };
}
