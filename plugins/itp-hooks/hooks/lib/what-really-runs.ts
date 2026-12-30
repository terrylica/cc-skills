/**
 * What a Bash call really runs. This file only reads text: it starts no program and imports nothing that can, and it
 * needs no network, build or package. The names of program-starting calls below are search patterns.
 *
 * Guards used to search the whole text of a call, so a commit message, a search pattern or a stored document that
 * named a command was refused like the command itself (owner decision 2026-12-30: guards judge what really runs).
 * This is the one shared reader. It gives five answers:
 *
 *   commands  every program that runs, with its arguments; an argument with spaces is marked as a text
 *   shell     the shell text that runs, for rules about loops and `&`, without stored text, long quotes and comments
 *   code      Python, JavaScript … that is handed to an interpreter
 *   files     the files the call writes, with their text, under every name it gives them
 *   unread    text that may run but could not be followed for certain, with the reason
 *
 * A guard judges `commands` (or `shell`, `code`) and applies its old text rule to every `unread` text, so it does not
 * overlook what this reader cannot follow. Every answer carries `where`, the way it is run, so a message can name it:
 * `describeRun`. Places where a command can hide are listed in what-really-runs.test.ts; add a new one there first.
 *
 * Limits: a script file already on disk is named (`runsFile`), not opened. `npm run x` and the like name a task whose
 * content is not seen.
 */

import { basename, skipAssignmentsAndWrappers, type Word } from "./shell-command-invocation-walker.ts";
import { type HeredocBody, type LexResult, lexShellCommands } from "./shell-command-quote-aware-static-lexer.ts";

export interface Argument {
  readonly value: string;
  /** Holds spaces or lines: a message, a pattern, a document, not a command word. */
  readonly text: boolean;
  /** False when a variable or a substitution in it could not be filled in. */
  readonly known: boolean;
}

/** From the outside in: "`ssh host`", "`bash -c`". Empty for the call itself. */
type Where = readonly string[];

export interface Run {
  /** `/usr/bin/git` → `git`; an unknown variable stays as written. */
  readonly program: string;
  readonly args: readonly Argument[];
  /** Assignments and wrappers in front of the program: `sudo`, `timeout 5`. */
  readonly wrappers: readonly string[];
  readonly background: boolean;
  /** Only asks for help: `--help` that is not the value of a flag, or `-h` as the last word. */
  readonly help: boolean;
  readonly where: Where;
  /** The script file a shell or an interpreter runs. */
  runsFile?: string;
}

export interface RunText {
  readonly text: string;
  readonly where: Where;
}

export interface WrittenFile extends RunText {
  /** Variables filled in; a file from mktemp keeps its variable, "$S". */
  readonly path: string;
  /** False when the text is not in the call: then `text` holds the call that writes it. */
  readonly complete: boolean;
}

export interface Reading {
  readonly commands: readonly Run[];
  readonly shell: readonly RunText[];
  readonly code: readonly (RunText & { readonly language: string })[];
  readonly files: readonly WrittenFile[];
  readonly unread: readonly (RunText & { readonly why: string })[];
}

export interface ReadingOptions {
  /** Programs the guard cares about. Found among the arguments of an unknown program, they count as run by it. */
  readonly interest?: RegExp;
}

export function whatReallyRuns(command: string, options: ReadingOptions = {}): Reading {
  return new Reader(command, options.interest).read();
}

/** For a message: "`gh release create v1` (in `bash -c`, in `ssh host`)". */
export function describeRun(run: Run): string {
  const line = [run.program, ...run.args.map((a) => (a.text ? `'${a.value}'` : a.value))].join(" ").replace(/\s+/g, " ");
  const where = run.where.toReversed().map((w) => `in ${w}`);
  return `\`${line.length > 80 ? `${line.slice(0, 79)}…` : line}\`${where.length > 0 ? ` (${where.join(", ")})` : ""}`;
}

