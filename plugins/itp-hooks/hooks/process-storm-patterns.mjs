#!/usr/bin/env bun
/**
 * The forms the process storm guard refuses. Pure: text in, findings out, nothing is run.
 *
 * Since 2026-12-30 (owner decision) only forms that can really
 * freeze a computer count. In the week before, the wider list was right in 1 of 51 refusals: it refused single
 * subprocess calls, text searches written `.exec(`, ordinary loops, documents and messages. What went and why, and
 * the incident behind each kept form: ../docs/process-storm-guard.md.
 *
 * Judged: a Bash command, a shell file, and JavaScript or TypeScript that really starts programs. Not judged:
 * documents, other languages, text a command only stores or sends.
 */

import { basename } from "node:path";
import { hasFileWideEscapeHatchMarkerInContent } from "./lib/escape-hatch-marker-detection-iter107.ts";
import { basename as programName, skipAssignmentsAndWrappers } from "./lib/shell-command-invocation-walker.ts";
import { lexShellCommands } from "./lib/shell-command-quote-aware-static-lexer.ts";

const MARKER = {
  markerNameTokenIncludingSuffix: "PROCESS-STORM-OK",
  caseSensitivityMode: "CASE_INSENSITIVE",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

/** Why each form is refused. Shown in the message. */
export const FORMS = {
  self_copy: "a program that copies itself without end fills the process table until the computer hangs",
  endless_background: "an endless loop starts programs in the background and never waits for them; add `wait`, or a sleep of a second or more",
  credential_helper: "gh asks git for credentials and git asks this helper, without end (froze the Mac on 2026-01-12); print a token from the environment instead",
  shell_start: "full activation in .zshenv starts programs for every new shell, also for the ones it starts itself (2026-01-12); keep it in .zshrc, only shims belong in .zshenv",
};

/**
 * @typedef {object} StormFinding
 * @property {keyof typeof FORMS} form
 * @property {string} match The text that has the form, shortened.
 * @property {string} why
 */

const finding = (form, match) => ({ form, match: match.trim().replace(/\s+/g, " ").slice(0, 60), why: FORMS[form] });
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const withoutCommentLines = (s) => s.replace(/^\s*#.*$/gm, "");
const once = (findings) => findings.filter((f, i) => findings.findIndex((g) => g.form === f.form) === i);

/** A single `&` that sends a command to the background: not `&&`, `|&`, `>&2` or `&>`. */
const BACKGROUND = "(?<![&|<>\\\\])&(?![&>\\d-])";

// ── self_copy ────────────────────────────────────────────────────────────────

const FUNCTION = /(?:^|[\s;&|{('"`])(?:function\s+([\w:.-]+)\s*(?:\(\s*\))?|([\w:.-]+)\s*\(\s*\))\s*\{([^}]*)\}/g;

/** The text starts `name` twice in one go, the second time in the background. */
function startsItselfTwice(text, name) {
  const word = `["']?${name}["']?(?![\\w:.-])`;
  return new RegExp(`(?:^|[\\s;|&{(])${word}[^|;&{}]*[|&]\\s*${word}[^|;{}]*${BACKGROUND}`).test(text);
}

function selfCopy(shell) {
  const text = shell.replace(/\$\{([^{}]*)\}/g, "$$$1"); // the braces of "${@}" are not those of the function
  for (const m of text.matchAll(FUNCTION)) {
    if (startsItselfTwice(m[3], escapeRegExp(m[1] ?? m[2]))) return [finding("self_copy", m[0])];
  }
  return startsItselfTwice(text, "\\$0") ? [finding("self_copy", "$0 starts itself twice")] : [];
}

// ── endless_background ───────────────────────────────────────────────────────

const ENDLESS_SHELL = /\b(?:while\s+(?:true|:|\[\s+1\s+\]|\(\(\s*1\s*\)\))|until\s+(?:false|!\s+(?:true|:)|\(\(\s*0\s*\)\)|\[\s+(?:1\s+(?:=|==|-eq)\s+0|0\s+(?:=|==|-eq)\s+1)\s+\])|for\s*\(\(\s*;\s*;\s*\)\))\s*(?:;\s*|\n\s*)do\b/g;
const SENDS_TO_BACKGROUND = new RegExp(`${BACKGROUND}(?=\\s|;|\\)|$)`);

/** The loop body that starts at `from`: up to the `done` that closes it. */
function loopBody(text, from) {
  let depth = 1;
  for (const m of text.slice(from).matchAll(/\b(?:do|done)\b/g)) {
    depth += m[0] === "do" ? 1 : -1;
    if (depth === 0) return text.slice(from, from + m.index);
  }
  return text.slice(from);
}

/** `wait`, or a sleep of a second or more that is not itself in the background. */
const pauses = (body) =>
  /\bwait\b/.test(body) ||
  Array.from(body.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)(?![\w.]|\s*&(?!&))/g)).some((m) => m[2] === "m" || m[2] === "h" || m[2] === "d" || Number(m[1]) >= 1);

function endlessShellLoop(text) {
  for (const m of text.matchAll(ENDLESS_SHELL)) {
    const body = loopBody(text, m.index + m[0].length)
      .replace(/(^|\s)#[^\n]*/g, "$1")
      .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
    if (SENDS_TO_BACKGROUND.test(body) && !pauses(body)) return [finding("endless_background", `${m[0]}${body}`)];
  }
  return [];
}

// ── credential_helper ────────────────────────────────────────────────────────

const HELPER_SETTING = /(?:\bcredential\.(?:\S*?\.)?helper\b["']?\s*[,=]?|\bGIT_ASKPASS\s*=)\s*/g;
/** `gh auth git-credential` as the whole helper is GitHub's own setup and does not ask back. */
const VALUE_RUNS_GH = /(?:^|[\s!;&|(`{])(?:[\w./~-]*\/)?gh\s+(?!auth\s+git-credential\b)[a-z]/;
/** gh where a shell script runs a command. */
const SCRIPT_RUNS_GH = /(?:^|[\n;&|(`{!]|\b(?:then|do|else|exec|if|while)\s)\s*(?:\w+=\S*\s+)*(?:[\w./~-]*\/)?gh\s+[a-z]/;

function settingValue(rest) {
  const quoted = rest.match(/^"((?:\\.|[^"\\])*)"|^'([^']*)'/);
  return quoted ? (quoted[1] ?? quoted[2]) : (rest.match(/^[^\n"';&|]*/)?.[0] ?? "");
}

function credentialSetting(text) {
  for (const m of text.matchAll(HELPER_SETTING)) {
    const value = settingValue(text.slice(m.index + m[0].length));
    if (VALUE_RUNS_GH.test(value)) return [finding("credential_helper", `${m[0]}${value}`)];
  }
  return [];
}

// ── shell_start ──────────────────────────────────────────────────────────────

const FULL_ACTIVATION = /\b(?:mise|proto)\s+activate\b(?![^\n]*--shims)/;
/** Changed in place, by code, or through `>&`. What a command plainly writes into the file is judged as that file. */
const EDITS_ZSHENV = /(?:\bsed\s+-i|>&|\bopen\s*\(|\bwrite)[\s\S]*zshenv(?![\w.-])|zshenv(?![\w.-])[\s\S]*\bwrite/;

// ── JavaScript and TypeScript ────────────────────────────────────────────────

const STARTS_PROGRAMS = /\bchild_process\b|\bBun\.(?:spawn|\$)/;
const ENDLESS_JS = /\bwhile\s*\(\s*(?:true|1|!0)\s*\)|\bfor\s*\(\s*;\s*;\s*\)/g;
const CHILD_PROCESS_NAME = /(\w+)\s*=\s*require\(\s*["'](?:node:)?child_process|import\s+(?:\*\s+as\s+)?(\w+)\s+from\s+["'](?:node:)?child_process/g;

/** Calls that start a program and do not wait. A regular expression's `.exec(` is not one of them. */
function startPattern(content) {
  const names = Array.from(content.matchAll(CHILD_PROCESS_NAME), (m) => m[1] ?? m[2]);
  const owner = ["child_process", ...names].map(escapeRegExp).join("|");
  const calls = [`\\bBun\\.spawn\\s*\\(`, `\\b(?:${owner})\\.(?:spawn|fork|exec|execFile)\\s*\\(`];
  if (/\bchild_process\b/.test(content)) calls.push(`(?<![\\w.$])(?:spawn|fork|exec|execFile)\\s*\\(`);
  return new RegExp(calls.join("|"));
}

/** The statement or block that starts at `from`. */
function jsBody(text, from) {
  const rest = text.slice(from);
  if (!/^\s*\{/.test(rest)) return rest.slice(0, rest.indexOf(";") + 1 || undefined);
  let depth = 0;
  for (const m of rest.matchAll(/[{}]/g)) {
    depth += m[0] === "{" ? 1 : -1;
    if (depth === 0) return rest.slice(0, m.index + 1);
  }
  return rest;
}

/** The code without comments and without quoted text on one line; the name of an imported module stays. */
const withoutQuotedText = (content) =>
  content.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`/g, (part) =>
    /^["'](?:node:)?child_process["']$/.test(part) ? part : /^\/[/*]/.test(part) ? " " : '""',
  );

function judgeJavaScript(file) {
  const content = withoutQuotedText(file);
  if (!STARTS_PROGRAMS.test(content)) return [];
  const start = startPattern(content);
  for (const m of content.matchAll(ENDLESS_JS)) {
    const body = jsBody(content, m.index + m[0].length);
    if (start.test(body) && !/\bawait\b/.test(body)) return [finding("endless_background", `${m[0]}${body}`), ...credentialSetting(file)];
  }
  return credentialSetting(file);
}

// ── files ────────────────────────────────────────────────────────────────────

const JS_FILE = /\.[mc]?[jt]sx?$/;
const SHELL_FILE = /\.(?:sh|bash|zsh|ksh|command)(?:\.tmpl)?$|^(?:\w+_)*(?:dot_|\.)(?:bashrc|bash_profile|bash_login|zshrc|zshenv|zprofile|zlogin|profile)(?:\.tmpl)?$/;
const SHELL_FIRST_LINE = /^#!.*\b(?:ba|z|k|da)?sh\b/;

/**
 * @param {string} path
 * @param {string} content The new text: the whole file, or the new part of an edit.
 * @param {string} [firstLine] The first line on disk, for an edit of a file without an extension.
 * @returns {StormFinding[]}
 */
export function judgeFile(path, content, firstLine = "") {
  if (hasFileWideEscapeHatchMarkerInContent(content, MARKER)) return [];
  const name = basename(path);
  if (JS_FILE.test(name)) return judgeJavaScript(content);
  const code = withoutCommentLines(content);
  const findings = [];
  const isHelper = /^(?:\w+_)?git-credential-/.test(name);
  if (isHelper && SCRIPT_RUNS_GH.test(readShell(code).text)) findings.push(finding("credential_helper", name));
  if (/zshenv(?:\.tmpl)?$/.test(name) && FULL_ACTIVATION.test(code)) findings.push(finding("shell_start", name));
  if (isHelper || SHELL_FILE.test(name) || SHELL_FIRST_LINE.test(content) || SHELL_FIRST_LINE.test(firstLine)) findings.push(...judgeShellText(code));
  return once(findings);
}

// ── commands ─────────────────────────────────────────────────────────────────

/** Programs whose heredoc is stored or sent, never run. */
const STORES_INPUT = new Set(["cat", "tee", "git", "gh", "orca"]);
/** Programs whose words are a message, a search pattern or a command for another machine: they never run here. */
const carriesText = (program, args) => /^(?:gh|orca|ssh|[ef]?grep|rg)$/.test(program) || (program === "git" && args.some((a) => /^(?:commit|tag|notes)$/.test(a.value)));
const PRINTS = /^(?:echo|printf)$/;
/** Nothing takes what is printed: the command ends right behind the word. */
const ENDS = /^[ \t]*(?:$|[\n;]|&&|\|\|)/;

const programAt = (words) => {
  const at = skipAssignmentsAndWrappers(words);
  return { program: at < 0 ? "" : programName(words[at].value), args: at < 0 ? [] : words.slice(at + 1) };
};

/**
 * The part of a shell text that may run, and the files it writes. Deliberately careful: a text stays in unless it is
 * certain that it is only stored, sent or printed, and a text that cannot be read to the end stays in whole.
 */
function readShell(source) {
  const { commands, heredocs, incomplete, outputs } = lexShellCommands(source);
  if (incomplete) return { text: source, files: [] };
  let text = source;
  const files = [];
  const drop = (part, by) => void (text = text.replace(part, () => by));
  /** Holds at every place where the part stands: the same text can be printed once and run once. */
  const known = new Map();
  const everywhere = (part, holds) => {
    if (!known.has(part)) {
      let all = true;
      for (let at = source.indexOf(part); all && at >= 0; at = source.indexOf(part, at + part.length)) all = holds(source.slice(Math.max(0, at - 2000), at), source.slice(at + part.length, at + part.length + 200));
      known.set(part, all);
    }
    return known.get(part);
  };
  // `>& file` writes the file too; the splitter gives its name as an argument.
  const both = Array.from(source.matchAll(/>&\s*["']?([^\s"'\d&;|<>-][^\s"'&;|<>]*)/g), (m) => m[1]);
  let before; // what the command in front printed, for `echo … | tee file`
  for (const words of commands) {
    const { program, args } = programAt(words);
    const stored = heredocs.filter((h) => h.commandWords === words).map((h) => h.body);
    const targets = [...(outputs.get(words) ?? []), ...args.filter((w) => both.includes(w.value) || (program === "tee" && !w.value.startsWith("-")))].map((w) => w.value);
    const printed = stored.length > 0 ? stored.join("\n") : PRINTS.test(program) ? args.map((w) => w.value).join("\n") : program === "tee" ? before : undefined;
    for (const path of targets) if (printed !== undefined) files.push({ path, body: printed });
    before = printed;
    // A heredoc behind `cat <<E |` goes to the next program, so it stays.
    for (const body of stored) {
      if (body && STORES_INPUT.has(program) && everywhere(`\n${body}`, (front) => !front.slice(front.lastIndexOf("\n") + 1).includes("|"))) drop(body, "");
    }
    for (const { value, raw } of args) {
      if (!/\s/.test(value) || (/\$\(|`/.test(raw) && !/^'[^']*'$/.test(raw))) continue;
      if (carriesText(program, args) || (PRINTS.test(program) && (targets.length > 0 || everywhere(raw, (_front, rest) => ENDS.test(rest))))) drop(raw, "''");
    }
  }
  // `cp`, `mv` and `ln` give a file that was just written another name.
  for (const { program, args } of commands.map(programAt)) {
    if (!/^(?:cp|mv|ln|install)$/.test(program)) continue;
    const plain = args.map((w) => w.value).filter((v) => !v.startsWith("-"));
    for (const { body } of files.filter((f) => plain.slice(0, -1).includes(f.path))) files.push({ path: plain.at(-1), body });
  }
  // A file that this text also starts is a shell file, whatever its name.
  const started = (path) => commands.some((words) => {
    const { args } = programAt(words);
    const [word] = words.slice(words.length - args.length - 1);
    return word?.value === path || (/^(?:(?:ba|z|k|da)?sh|source|\.)$/.test(programName(word?.value ?? "")) && args.some((w) => w.value === path));
  });
  return { text, files: files.map((f) => ({ ...f, runs: started(f.path) })) };
}

function judgeShellText(source) {
  const { text, files } = readShell(source);
  const findings = [...selfCopy(text), ...endlessShellLoop(text), ...credentialSetting(text)];
  if (EDITS_ZSHENV.test(text) && FULL_ACTIVATION.test(text)) findings.push(finding("shell_start", text.match(EDITS_ZSHENV)[0]));
  for (const file of files) findings.push(...judgeFile(file.path, file.body, file.runs ? "#!/bin/sh" : ""));
  return findings;
}

/**
 * @param {string} command
 * @returns {StormFinding[]}
 */
export function judgeCommand(command) {
  return hasFileWideEscapeHatchMarkerInContent(command, MARKER) ? [] : once(judgeShellText(command));
}

/** The refusal text for the agent. */
export function formatFindings(findings) {
  return [
    "[PROCESS STORM GUARD] Blocked: this can start programs without end and freeze the computer.",
    "",
    ...findings.flatMap((f) => [`  - ${f.form}: '${f.match}'`, `    ${f.why}`]),
    "",
    "Text that only names such a form should not be refused; if this is one, report it instead of using the escape.",
    "A deliberate, bounded case: add the comment `# PROCESS-STORM-OK: <reason of 10 characters or more>`.",
  ].join("\n");
}
