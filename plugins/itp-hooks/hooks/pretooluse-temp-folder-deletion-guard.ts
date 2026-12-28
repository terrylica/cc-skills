#!/usr/bin/env bun
/**
 * PreToolUse hook: temporary-folder deletion guard.
 *
 * Refuses a delete that would remove or empty a WHOLE temporary folder (`/tmp`, `/var/tmp`, `$TMPDIR`,
 * the per-user folder of macOS) or a folder above one. Named items inside them pass. It guards against
 * accidents and is not a security boundary: what it cannot work out, it allows.
 *
 * What it catches and what it knowingly misses: docs/cwd-deletion-guard.md § Temporary folders.
 */

import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
// @ts-expect-error — .mjs without type declarations
import { operandsOf as untypedOperandsOf, operandText as untypedOperandText } from "./cwd-deletion-patterns.mjs";
import { basename, skipAssignmentsAndWrappers, walkShellInvocations, type Word } from "./lib/shell-command-invocation-walker.ts";
import { lexShellCommands } from "./lib/shell-command-quote-aware-static-lexer.ts";
import { allow, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const operandsOf: (args: string[]) => string[] = untypedOperandsOf;
const operandText: (word: Word) => string = untypedOperandText;

const DELETERS = new Set(["rm", "rmdir", "unlink"]);
const DELETE_WORDS = /\b(?:rm|rmdir|unlink|find)\b/;
const SHELL = /^(?:ba|z|da|k)?sh$/;
const DECLARATION = /^(?:export|declare|typeset|local|readonly)$/;
const GLOB = /[*?[]/;
const UNKNOWN = "$(…)";
const SUBSHELL_START = ":subshell-start";
const SUBSHELL_END = ":subshell-end";
const MAX_BRACE_WORDS = 64;

export interface TempFolderEnvironment {
  /** The value of `$TMPDIR`; empty when unset. */
  readonly tmpdir: string;
  readonly home: string;
  /** Every temporary folder to protect. Called only once a delete has been found. */
  readonly folders: () => string[];
}

/** What a file lookup returns, or `fallback` when the path is missing or not ours to read. */
function lookup<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

const listFolder = (dir: string): string[] => lookup(() => readdirSync(dir).map((name) => join(dir, name)), []);

/** The macOS per-user temporary folder, found by owner because `$TMPDIR` may point elsewhere. */
function perUserFolders(): string[] {
  const uid = process.getuid?.();
  const candidates = listFolder("/var/folders").flatMap(listFolder).map((dir) => join(dir, "T"));
  return candidates.filter((dir) => lookup(() => statSync(dir).uid === uid, false));
}

/** Which file a path is, whatever it is called. */
function identity(path: string, stat: (path: string) => { dev: number; ino: number }): string[] {
  return lookup(() => {
    const { dev, ino } = stat(path);
    return [`${dev}:${ino}`];
  }, []);
}

function liveEnvironment(): TempFolderEnvironment {
  const tmpdir = process.env.TMPDIR ?? "";
  return {
    tmpdir,
    home: process.env.HOME || homedir(),
    folders: () => ["/tmp", "/var/tmp", ...(isAbsolute(tmpdir) ? [tmpdir] : []), ...perUserFolders()],
  };
}

/** No literal part: `*`, `.*`, `.[!.]*`, `..?*`. */
const hasNoLiteral = (segment: string): boolean => /^[*?.]*$/.test(segment.replace(/\[[^\]]*\]+/g, ""));

function globMatches(pattern: string, name: string): boolean {
  if (!GLOB.test(pattern)) return pattern === name;
  const source = pattern
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\*+/g, ".*")
    .replace(/\?/g, ".")
    .replace(/\[(?:!|\\\^)/g, "[^");
  try {
    return new RegExp(`^${source}$`).test(name);
  } catch {
    return false; // an unclosed bracket
  }
}

function expandBraces(text: string): string[] {
  const done: string[] = [];
  const queue = [text];
  while (queue.length > 0 && queue.length + done.length <= MAX_BRACE_WORDS) {
    const word = queue.shift() as string;
    const m = word.match(/^([\s\S]*?)\{([^{}]*,[^{}]*)\}([\s\S]*)$/);
    if (m === null) done.push(word);
    else queue.push(...m[2].split(",").map((part) => m[1] + part + m[3]));
  }
  return [...done, ...queue];
}

/** The path a word names, or null when the text alone does not say. `dir` is null when unknown. */
function expand(text: string, dir: string | null, env: TempFolderEnvironment, vars: ReadonlyMap<string, string>): string | null {
  const lookUpVariable = (name: string): string | null => {
    const assigned = vars.get(name);
    // Without the name itself, so `TMPDIR=${TMPDIR:-/tmp}` reads the outer value and always ends.
    if (assigned !== undefined) return expand(assigned, dir, env, new Map([...vars].filter(([n]) => n !== name)));
    if (name === "TMPDIR") return env.tmpdir;
    if (name === "HOME") return env.home;
    return name === "PWD" ? dir : null;
  };
  const expanded = text
    .replace(/^~(?=\/|$)/, () => env.home)
    .replace(/\$\(pwd\)|`pwd`/g, (whole) => dir ?? whole)
    .replace(
      /\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(%%?)\/|:?([-?])([^{}]*))?\})/g,
      (whole, bare, braced, strip, operator, fallback) => {
        const value = lookUpVariable(bare ?? braced);
        if (value === null) return whole;
        if (value === "" && operator === "-") return fallback;
        return strip ? value.replace(/\/$/, "") : value;
      },
    );
  return /[$`]/.test(expanded) ? null : expanded;
}

/** Record assignments. A name given two different values is unknown: which one holds is not tracked. */
function assign(words: Word[], vars: Map<string, string>): void {
  for (const word of words) {
    const m = operandText(word).match(/^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/);
    if (m) vars.set(m[1], m[2] || (vars.has(m[1]) && vars.get(m[1]) !== m[3]) ? UNKNOWN : m[3]);
  }
}

/** Assignment-only commands (the walker does not visit them), in a script and the heredocs it feeds a shell. */
function assignFromScript(script: string, vars: Map<string, string>): void {
  const { commands, heredocs } = lexShellCommands(script);
  for (const words of commands) if (words.every((w) => /^[A-Za-z_]\w*\+?=/.test(w.value))) assign(words, vars);
  for (const h of heredocs) if (h.commandWords.some((w) => SHELL.test(basename(w.value)))) assignFromScript(h.body, vars);
}

/** Whether a path or glob covers a whole temporary folder; keeps its file lookups for one command. */
function createCoverageCheck(env: TempFolderEnvironment): (path: string) => boolean {
  let names: string[] | undefined;
  const seen = new Map<string, string[]>();
  const folderIdentities = (path: string): string[] => {
    const ids = seen.get(path) ?? [...identity(path, lstatSync), ...identity(path, statSync)];
    seen.set(path, ids);
    return ids;
  };

  return (path) => {
    const segments = path.split("/");
    const firstGlob = segments.findIndex((s) => GLOB.test(s));
    // Not normalised: the kernel follows a link before a `..`, `resolve` does not. Both are compared.
    const literal = firstGlob === -1 ? path : `${segments.slice(0, firstGlob).join("/")}/`;
    const globbed =
      firstGlob === -1 ? [] : normalize(segments.slice(firstGlob).join("/")).split("/").filter((s) => s !== "" && s !== ".");
    // A link named without a trailing slash is deleted itself, not its target: hence lstat.
    const ids = identity(literal, lstatSync);

    names ??= [...new Set(env.folders().flatMap((f) => [resolve(f), lookup(() => realpathSync(f), resolve(f))]))];
    return names.some((name) => {
      const parts = name.split("/").filter(Boolean);
      // Is `literal` the folder or one above it, and does the glob part then reach the folder?
      return Array.from({ length: parts.length + 1 }, (_, depth) => depth).some((depth) => {
        const below = parts.slice(depth);
        if (!globbed.every((g, i) => (i < below.length ? globMatches(g, below[i]) : hasNoLiteral(g)))) return false;
        const folder = `/${parts.slice(0, depth).join("/")}`;
        return resolve(literal) === folder || folderIdentities(folder).some((id) => ids.includes(id));
      });
    });
  };
}

/** The start folders of a `find` that deletes without selecting by name, else none. */
function findTargets(args: Word[], isWholePath: (text: string) => boolean): string[] {
  const texts = args.map(operandText);
  if (!texts.some((t) => /^-(?:delete|(?:exec|ok)(?:dir)?)$/.test(t))) return [];
  let i = 0;
  while (/^-[HLPEXdsx]+$/.test(texts[i] ?? "")) i++;
  const starts: string[] = [];
  while (i < texts.length && !/^[-(!]/.test(texts[i])) starts.push(texts[i++]);

  // One entry per open parenthesis: does the current alternative select by name, and did all before it?
  const open = [{ named: false, allNamed: true, negated: false }];
  let negated = false; // `!` covers the next test or group
  let deletes = false;
  for (; i < texts.length; i++) {
    const t = texts[i];
    const current = open[open.length - 1];
    if (t === "!" || t === "-not") {
      negated = true;
      continue;
    }
    if (t === "(") open.push({ named: false, allNamed: true, negated });
    else if (t === ")" && open.length > 1) {
      open.pop();
      open[open.length - 1].named ||= current.named && current.allNamed && !current.negated;
    } else if (t === "-o" || t === "-or" || t === ",") {
      current.allNamed &&= current.named;
      current.named = false;
    } else if (t === "-delete") deletes ||= !open.some((group) => group.named);
    else if (/^-(?:exec|ok)(?:dir)?$/.test(t)) {
      const program = skipAssignmentsAndWrappers(args.slice(i + 1));
      if (program !== -1 && DELETERS.has(basename(texts[i + 1 + program]))) deletes ||= !open.some((group) => group.named);
      while (i < texts.length && texts[i] !== ";" && texts[i] !== "+") i++;
    } else if (/^-(?:i?name|i?path|i?wholename|i?regex|samefile|inum)$/.test(t)) {
      const pattern = texts[++i] ?? "";
      const isFileName = /^-(?:i?name|inum)$/.test(t); // the others hold a path
      current.named ||= !negated && !pattern.split("/").every(hasNoLiteral) && (isFileName || !isWholePath(pattern));
    }
    negated = false;
  }
  if (!deletes) return [];
  return starts.length > 0 ? starts : ["."];
}

/** The operand of `command` that would delete a whole temporary folder, or null. Runs nothing. */
export function detectTempFolderDeletion(
  command: string,
  cwd: string | null,
  env: TempFolderEnvironment = liveEnvironment(),
): string | null {
  if (!DELETE_WORDS.test(command)) return null;
  // The walker does not say where a subshell ends, so each parenthesis gets a marker command for it to
  // visit. In quoted text a marker is only more text; the parentheses of `find` and `$(pwd)` stay.
  const script = command.replace(/\\.|(['"])[()]\1|\$\(pwd\)|[()]/g, (token) =>
    token === "(" ? `( ${SUBSHELL_START}; ` : token === ")" ? ` ; ${SUBSHELL_END} )` : token,
  );
  const vars = new Map<string, string>();
  assignFromScript(script, vars);
  const coversTempFolder = createCoverageCheck(env);
  let hit: string | null = null;
  // Where the current command runs, and what `cd -` returns to; null when unknown.
  let at: { dir: string | null; previous: string | null } = { dir: cwd, previous: null };
  let topLevel = at;
  const outer: (typeof at)[] = [];
  let remote = false;

  const absolute = (path: string | null): string | null => {
    if (!path) return null;
    if (isAbsolute(path)) return path;
    return at.dir === null ? null : `${at.dir}/${path}`;
  };
  const covers = (text: string): boolean =>
    expandBraces(expand(text, at.dir, env, vars) ?? "").some((word) => {
      const path = absolute(word);
      return path !== null && coversTempFolder(path);
    });

  walkShellInvocations(script, DELETE_WORDS, ({ program, programWord, args, context }) => {
    // A nested script is visited right after the command that holds it, so these two states end with
    // the next top-level command: its `cd`, and that it runs on another host.
    if (context === "command") {
      at = topLevel;
      remote = false;
    } else if (context === "ssh remote command") remote = true;
    if (hit !== null || remote) return;

    const texts = args.map(operandText);
    if (program === SUBSHELL_START) outer.push(at);
    else if (program === SUBSHELL_END) at = outer.pop() ?? at; // a `case` pattern closes one it never opened
    else if (program === "cd" || program === "pushd" || program === "popd") {
      const operand = operandsOf(texts)[0] ?? (program === "cd" ? "~" : UNKNOWN); // no folder stack
      const target = operand === "-" ? at.previous : absolute(expand(operand, at.dir, env, vars));
      at = { dir: target === null || GLOB.test(target) ? null : resolve(target), previous: at.dir };
    } else if (DECLARATION.test(program)) assign(args, vars);
    else if (programWord.value.includes("+=")) assign([programWord], vars);
    else if (SHELL.test(program)) {
      const flag = args.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
      if (flag !== -1 && args[flag + 1]) assignFromScript(args[flag + 1].value, vars);
    } else if (DELETERS.has(program)) hit = operandsOf(texts).find(covers) ?? null;
    else if (program === "find") hit = findTargets(args, covers).find(covers) ?? null;
    if (context === "command") topLevel = at;
  });
  return hit;
}

export function formatTempFolderDenial(target: string): string {
  return [
    "[TEMP FOLDER DELETION GUARD] Blocked: this command would delete a whole temporary folder, or everything in it.\n",
    `  Target: ${target}\n`,
    "Other programs and sessions keep files there. Delete only your own items, by name:\n",
    "  rm -rf /tmp/my-task-1234        one item",
    "  rm -rf /tmp/my-task-*           a glob with your own prefix",
    "  find /tmp -name 'my-task-*' -delete",
    '  d=$(mktemp -d); …; rm -rf "$d"  a folder made for the task',
  ].join("\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("TEMP-FOLDER-DELETION-GUARD");
  if (!input) return;
  const command = input.tool_input?.command;
  if (input.tool_name !== "Bash" || typeof command !== "string") return allow();
  const target = detectTempFolderDeletion(command, input.cwd || null);
  if (target === null) return allow();
  deny(formatTempFolderDenial(target));
}

// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((err) => {
  trackHookError("pretooluse-temp-folder-deletion-guard", err instanceof Error ? err.message : String(err));
  allow();
});