/** An argument while reading: filled in, as written, and whether its last path part is still unknown. */
type Part = { v: string; raw: string; open: boolean };
/** What the call writes into one file: the texts it holds, and calls whose output is not known. */
type Written = { path: string; texts: string[]; unknown: string[]; where: Where; depth: number };
/** What a program needs to have its arguments read further. */
type Inner = { script: (text: string, label: string) => void; nested: (row: Part[]) => void; where: Where; src: string; depth: number };

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));
const SHELLS = set("bash sh zsh dash ksh");
const INTERPRETER = /^(python[\d.]*|node|bun|deno|tsx|ts-node|ruby|perl|osascript)$/;
/** Programs that only read, change, check or send text: their arguments and their heredocs never run. */
const TEXT = set(
  "ls cat grep egrep fgrep rg ugrep sed gsed awk gawk head tail less more chmod chown cp mv ln rm mkdir rmdir touch mktemp " +
    "shellcheck shfmt diff cmp comm jq yq wc echo printf file stat cd pushd popd test [ [[ true false : sort uniq cut " +
    "install tr tee nl od xxd date uptime sleep wait ps pgrep pkill kill lsof df du basename dirname realpath readlink pwd which " +
    "type whence export local declare typeset readonly unset set shopt trap return exit break continue read shift let " +
    "for case select in esac fi done curl scp rsync sftp tar zip unzip shasum sha256sum md5 md5sum codesign otool ruff " +
    "biome prettier oxlint vale tsc ty mypy open pbcopy pbpaste notify imsg-say lark-say sqlite3 psql duckdb clickhouse " +
    "clickhouse-client gpg age base64 openssl plutil defaults launchctl systemctl journalctl log man column paste fold " +
    "rev seq tput clear history alias hash ulimit umask git gh orca",
);
/** Programs that run a command given to them as one string. */
const RUNS_STRINGS = set("pueue hyperfine tmux screen su script parallel watch entr");
/** Programs that run files of the project without naming them. */
const RUNS_PROJECT = set("pytest make just vitest jest mocha tox nox ctest rspec");
const PROJECT_TOOL = set("cargo go swift moon nx npm pnpm yarn bun deno gradle");
const PROJECT_TASK = /^(test|t|run|bench|nextest|ci|check)$|:/;
const BUN_ADMIN = /^(test|build|install|i|add|remove|update|outdated|pm|link|publish|create|init|upgrade|check|lint|fmt|patch|why|audit)$/;
const TAKES_VALUE = /^(-[XWrO]|--require|--import|--cwd|--env-file|--preload|--config|[-+][a-zA-Z]*o)$/;
const PYTHON_STARTS = String.raw`\bsubprocess\.\w+|\bPopen|\bcheck_output|\bcheck_call|\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)|\bpty\.spawn|\bcreate_subprocess_\w+|\brunpy\.\w+|(?<![\w.])system`;
const JS_STARTS = String.raw`\bexecSync|\bexecFile(?:Sync)?|\bspawn(?:Sync)?|\bDeno\.Command`;
/** With child_process in the code, a plain exec starts a program too; elsewhere it belongs to a regular expression. */
const NODE_STARTS = String.raw`\bexec(?:Sync|File|FileSync)?|\bspawn(?:Sync)?|\bfork|\bDeno\.Command`;
const WRITES = /\bopen\s*\([^)]*,\s*["'][wax]|(?<!stdout|stderr)\.write(?:_text|_bytes|Text|File\w*)?\s*\(|\bwriteFile|\bshutil\.|\bcopyFile/;
const DOCUMENT = /\.(md|mdx|txt|json|jsonl|ya?ml|toml|html?|css|csv|tsv|svg|log|lock)$/i;
const LANGUAGES = new Map([["py", "python"], ["ts", "bun"], ["tsx", "bun"], ["js", "node"], ["mjs", "node"], ["cjs", "node"], ["rb", "ruby"], ["pl", "perl"]]);
const LEADING = /^(do|then|else|elif|if|while|until|\{|!)$/;
const MAX_DEPTH = 5;
const MAX_VALUES = 40;
const MAX_STEPS = 20_000;
const UNKNOWN = "$unknown_value";

const programOf = (value: string): string => basename(value).replace(/(?<=.)@[\w.^~-]+$/, ""); // npx tool@4
const isOption = (p: Part): boolean => p.v.startsWith("-");
const isStdin = (p: Part): boolean => p.v === "-" || p.v === "/dev/stdin";
const isOpen = (value: string): boolean => /\$[({\w@*#]|`/.test(value);
const plainNames = (s: string): string => s.replace(/\$\{(\w+)\}/g, "$$$1");
const languageOf = (name: string, body: string): string | undefined =>
  body.match(/^#!.*\b(python|bun|node|ruby|perl)/)?.[1] ?? LANGUAGES.get(name.split(".").pop() ?? "");

/** Shell text without comments and without quoted texts. A quote that holds a substitution stays. */
const withoutTexts = (src: string): string =>
  src.replace(/\\[\s\S]|\$?'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(^|[\s;&|(])#[^\n]*/g, (all, before?: string) => {
    if (before !== undefined) return before;
    if (all.startsWith("\\") || !/\s/.test(all)) return all;
    return all.startsWith('"') && /\$\(|`/.test(all) ? all : "''";
  });

/** The line that opens the heredoc with this body. */
function openingLine(src: string, body: string): string {
  const start = src.indexOf(`\n${body}`);
  return start < 0 ? "" : src.slice(src.lastIndexOf("\n", start - 1) + 1, start);
}

/** The command an ssh call runs on the other machine, and the machine. */
function remoteOf(args: Part[]): { host: string; remote: string } {
  let i = 0;
  for (; i < args.length && isOption(args[i]); i++) if (/^-[A-Za-z]*[BbcDEeFIiJLlmOoPpQRSWw]$/.test(args[i].v)) i++;
  const remote = args.slice(i + 1).map((p) => p.v);
  return { host: args[i]?.v ?? "", remote: remote.join(" ") };
}

class Reader {
  private readonly commands: Run[] = [];
  private readonly shellText: RunText[] = [];
  private readonly codeText: (RunText & { language: string })[] = [];
  private readonly unreadText = new Map<string, RunText & { why: string }>();
  private readonly vars = new Map<string, Word[]>();
  private readonly written = new Map<string, Written>();
  /** Files that are run, with the variable filled in and as written: "$S" for a file from mktemp. */
  private readonly executed = new Set<string>();
  private readonly copies: { from: string; to: string; link: boolean }[] = [];
  /** Code and commands that write files in a way that is not followed. */
  private readonly writers: RunText[] = [];
  private runsProject = false;
  /** Heredocs handed to a shell or an interpreter whose program has not been met yet. */
  private fed = 0;
  private steps = 0;

  constructor(
    private readonly root: string,
    private readonly interest: RegExp | undefined,
  ) {}

  read(): Reading {
    this.script(this.root, [], 0);
    this.followWrittenFiles();
    const files = Array.from(this.written.values(), ({ path, texts, unknown, where }) => ({ path, text: [...texts, ...unknown].join("\n"), complete: unknown.length === 0, where }));
    return { commands: this.commands, shell: this.shellText, code: this.codeText, files, unread: [...this.unreadText.values()] };
  }

  private unread(text: string, why: string, where: Where): void {
    if (text.trim() && !this.unreadText.has(text)) this.unreadText.set(text, { text, why, where });
  }

  private script(src: string, where: Where, depth: number, background = false): void {
    if (!src.trim()) return;
    if (depth > MAX_DEPTH) {
      this.unread(src, "too deeply nested", where);
      return;
    }
    const lexed = lexShellCommands(src);
    const { commands, heredocs, incomplete, backgrounded } = lexed;
    if (incomplete) this.unread(src, "a quote, a substitution or a heredoc is not closed", where);
    const outside = heredocs.reduce((s, h) => (h.body ? s.replace(`\n${h.body}`, () => "") : s), src);
    this.shellText.push({ text: withoutTexts(outside), where });
    for (const words of commands) this.remember(words);
    this.collectWrites(lexed, outside, where, depth);
    for (const h of heredocs) this.heredoc(h, src, where, depth);
    for (const [i, words] of commands.entries()) this.command(words, src, where, depth, background || backgrounded.has(i));
  }

  // ── variables ──────────────────────────────────────────────────────────────

  /** NAME=value, export NAME=value and `for NAME in a b` give the values a variable may hold. */
  private remember(words: Word[]): void {
    const add = (name: string, w: Word): void => void this.vars.set(name, [...(this.vars.get(name) ?? []), w]);
    const start = words.findIndex((w) => !LEADING.test(w.value) && !/^(export|local|declare|readonly)$/.test(w.value));
    const rest = start < 0 ? [] : words.slice(start);
    if (rest[0]?.value === "for" && rest[2]?.value === "in") {
      for (const w of rest.slice(3)) add(rest[1].value, w);
      return;
    }
    for (const w of rest) {
      const m = w.value.match(/^([A-Za-z_]\w*)\+?=([\s\S]*)$/);
      if (!m) return;
      add(m[1], { value: m[2], raw: w.raw.slice(w.raw.indexOf("=") + 1) });
    }
  }

  /** Every value the word may have. Parts that stay unknown stay as written; in single quotes a `$` is only a sign. */
  private expand(w: Word, round = 0): Part[] {
    if (/^'[^']*'$/.test(w.raw)) return [{ v: w.value, raw: w.raw, open: false }];
    const m = w.value.match(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:\[[@*\d]\])?(?::?-([^}]*))?\})/);
    const fallback = m?.[3] === undefined ? undefined : [{ value: m[3], raw: m[3] }];
    const values = m ? (this.vars.get(m[1] ?? m[2]) ?? fallback) : undefined;
    if (!m || !values || round > 5) return [{ v: w.value, raw: w.raw, open: isOpen(basename(w.value)) }];
    if (values.length > MAX_VALUES) this.unread(this.root, "a variable has too many values", []);
    const before = w.value.slice(0, m.index);
    const after = w.value.slice((m.index ?? 0) + m[0].length);
    return values
      .slice(0, MAX_VALUES)
      .flatMap((x) => this.expand({ value: before + x.value + after, raw: before || after ? w.raw : x.raw }, round + 1))
      .slice(0, MAX_VALUES)
      .map((p) => ({ ...p, raw: w.raw }));
  }

  // ── commands ───────────────────────────────────────────────────────────────

  private command(all: Word[], src: string, where: Where, depth: number, background: boolean): void {
    const words = all[0].value === "function" ? all.slice(2) : all;
    const first = words.findIndex((w) => !LEADING.test(w.value));
    if (words[first]?.value === "command" && /^-[vV]/.test(words[first + 1]?.value ?? "")) return;
    const k = skipAssignmentsAndWrappers(words);
    if (k < 0 || words[k].value === "…") return; // "…" stands for a substitution, which is read on its own
    const wrappers = words.slice(Math.max(first, 0), k).map((w) => w.value);
    const columns = words.slice(k).map((w) => this.expand(w));
    const rows = Math.max(...columns.map((c) => c.length));
    for (let r = 0; r < rows; r++) {
      const row = columns.map((c) => c[Math.min(r, c.length - 1)]);
      // An unquoted variable can hold a whole command.
      if (!row[0].open && words[k].raw.startsWith("$") && /\s/.test(row[0].v)) {
        this.script([row[0].v, ...words.slice(k + 1).map((w) => w.raw)].join(" "), where, depth + 1, background);
      } else this.run(row, wrappers, src, where, depth, background);
    }
  }

  /** A command found among another one's arguments, again behind wrappers: `vault run x -- timeout 9 bash a.sh`. */
  private words(row: Part[], src: string, where: Where, depth: number, background: boolean): void {
    if (depth > MAX_DEPTH) {
      this.unread(row.map((p) => p.v).join(" "), "too deeply nested", where);
      return;
    }
    const k = skipAssignmentsAndWrappers(row.map((p) => ({ value: p.v, raw: p.raw })));
    if (k < 0) return;
    const wrappers = row.slice(0, k).map((p) => p.v);
    this.run(row.slice(k), wrappers, src, where, depth + 1, background);
  }

  private run([program, ...args]: Part[], wrappers: string[], src: string, where: Where, depth: number, background: boolean): void {
    if (++this.steps > MAX_STEPS) {
      this.unread(this.root, "too long to read completely", []);
      return;
    }
    const prog = programOf(program.v);
    const run: Run = {
      program: prog,
      args: args.map((p) => ({ value: p.v, text: /\s/.test(p.v), known: !isOpen(p.v) || /^'[^']*'$/.test(p.raw) })),
      wrappers,
      background,
      help: args.some((p, i) => (p.v === "--help" && !args[i - 1]?.v.startsWith("-")) || (p.v === "-h" && i > 0 && i === args.length - 1)),
      where,
    };
    this.commands.push(run);
    const inner: Inner = {
      script: (text, label) => this.script(text, [...where, label], depth + 1, background),
      nested: (row) => this.words(row, src, where, depth, background),
      where,
      src,
      depth,
    };
    const plain = args.filter((p) => !isOption(p));

    if (program.open || program.v.includes("{}")) {
      this.ran(program);
      this.unread(this.root, "the program is in a variable that is not set here", where);
      this.unknownProgram(args, inner);
      return;
    }
    if (program.v.includes("/")) this.ran(program);
    if (prog === "git") {
      this.git(args, plain, inner);
      return;
    }
    if (TEXT.has(prog)) {
      this.textProgram(prog, args, plain, inner);
      return;
    }
    if (SHELLS.has(prog)) {
      this.shell(prog, args, run, inner);
      return;
    }
    const task = plain[0]?.v ?? "";
    if (RUNS_PROJECT.has(prog) || (PROJECT_TOOL.has(prog) && PROJECT_TASK.test(task) && !(INTERPRETER.test(prog) && task === "run"))) this.runsProject = true;
    if (INTERPRETER.test(prog)) {
      this.interpreter(prog, args, run, inner);
      return;
    }
    if (prog === "eval") {
      if (args.some((p) => p.open && !/\s/.test(p.v))) this.unread(this.root, "eval of a value that is not set here", where);
      const text = args.map((p) => p.v);
      inner.script(text.join(" "), "`eval`");
      return;
    }
    if (prog === "source" || prog === ".") {
      this.runsFile(run, args[0]);
      return;
    }
    if (prog === "ssh") {
      const { host, remote } = remoteOf(args);
      if (remote.trim()) inner.script(remote, `\`ssh ${host}\``);
      else this.stdin(inner);
      return;
    }
    if (prog === "find" || prog === "fd") {
      const i = args.findIndex((p) => /^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(p.v));
      if (i >= 0) inner.nested(args.slice(i + 1));
      return;
    }
    if (RUNS_STRINGS.has(prog)) {
      for (const p of args) if (/\s/.test(p.v)) inner.script(p.v, `\`${prog}\``);
      const words = args.filter((p) => !/\s/.test(p.v));
      const dashes = words.findIndex((p) => p.v === "--");
      if (dashes >= 0) inner.nested(words.slice(dashes + 1));
      else this.unknownProgram(words, inner);
      return;
    }
    this.unknownProgram(args, inner);
  }

  /** A program this reader does not know: its arguments may name a file, hold a command or be a text it runs. */
  private unknownProgram(args: Part[], { nested, where }: Inner): void {
    for (const [i, p] of args.entries()) {
      if (/\s/.test(p.v)) {
        this.unread(p.v, "a text for a program this reader does not know", where);
        continue;
      }
      const prog = programOf(p.v);
      if (SHELLS.has(prog) || INTERPRETER.test(prog) || RUNS_PROJECT.has(prog) || prog === "ssh" || prog === "eval" || this.interest?.test(prog)) {
        nested(args.slice(i));
        return;
      }
      if (/\.(sh|bash|zsh|py|tsx?|[mc]?js|rb|pl)$/.test(p.v)) this.ran(p);
    }
  }

  private textProgram(prog: string, args: Part[], plain: Part[], { script, where, depth }: Inner): void {
    if (prog === "trap" && !/^-?$/.test(args[0]?.v ?? "")) script(args[0].v, "`trap`");
    if (prog.endsWith("awk")) {
      for (const p of args) if (/\bsystem\s*\(|\|\s*"|\|\s*getline/.test(p.v)) this.unread(p.v, "awk that starts programs", where);
    }
    if (/^(cp|mv|ln|install)$/.test(prog)) {
      for (const from of plain.slice(0, -1)) this.copies.push({ from: from.v, to: plain[plain.length - 1].v, link: prog === "ln" });
    }
    if (prog.endsWith("sed") && args.some((p) => /^(-[a-zA-Z]*i|--in-place)/.test(p.v))) {
      this.writesFiles(args, where);
      const words = args.map((p) => p.v);
      for (const p of plain.slice(1)) if (p.v && !/\s/.test(p.v)) this.write(p.v, words.join(" "), false, where, depth);
    }
    if (prog === "orca") for (const [i, p] of args.entries()) if (args[i - 1]?.v === "--command") script(p.v, "`orca --command`");
  }

  private git(args: Part[], plain: Part[], { script, nested }: Inner): void {
    for (const [i, p] of args.entries()) {
      const setting = args[i - 1]?.v === "-c" ? p.v.match(/^[\w.-]+=!([\s\S]+)|^(?:core\.(?:sshcommand|editor|pager|fsmonitor)|sequence\.editor)=([\s\S]+)/i) : null;
      const stored = plain[0]?.v === "config" ? p.v.match(/^!([\s\S]+)/) : null;
      const text = setting?.[1] ?? setting?.[2] ?? stored?.[1];
      if (text) script(text, "a git setting");
    }
    if (!plain.some((p) => /^(rebase|bisect|submodule)$/.test(p.v))) return;
    const i = args.findIndex((p) => /^(--exec|-x|foreach|run)$/.test(p.v));
    const rest = i < 0 ? [] : args.slice(i + 1);
    if (rest.length > 0 && /\s/.test(rest[0].v)) script(rest[0].v, "`git`");
    else if (rest.length > 0) nested(rest);
  }

  private shell(prog: string, args: Part[], run: Run, inner: Inner): void {
    for (let i = 0; i < args.length; i++) {
      const p = args[i];
      if (/^(-[a-zA-Z]*n[a-zA-Z]*|--version|--help)$/.test(p.v)) return; // -n: syntax check only
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(p.v)) {
        inner.script(args[i + 1]?.v ?? "", `\`${prog} -c\``);
        return;
      }
      if (/^-[a-zA-Z]*s$/.test(p.v) || isStdin(p)) break;
      if (!/^[-+]/.test(p.v)) {
        this.runsFile(run, p);
        this.unknownProgram(args.slice(i + 1), inner);
        return;
      }
      if (TAKES_VALUE.test(p.v)) i++;
    }
    this.stdin(inner);
  }

  private interpreter(prog: string, args: Part[], run: Run, inner: Inner): void {
    const runsTasks = /^(bun|deno|node)$/.test(prog);
    if (/^(ruby|perl)$/.test(prog) && args.some((p) => /^-[a-z]*i/.test(p.v))) this.writesFiles(args, inner.where);
    for (let i = 0; i < args.length; i++) {
      const p = args[i];
      if (/^(--version|-V|--help|-h)$/.test(p.v) || (p.v === "-v" && args.length === 1)) return;
      if (/^(-c|-p|--eval|--print|-[a-zA-Z]*e)$/.test(p.v)) {
        const text = args[i + 1];
        if (text?.open && !/\s/.test(text.v)) {
          this.unread(this.root, "code in a variable that is not set here", inner.where);
          return;
        }
        this.code(text?.v ?? "", prog, inner.where, inner.depth);
        return;
      }
      if (p.v === "-m") {
        inner.nested(args.slice(i + 1));
        return;
      }
      if (isStdin(p)) break;
      if (p.v === "--test") this.runsProject = true;
      if (isOption(p)) {
        if (TAKES_VALUE.test(p.v)) i++;
        continue;
      }
      if (runsTasks && p.v === "x") {
        inner.nested(args.slice(i + 1));
        return;
      }
      if (runsTasks && BUN_ADMIN.test(p.v)) return;
      if (runsTasks && /^(run|task)$/.test(p.v)) {
        const what = args.slice(i + 1).find((a) => !isOption(a) || isStdin(a));
        if (what && isStdin(what)) break;
        if (what && /[/.]/.test(what.v)) this.runsFile(run, what);
        else this.runsProject = true;
        return;
      }
      this.runsFile(run, p);
      this.unknownProgram(args.slice(i + 1), inner);
      return;
    }
    this.stdin(inner);
  }

  /** A shell or an interpreter that reads what it runs from its input. A heredoc is read on its own. */
  private stdin({ src, where }: Inner): void {
    if (this.fed > 0) this.fed--;
    else this.unread(src, "a shell or an interpreter runs what is piped into it", where);
  }

  // ── heredocs ───────────────────────────────────────────────────────────────

  private heredoc({ commandWords, body }: HeredocBody, src: string, where: Where, depth: number): void {
    const line = openingLine(src, body);
    // `cat <<E | bash`: what stands behind the pipe reads the text.
    const piped = withoutTexts(line).match(/<<-?\s*\S+[^;&|]*\|(?!\|)([^;&]*)/)?.[1];
    const readers = [commandWords, ...(piped ? lexShellCommands(piped).commands : [])].map((words) => this.readerOf(words, depth));
    const reader = readers.find((r) => r !== "text") ?? "text";
    if (reader === "unknown") {
      this.unread(body, "a heredoc for a program this reader does not know", where);
      return;
    }
    if (reader !== "text") {
      if (reader === "shell") this.script(body, [...where, "a heredoc for a shell"], depth + 1);
      else this.code(body, reader, where, depth);
      this.fed++;
      return;
    }
    // Without quotes around the end word, the shell runs $(…) and `…` inside the text.
    if (/<<-?\s*[\\'"]/.test(line)) return;
    const simple = Array.from(body.matchAll(/(?<!\\)\$\(([^()]*)\)|(?<!\\)`([^`]*)(?<!\\)`/g));
    for (const m of simple) this.script(m[1] ?? m[2], [...where, "a heredoc"], depth + 1);
    const all = body.match(/(?<!\\)\$\((?!\()/g) ?? [];
    if (all.length > simple.filter((m) => m[1] !== undefined).length) this.unread(body, "a nested substitution in a heredoc", where);
  }

  /** What becomes of a heredoc: "shell", "text", "unknown", or the name of the interpreter that runs it. */
  private readerOf(words: Word[], depth: number): string {
    const k = skipAssignmentsAndWrappers(words);
    if (k < 0) return "text";
    const [program, ...args] = words.slice(k).map((w) => this.expand(w)[0]);
    if (program.open) return "unknown";
    const prog = programOf(program.v);
    if (TEXT.has(prog)) return "text";
    // A script file or -c leaves the heredoc as input data; `-` and `-s` read it as the script.
    const readsStdin = args.some((p) => isStdin(p) || /^-[a-z]*s$/.test(p.v));
    const isScript = (p: Part, i: number): boolean =>
      /^-[a-z]*[ce]$/.test(p.v) || (!/^[-+]/.test(p.v) && !TAKES_VALUE.test(args[i - 1]?.v ?? "") && !(i === 0 && p.v === "run"));
    const hasScript = !readsStdin && args.some(isScript);
    if (SHELLS.has(prog)) return hasScript ? "text" : "shell";
    if (INTERPRETER.test(prog)) return hasScript ? "text" : prog;
    if (depth > MAX_DEPTH) return "unknown";
    if (prog === "ssh") {
      const { remote } = remoteOf(args);
      if (!remote.trim()) return "shell";
      const readers = lexShellCommands(remote).commands.map((c) => this.readerOf(c, depth + 1));
      return readers.find((r) => r !== "text") ?? "text";
    }
    const i = args.findIndex((p) => SHELLS.has(programOf(p.v)) || INTERPRETER.test(programOf(p.v)));
    if (i < 0) return "unknown";
    const inside = args.slice(i).map((p) => ({ value: p.v, raw: p.raw }));
    return this.readerOf(inside, depth + 1);
  }

  // ── code in other languages ────────────────────────────────────────────────

  /** Of code, only the calls that start a program run something. */
  private code(src: string, prog: string, where: Where, depth: number): void {
    if (!src.trim()) return;
    const python = prog.startsWith("python");
    const other = /^(ruby|perl|osascript)$/.test(prog);
    const language = python ? "python" : other ? prog : "javascript";
    this.codeText.push({ language, text: src, where });
    if (WRITES.test(src)) this.writers.push({ text: src, where });
    if (other) {
      if (/\b(system|exec|do shell script|qx|popen|spawn)\b|`/.test(src)) this.unread(src, `${prog} code that starts programs`, where);
      return;
    }
    const here = [...where, `${language} code`];
    if (python ? /(?<![\w.])(?:exec|eval)\s*\(/.test(src) : /(?<![\w.])eval\s*\(|\bnew Function\b/.test(src)) this.unread(src, "code that runs other code", where);
    if (!python) for (const m of src.matchAll(/\$`([^`]*)`/g)) this.script(m[1], here, depth + 1);
    for (const m of src.matchAll(programStarts(src, python ? "python" : "javascript"))) {
      const call = readCall(src, m.index + m[0].length);
      if (call === undefined) this.unread(src, "code that starts a program whose name is not written out", where);
      else if (typeof call === "string") this.script(call, here, depth + 1);
      else {
        const row = call.map((v) => ({ v, raw: v, open: v.includes(UNKNOWN) }));
        this.words(row, src, here, depth, false);
      }
    }
  }

  // ── files written, then run ────────────────────────────────────────────────

  private ran(p: Part): void {
    this.executed.add(p.v);
    this.executed.add(plainNames(p.raw.replace(/["']/g, "")));
  }

  private runsFile(run: Run, p: Part | undefined): void {
    if (!p) return;
    run.runsFile = p.v;
    this.ran(p);
  }

  private writesFiles(args: Part[], where: Where): void {
    const words = args.map((p) => `'${p.v}'`);
    this.writers.push({ text: words.join(" "), where });
  }

  /** Adds a text to what the call writes into a file. `complete` is false when the text itself is not in the call. */
  private write(path: string, text: string, complete: boolean, where: Where, depth: number): void {
    if (path.startsWith("/dev/")) return;
    const file = this.written.get(path) ?? { path, texts: [], unknown: [], where, depth };
    const texts = complete ? file.texts : file.unknown;
    if (!texts.includes(text)) texts.push(text);
    this.written.set(path, file);
  }

  /** Every file that receives a command's output or that `tee` names, with the text when the call holds it. */
  private collectWrites({ commands, heredocs, outputs }: LexResult, outside: string, where: Where, depth: number): void {
    const texts: (string | undefined)[] = [];
    const save = (target: Word, text: string | undefined): void => {
      for (const p of this.expand(target)) {
        const path = p.open ? plainNames(p.raw.replace(/["']/g, "")) : p.v;
        this.write(path, text ?? outside, text !== undefined, where, depth);
      }
    };
    for (const [i, words] of commands.entries()) {
      const k = skipAssignmentsAndWrappers(words);
      const prog = k < 0 ? "" : programOf(this.expand(words[k])[0].v);
      const args = words.slice(k + 1);
      const stored = heredocs.filter((h) => h.commandWords === words).map((h) => h.body);
      let text = prog === "echo" || prog === "printf" ? this.printed(prog, args) : undefined;
      if ((prog === "cat" || prog === "tee") && stored.length > 0) text = stored.join("\n");
      else if (prog === "tee") text = texts[i - 1]; // what stands before the pipe
      texts.push(text);
      if (prog === "tee") for (const w of args) if (!w.value.startsWith("-")) save(w, text);
      for (const w of outputs.get(words) ?? []) save(w, text);
    }
    // `{ …; } > file` closes with a word of its own above; `(…) > file` has no command at all.
    for (const [words, targets] of outputs) if (words.length === 0) for (const w of targets) save(w, undefined);
  }

  /** What echo or printf prints, or undefined when its format does more than print the arguments. */
  private printed(prog: string, args: Word[]): string | undefined {
    const values = args.map((w) => this.expand(w)[0].v);
    if (prog === "echo") return values.filter((v, i) => i > 0 || !/^-[neE]+$/.test(v)).join(" ").replaceAll("\\n", "\n");
    const [format = "", ...rest] = values;
    if (!format.includes("%")) return format.replaceAll("\\n", "\n");
    return /^(?:%s|\\n|\s)*$/.test(format) ? rest.join("\n") : undefined;
  }

  /** A copy, a move or a link gives the text another name; what is written through a link lands at its target. */
  private passOnNames(): void {
    for (const { from, to, link } of this.copies) {
      for (const [a, b] of link ? [[from, to], [to, from]] : [[from, to]]) {
        const target = b.endsWith("/") ? b + basename(a) : b;
        for (const file of this.written.values()) {
          if (file.path === target || basename(file.path) !== basename(a)) continue;
          for (const text of file.texts) this.write(target, text, true, file.where, file.depth);
          for (const text of file.unknown) this.write(target, text, false, file.where, file.depth);
          break;
        }
      }
    }
  }

  private followWrittenFiles(): void {
    const done = new Set<string>();
    for (let round = 0; ; round++) {
      for (let i = 0; i < this.copies.length && i < 5; i++) this.passOnNames();
      if (this.runsProject) this.runProjectFiles();
      const names = new Set(Array.from(this.executed, (path) => basename(path)).filter(Boolean));
      const due = [...this.written.values()].filter((f) => names.has(basename(f.path)) && !done.has(`${f.texts.length} ${f.unknown.length} ${f.path}`));
      if (due.length === 0) break;
      if (round > MAX_DEPTH * 2) {
        this.unread(this.root, "files that write and run each other", []);
        return;
      }
      for (const file of due) {
        done.add(`${file.texts.length} ${file.unknown.length} ${file.path}`);
        this.runWritten(file);
      }
    }
    this.unfollowedFiles();
  }

  private runWritten({ path, texts, unknown, where, depth }: Written): void {
    const name = basename(path);
    const label = [...where, `the file \`${name}\`, which this call writes and runs`];
    const body = texts.join("\n");
    const language = languageOf(name, body);
    if (language) this.code(body, language, label, depth + 1);
    else this.script(body, label, depth + 1);
    for (const text of unknown) this.unread(text, "a file that a command writes and this call then runs", where);
  }

  /** A test runner or a task may run every code file the call has just written. */
  private runProjectFiles(): void {
    for (const { path, texts, where } of this.written.values()) {
      if (DOCUMENT.test(path) || !/\.\w+$/.test(path)) continue;
      const body = texts.join("\n");
      if (languageOf(path, body)) this.executed.add(path);
      else this.unread(body, "a file this call writes and a test or a task may run", where);
    }
  }

  /** Files that code writes, and a file that is run under a name nobody knows. */
  private unfollowedFiles(): void {
    const names = Array.from(this.executed, (path) => basename(path)).filter(Boolean);
    const written = new Set(Array.from(this.written.keys(), (path) => basename(path)));
    const unknownName = names.some((name) => /^\$\{?\w/.test(name) && !written.has(name));
    if (unknownName) {
      for (const { path, texts, where } of this.written.values()) {
        if (!DOCUMENT.test(path)) this.unread(texts.join("\n"), "a file this call writes, while it runs one whose name is unknown", where);
      }
    }
    for (const { text, where } of this.writers) {
      const files = Array.from(text.matchAll(/["'`]([^"'`\n]*\.[A-Za-z0-9]{1,5})["'`]/g), (m) => m[1]);
      const onlyDocuments = files.length > 0 && files.every((f) => DOCUMENT.test(f));
      const runsIt = names.some((name) => !isOpen(name) && text.includes(name));
      if (runsIt || ((unknownName || this.runsProject) && !onlyDocuments)) this.unread(text, "a file that a program writes and this call may then run", where);
    }
  }
}

/**
 * Finds the calls that start a program in Python or JavaScript code, also when the function was imported, taken out of
 * its module, wrapped or assigned under another name. The match ends with the opening bracket.
 */
export function programStarts(src: string, language: "python" | "javascript"): RegExp {
  const names: string[] = [];
  /** `run as go, PIPE` or `exec: go, spawn`: the names under which program-starting functions are known. */
  const taken = (list: string, starts: RegExp): void => {
    for (const item of list.replace(/[()\n]/g, " ").split(",")) {
      const [name, other] = item.trim().split(/\s+as\s+|\s*:\s*/);
      if (starts.test(name)) names.push(other ?? name);
    }
  };
  if (language === "python") {
    const starts = /^(?:run|call|Popen|check_\w+|getoutput|getstatusoutput|system|popen|exec\w+|spawn\w*|posix_spawn\w*)$/;
    for (const m of src.matchAll(/\bfrom\s+(?:subprocess|os|pty)\s+import\s+(\([^)]*\)|[^\n;]+)/g)) taken(m[1], starts);
    for (const m of src.matchAll(/\bimport\s+[^\n;]*?\b(subprocess|os)\s+as\s+(\w+)/g)) names.push(m[1] === "os" ? `${m[2]}\\.(?:system|popen|exec\\w*|spawn\\w*)` : `${m[2]}\\.\\w+`);
  } else if (/\bchild_process\b/.test(src)) {
    const starts = /^(?:exec|spawn|fork)\w*$/;
    for (const m of src.matchAll(/\{([^{}]*)\}\s*(?:from\s*|=\s*(?:await\s+)?(?:require|import)\s*\(\s*)["'](?:node:)?child_process/g)) taken(m[1], starts);
  }
  if (language === "javascript") {
    const assigned = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:(?:[\w.]+\.)?promisify\s*\(\s*)?(?:[\w.]+\.)?(\w+)\s*\)?\s*(?:[;\n]|$)/g;
    for (const m of src.matchAll(assigned)) if (/^(?:exec|execFile|spawn|fork)(?:Sync)?$/.test(m[2]) || names.includes(m[2])) names.push(m[1]);
  }
  const base = language === "python" ? PYTHON_STARTS : /\bchild_process\b/.test(src) ? NODE_STARTS : JS_STARTS;
  const own = names.filter((n) => n && !/^\W/.test(n)).map((n) => `(?<![\\w.])${n}`);
  return new RegExp(`(?:${[base, ...own].join("|")})\\s*\\(`, "g");
}

/**
 * The program and arguments of a call that starts one, read from the text after its opening bracket. A list gives
 * words; one string instead of a list is a shell command line. Undefined: the program is not written out. An argument
 * that is not written out becomes UNKNOWN.
 */
function readCall(src: string, start: number): string[] | string | undefined {
  const literal = /([fFrRbBuU]{0,2})("""|'''|"|'|`)/y;
  const name = /[\w.]+/y;
  const words: string[] = [];
  let piece: string | undefined;
  let list = false;
  let depth = 0;
  let i = start;
  const unknown = (): void => void (piece = `${piece ?? ""}${UNKNOWN}`);
  while (i < src.length) {
    literal.lastIndex = i;
    name.lastIndex = i;
    const quoted = src.match(literal);
    if (quoted) {
      const [all, prefix, quote] = quoted;
      let text = "";
      i += all.length;
      while (i < src.length && !src.startsWith(quote, i)) {
        if (src[i] === "\\") i++;
        text += src[i++] ?? "";
      }
      i += quote.length;
      if (depth === 0) piece = (piece ?? "") + (quote === "`" || /f/i.test(prefix) ? text.replace(/\$?\{[^}]*\}/g, UNKNOWN) : text);
      continue;
    }
    const word = src.match(name)?.[0];
    if (word) {
      i += word.length;
      if (depth > 0) continue;
      if (word === "sys.executable") piece = "python3";
      else unknown();
      continue;
    }
    const c = src[i++];
    if (c === "[" && depth === 0 && piece === undefined && !list) list = true;
    else if ("([{".includes(c)) {
      if (depth === 0) unknown();
      depth++;
    } else if (")]}".includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (c === "," && depth === 0) {
      if (piece !== undefined) words.push(piece);
      piece = undefined;
      if (!list && !/^\s*\[/.test(src.slice(i, i + 50))) break;
    }
  }
  if (piece !== undefined) words.push(piece);
  if (words.length === 0 || words[0].startsWith(UNKNOWN)) return undefined;
  return list ? words : words[0];
}
