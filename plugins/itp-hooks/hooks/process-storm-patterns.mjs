#!/usr/bin/env bun
/**
 * The forms the process storm guard refuses. Pure: text in, findings out, nothing is run.
 *
 * Since 2026-12-30 (owner decision) only forms that can really freeze a computer count. The guard searches the whole
 * text of a call or a file for signs and never works out what the text does: no variable, copy, link or pipe is
 * followed. So it also refuses text that only names a form. What went and why: ../docs/process-storm-guard.md.
 *
 * Every repetition in a pattern has a bound, so the time grows with the length of the text and not faster.
 */

import { hasFileWideEscapeHatchMarkerInContent } from "./lib/escape-hatch-marker-detection-iter107.ts";
import { plainShellCommands } from "./lib/plain-shell-commands.ts";

const MARKER = {
  markerNameTokenIncludingSuffix: "PROCESS-STORM-OK",
  caseSensitivityMode: "CASE_INSENSITIVE",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

/** Why each form is refused, and what to do instead. Shown in the message. */
export const FORMS = {
  self_copy: "a program that copies itself without end fills the process table until the computer hangs; start it once, or a fixed number of times",
  endless_background: "a loop starts programs and never waits for them; in a shell add `wait`, or a sleep of a second or more, as a command of its own inside the loop",
  credential_helper: "gh asks git for credentials and git asks this helper, without end (froze the Mac on 2026-01-12); print a token from the environment instead",
  shell_start: "full activation in .zshenv starts programs for every new shell, also for the ones it starts itself (2026-01-12); keep it in .zshrc, only shims belong in .zshenv",
};

/** How far a loop or function body is read. */
const REACH = 3000;

/** A single `&` that sends a command to the background: not `&&`, `|&`, `>&2`, `&>` or C's `&name`. */
const BACKGROUND = /(?<![&|<>\\])&(?=[\s;)"'`}]|$)/;

/** Quoted texts are stepped over: a `#` in them starts no comment. */
const withoutComments = (text) => text.replace(/('[^']*'|"(?:\\.|[^"\\])*")|(^|\s)#[^\n]*/g, "$1$2");
const withoutQuotes = (text) => text.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");

// ── self_copy ────────────────────────────────────────────────────────────────

const FUNCTION = /(?:^|[\s;&|{('"`])(?:function\s{1,9}([\w:.-]{1,80})\s{0,9}(?:\(\s{0,9}\))?|([\w:.-]{1,80})\s{0,9}\(\s{0,9}\))\s{0,9}\{/g;

/** A function that starts itself twice, the second time in the background. Its name as an argument or a path is no start. */
function selfCopy(text) {
  for (const m of text.matchAll(FUNCTION)) {
    const from = m.index + m[0].length;
    const name = (m[1] ?? m[2]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const [body] = withoutComments(text.slice(from, from + REACH).replace(/\$\{[^{}]{0,200}\}/g, "$x")).split("}", 1);
    const start = `(?:^|[;&|(\\n]|\\b(?:do|then|else|command|exec|env|nohup|time)\\s)\\s{0,99}(?:\\w{1,80}=\\S{0,200}\\s{1,9})?["']?${name}(?![\\w:/.-])`;
    const fromSecond = body.split(new RegExp(start)).slice(2);
    if (fromSecond.some((rest) => BACKGROUND.test(rest.split(/[;\n]/, 1)[0]))) return `${m[0]}${body}`;
  }
  return undefined;
}

// ── endless_background ───────────────────────────────────────────────────────

const ENDLESS_SHELL = /\b(?:(?:while\s{1,9}(?:true|:|\[\s{0,9}1\s{0,9}\]|\(\(\s{0,9}1\s{0,9}\)\))|until\s{1,9}(?:false|!\s{1,9}(?:true|:)|\(\(\s{0,9}0\s{0,9}\)\)|\[\s{1,9}1\s{1,9}(?:=|==|-eq)\s{1,9}0\s{1,9}\]))\s{0,9}[;\n]\s{0,99}do\b|for\s{0,9}\(\(\s{0,9};\s{0,9};\s{0,9}\)\)\s{0,9};?\s{0,99}(?:do\b|\{))/gi;

/** `wait`, or a sleep of a second or more, as a command of its own that is not in the background. */
const PAUSE = /(?:^|[;\n]|(?<!&)&)[ \t]{0,99}(?:wait(?:[ \t][^;&|\n]*)?|sleep[ \t]{1,9}(?:[1-9]\d*(?:\.\d+)?s?|\d*\.?\d+[mhd]))[ \t]{0,99}(?=;|&&|\|\||\n|\}|$)/;

/** The loop body that starts at `from`, up to the `done` or the brace that closes it. */
function loopBody(text, from, opensWithBrace) {
  const rest = text.slice(from, from + REACH);
  if (opensWithBrace) return rest.split("}", 1)[0];
  let depth = 1;
  for (const m of rest.matchAll(/([;&|\n]|\b(?:do|then|else))\s{0,99}(do|done)\b/g)) {
    depth += m[2] === "do" ? 1 : -1;
    if (depth === 0) return rest.slice(0, m.index + m[1].length);
  }
  return rest;
}

function endlessShellLoop(text) {
  for (const m of text.matchAll(ENDLESS_SHELL)) {
    const body = withoutComments(loopBody(text, m.index + m[0].length, m[0].endsWith("{")));
    if (BACKGROUND.test(body) && !PAUSE.test(withoutQuotes(body))) return `${m[0]}${body}`;
  }
  return undefined;
}

/** Python, as before: an endless loop that starts a program on the same line. */
const ENDLESS_PYTHON = /while\s{1,9}True\s{0,9}:[^#\n]{0,500}(?:subprocess\.(?:Popen|run|call)|os\.(?:system|popen))/i;

/**
 * JavaScript, as before: `exec` in a loop, a program started by a fast timer or by a function that calls itself; and
 * `spawn` or `fork` in an endless loop. The text must use child_process or Bun.spawn and the call must be theirs,
 * because nearly every match was the `exec` of a regular expression. A `…Sync` call waits.
 */
function javaScriptLoop(text) {
  if (!/\bchild_process\b|\bBun\.(?:spawn|\$)/.test(text)) return undefined;
  const imported = /\b(\w{1,80})\s{0,9}=\s{0,9}require\(\s{0,9}["'](?:node:)?child_process|\bimport\s{1,9}(?:\*\s{0,9}as\s{1,9})?(\w{1,80})\s{1,9}from\s{1,9}["'](?:node:)?child_process/g;
  const names = Array.from(text.matchAll(imported), (m) => m[1] ?? m[2]);
  const owner = `(?:\\b(?:${["Bun", "child_process", ...names].join("|")})(?:["']\\s{0,9}\\))?\\.|(?<![\\w.$]))`;
  const call = (kinds) => `${owner}(?:${kinds})\\s{0,9}\\(`;
  const any = call("exec(?:File)?|spawn|fork");
  const inside = `[^}]{0,${REACH}}?`;
  const forms = [
    `\\b(?:while|for)\\s{0,9}\\([^)]{0,500}\\)[^{]{0,200}\\{${inside}${call("exec(?:File)?")}`,
    `\\b(?:while\\s{0,9}\\(\\s{0,9}(?:true|1|!0)\\s{0,9}\\)|for\\s{0,9}\\(\\s{0,9};\\s{0,9};\\s{0,9}\\))(?:(?!\\bawait\\b)[^}]){0,${REACH}}?${any}`,
    `\\bsetInterval\\s{0,9}\\([^\\n]{0,500}?${any}[^\\n]{0,500}?,\\s{0,9}\\d{1,3}\\s{0,9}\\)`,
    `\\bfunction\\s{1,9}(\\w{1,80})[^{]{0,200}\\{${inside}${any}${inside}\\b\\1\\s{0,9}\\(\\s{0,9}\\)`,
  ];
  return text.match(new RegExp(forms.join("|")))?.[0];
}

// ── the two recorded freezes: two signs in one text, wherever they stand ─────

/** `.zshenv` under any folder or dotfile name, not `.zshenv.example`. */
const ZSHENV = /zshenv(?![\w-]|\.(?!tmpl\b)\w)/;
/** Activation that is run, or written with `>`. The group holds its own options. */
const ACTIVATION = /(?:[$<]\(|`)[^)`\n]{0,200}\b(?:mise|proto)["']?\s{1,9}activate\b([^)`\n;|&#]{0,200})|\b(?:mise|proto)["']?\s{1,9}activate\b([^\n;|&#>]{0,200})>/g;
const activatesFully = (text) => Array.from(text.matchAll(ACTIVATION)).some((m) => !/\s--shims\b/.test(m[1] ?? m[2]));

const HELPER_FILE = /git-credential-[\w.-]*$/;
const HELPER = /git-credential-\w|\bcredential\.(?:[^\s"']{1,200}\.)?helper\b|\[credential\b[^\]\n]{0,200}\][^[]{0,500}\bhelper\s{0,9}=|\bGIT_ASKPASS\b/i;
const ASKS_GH = /(?:\b|\\n)gh["']?\s{1,9}auth\s{1,9}(?:token|git-credential)\b/gi;
/** How near the two signs of the helper stand; in a long text they are otherwise about different things. */
const NEAR = 500;
/** GitHub's own helper, exactly: `gh auth git-credential` as the whole value. It does not ask back. */
const SAFE_HELPER = /\bhelper["']?[=\s,]{1,9}["']?!\s{0,9}(?:[\w./~-]{1,200}\/)?gh\s{1,9}auth\s{1,9}git-credential(?=["'\n;&|)]|$)/gi;

/** gh asked for a token inside a helper: the file is one, or the helper is named near by. */
function helperAsksGh(signs, path) {
  const text = signs.replace(SAFE_HELPER, "");
  for (const m of text.matchAll(ASKS_GH)) {
    const near = text.slice(Math.max(0, m.index - NEAR), m.index + m[0].length + NEAR);
    if (HELPER_FILE.test(path) || HELPER.test(near)) return m[0];
  }
  return undefined;
}

// ── the text ─────────────────────────────────────────────────────────────────

/** The marker counts only as a comment with its reason on the same line, not inside a quoted text. A copied `<reason>` is none. */
function hasMarker(text, isCommand) {
  let start = 0;
  for (const line of text.split("\n")) {
    const comment = line.match(/(?:^|\s)(?:#|\/\/|\/?\*|<!--)\s{0,9}PROCESS-STORM-OK:(?!\s*<)/i);
    if (comment && hasFileWideEscapeHatchMarkerInContent(line, MARKER)) {
      const before = text.slice(isCommand ? 0 : start, start + comment.index).replace(/\\./g, "");
      if (!['"', "'", "`"].some((quote) => before.split(quote).length % 2 === 0)) return true;
    }
    start += line.length + 1;
  }
  return false;
}

/**
 * @typedef {object} StormFinding
 * @property {keyof typeof FORMS} form
 * @property {string} match The text that has the form, shortened.
 * @property {string} why
 */

/** @returns {StormFinding[]} */
function judge(text, path) {
  if (hasMarker(text, path === undefined)) return [];
  const signs = `${path ?? ""}\n${text.replace(/^[ \t]*#.*$/gm, "")}`; // a line that is a comment holds no sign
  const found = {
    self_copy: selfCopy(text),
    endless_background: endlessShellLoop(text) ?? text.match(ENDLESS_PYTHON)?.[0] ?? javaScriptLoop(text),
    credential_helper: helperAsksGh(signs, path ?? ""),
    shell_start: activatesFully(signs) ? signs.match(ZSHENV)?.[0] : undefined,
  };
  return Object.entries(found)
    .filter(([, match]) => match !== undefined)
    .map(([form, match]) => ({ form, match: match.trim().replace(/\s+/g, " ").slice(0, 60), why: FORMS[form] }));
}

/** A call of these programs alone searches and prints. */
const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg", "head", "tail", "sort", "uniq", "wc", "cut", "cd", "ls"]);

/** @param {string} command */
export const judgeCommand = (command) => (plainShellCommands(command, SEARCHES) ? [] : judge(command));

/**
 * @param {string} path
 * @param {string} content The new text: the whole file, or the new part of an edit. A document never runs.
 */
export const judgeFile = (path, content) => (/\.(?:md|txt)$/i.test(path) ? [] : judge(content, path));

/** The refusal text for the agent. */
export function formatFindings(findings) {
  return [
    "[PROCESS STORM GUARD] Blocked: this can start programs without end and freeze the computer.",
    "",
    ...findings.flatMap((f) => [`  - ${f.form}: '${f.match}'`, `    ${f.why}`]),
    "",
    "Is it only text? Write it into a .md or .txt file with the Write or Edit tool, or describe it in words.",
    "A deliberate, bounded case: add the comment `# PROCESS-STORM-OK: <reason of 10 characters or more>`.",
  ].join("\n");
}
