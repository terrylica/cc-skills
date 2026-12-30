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
import { extractHeredocs } from "./lib/shell-arg-extractor.ts";
import { basename as programName, skipAssignmentsAndWrappers } from "./lib/shell-command-invocation-walker.ts";
import { lexShellCommands } from "./lib/shell-command-quote-aware-static-lexer.ts";

const MARKER = { markerNameTokenIncludingSuffix: "PROCESS-STORM-OK", caseSensitivityMode: "CASE_INSENSITIVE" };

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

function selfCopy(text) {
  for (const m of text.matchAll(FUNCTION)) {
    if (startsItselfTwice(m[3], escapeRegExp(m[1] ?? m[2]))) return [finding("self_copy", m[0])];
  }
  return startsItselfTwice(text, "\\$\\{?0\\}?") ? [finding("self_copy", "$0 starts itself twice")] : [];
}

// ── endless_background ───────────────────────────────────────────────────────

const ENDLESS_SHELL = /\b(?:while\s+(?:true|:|\[\s+1\s+\]|\(\(\s*1\s*\)\))|until\s+false|for\s*\(\(\s*;\s*;\s*\)\))\s*(?:;\s*|\n\s*)do\b/g;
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
const SCRIPT_RUNS_GH = /(?:^|[\n;&|(`{!]|\b(?:then|do|else|exec|if|while)\s)\s*(?:[\w./~-]*\/)?gh\s+[a-z]/;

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
const WRITES_ZSHENV = /(?:>>?|\btee\b(?:\s+-\w+)*)\s*["']?[^\s"'|;&<>]*zshenv\b|\bsed\s+-i[\s\S]*zshenv\b/;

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

const judgeShellText = (text) => [...selfCopy(text), ...endlessShellLoop(text), ...credentialSetting(text)];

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
  if (isHelper && SCRIPT_RUNS_GH.test(code)) findings.push(finding("credential_helper", name));
  if (/zshenv(?:\.tmpl)?$/.test(name) && FULL_ACTIVATION.test(code)) findings.push(finding("shell_start", name));
  if (isHelper || SHELL_FILE.test(name) || SHELL_FIRST_LINE.test(content) || SHELL_FIRST_LINE.test(firstLine)) findings.push(...judgeShellText(code));
  return once(findings);
}

// ── commands ─────────────────────────────────────────────────────────────────

/** Programs whose heredoc is stored or sent, never run. */
const STORES_INPUT = new Set(["cat", "tee", "git", "gh", "orca"]);
const RUNS_TEXT = /^(?:(?:ba|z|k|da)?sh|eval|source|\.|xargs)$/;

/** Arguments that are a message or a search pattern: `git commit -m`, `gh … --body`, `grep '…'`. */
function carriesText(program, args) {
  if (program === "git") return args.some((a) => /^(?:commit|tag|notes)$/.test(a.value));
  return /^(?:gh|orca|[ef]?grep|rg)$/.test(program);
}

/**
 * The part of a command that may run, and the files it writes with heredocs. Deliberately careful: whenever the call
 * could run a stored text (a shell, `eval`, a program given by path or variable) or cannot be read, everything counts.
 * The shared reader (lib/what-really-runs.ts) replaces this once the guard moves to it.
 */
function readCommand(command) {
  const { commands, heredocs, incomplete } = lexShellCommands(command);
  if (incomplete) return { text: command, files: [] };
  const calls = commands.flatMap((words) => {
    const at = skipAssignmentsAndWrappers(words);
    return at < 0 ? [] : [{ word: words[at].value, program: programName(words[at].value), args: words.slice(at + 1) }];
  });
  const mayRunText = calls.some((c) => RUNS_TEXT.test(c.program) || /[/$`]/.test(c.word));
  let text = command;
  const files = [];
  for (const { body, redirectTarget } of extractHeredocs(command)) {
    const words = heredocs.find((h) => h.body === body)?.commandWords ?? [];
    const at = skipAssignmentsAndWrappers(words);
    const program = at < 0 ? "" : programName(words[at].value);
    const start = command.indexOf(body);
    const opening = command.slice(command.lastIndexOf("\n", start - 2) + 1, Math.max(start, 0));
    if (!body || !STORES_INPUT.has(program) || opening.includes("|")) continue;
    const target = redirectTarget ?? (program === "tee" ? words.slice(at + 1).find((w) => !w.value.startsWith("-"))?.value : undefined);
    if (target) {
      const later = command.slice(start + body.length);
      files.push({ path: target, body, runs: mayRunText && later.includes(basename(target)) });
    }
    text = text.replace(body, () => "");
  }
  // `echo '…' > file` and `echo '…' | program` hand the text on, so it stays.
  const handsOn = /[>|]/.test(text);
  if (!mayRunText) {
    for (const { program, args } of calls) {
      if (!carriesText(program, args) && !(/^(?:echo|printf)$/.test(program) && !handsOn)) continue;
      for (const word of args) if (/\s/.test(word.value)) text = text.replace(word.raw, () => "''");
    }
  }
  return { text, files };
}

/**
 * @param {string} command
 * @returns {StormFinding[]}
 */
export function judgeCommand(command) {
  if (hasFileWideEscapeHatchMarkerInContent(command, MARKER)) return [];
  const { text, files } = readCommand(command);
  const findings = judgeShellText(text);
  if (WRITES_ZSHENV.test(text) && FULL_ACTIVATION.test(text)) findings.push(finding("shell_start", text.match(WRITES_ZSHENV)[0]));
  for (const file of files) findings.push(...judgeFile(file.path, file.body, file.runs ? "#!/bin/sh" : ""));
  return once(findings);
}

/** The refusal text for the agent. */
export function formatFindings(findings) {
  return [
    "[PROCESS STORM GUARD] Blocked: this can start programs without end and freeze the computer.",
    "",
    ...findings.flatMap((f) => [`  - ${f.form}: '${f.match}'`, `    ${f.why}`]),
    "",
    "Text that only names such a form should not be refused; if this is one, report it instead of using the escape.",
    "A deliberate, bounded case: add the comment `# PROCESS-STORM-OK: <reason>`.",
  ].join("\n");
}
