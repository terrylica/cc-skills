#!/usr/bin/env bun
/**
 * The forms the process storm guard refuses. Pure: text in, findings out, nothing is run.
 *
 * Since 2026-12-30 (owner decision) only forms that can really freeze a computer count. The guard searches the whole
 * text of a call or a file for signs and never works out what the text does: no variable, copy, link or pipe is
 * followed. So it also refuses text that only names a form. What went and why: ../docs/process-storm-guard.md.
 *
 * Repetitions in a pattern are bounded, and bodies are read within a budget, so a long text cannot hold up the hook.
 */

import { hasFileWideEscapeHatchMarkerInContent } from "./lib/escape-hatch-marker-detection-iter107.ts";
import { lexShellCommands } from "./lib/shell-command-quote-aware-static-lexer.ts";

/** Why each form is refused, and what to do instead. Shown in the message. */
export const FORMS = {
  self_copy: "a program that copies itself without end fills the process table until the computer hangs; start it once, or a fixed number of times",
  endless_background: "a loop starts programs and never waits for them; in a shell add `wait`, or a sleep of a second or more, as a command of its own inside the loop",
  credential_helper: "gh asks git for credentials and git asks this helper, without end (froze the Mac on 2026-01-12); print a token from the environment instead",
  shell_start: "full activation in .zshenv starts programs for every new shell, also for the ones it starts itself (2026-01-12); keep it in .zshrc, only shims belong in .zshenv",
};

/** Every `&` that is not part of `&&`, `&>`, `>&`, `<&` or `|&`, with or without a blank behind it. */
const BACKGROUND = /(?<![&|<>])&(?![&>])/;

/** A line that ends in a backslash goes on in the next one; a comment does not. */
const joinLines = (text) => text.replace(/((?:^|\s)#[^\n]*)|\\\n/g, "$1");
/** Quoted texts are stepped over: a `#` in them starts no comment. */
const withoutComments = (text) => text.replace(/('[^']*'|"(?:\\.|[^"\\])*")|(^|\s)#[^\n]*/g, "$1$2");
const withoutQuotes = (text) => text.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");

/** For each form the bodies of one text are read up to this many characters together. Past it the next one is refused in doubt. */
const BUDGET = 2_000_000;

/** The first body behind a match of `heads` that has the form. `end` finds where a body stops, `hasForm` looks at it. */
function firstBody(text, heads, end, hasForm) {
  let left = BUDGET;
  for (const m of text.matchAll(heads)) {
    const from = m.index + m[0].length;
    if (left <= 0) return `${m[0]} …`;
    const body = text.slice(from, end(text, from, m));
    left -= body.length + 1;
    if (hasForm(body, m)) return m[0] + body.slice(0, 200);
  }
  return undefined;
}
const nextBrace = (text, from) => {
  const at = text.indexOf("}", from);
  return at < 0 ? text.length : at;
};

// ── self_copy ────────────────────────────────────────────────────────────────

const FUNCTION = /(?:^|[\s;&|{('"`])(?:function\s{1,99}([\w:.-]{1,80})\s{0,99}(?:\(\s{0,9}\))?|([\w:.-]{1,80})\s{0,9}\(\s{0,9}\))\s{0,99}\{/g;

/** A function that starts itself twice, the second time in the background. Its name as an argument or a path is no start. */
const selfCopy = (text) =>
  firstBody(text.replace(/\$\{[^{}]{0,200}\}/g, "$x"), FUNCTION, nextBrace, (body, m) => {
    const name = (m[1] ?? m[2]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const start = `(?:^|[;&|(\\n]|\\b(?:do|then|else|command|exec|env|nohup|time)\\s)\\s{0,99}(?:\\w{1,80}=\\S{0,200}\\s{1,9})?["']?${name}(?![\\w:/.-])`;
    const fromSecond = withoutComments(body).split(new RegExp(start)).slice(2);
    return fromSecond.some((rest) => BACKGROUND.test(rest.split(/[;\n]/, 1)[0]));
  });

// ── endless_background ───────────────────────────────────────────────────────

const ENDLESS_SHELL = /\b(?:(?:while\s{1,99}(?:true|:|\[\s{0,9}1\s{0,9}\]|\(\(\s{0,9}1\s{0,9}\)\))|until\s{1,99}(?:false|!\s{1,9}(?:true|:)|\(\(\s{0,9}0\s{0,9}\)\)|\[\s{1,9}1\s{1,9}(?:=|==|-eq)\s{1,9}0\s{1,9}\]))[ \t]{0,99}(?:#[^\n]{0,500})?[;\n]\s{0,99}do\b|for\s{0,9}\(\(\s{0,9};\s{0,9};\s{0,9}\)\)\s{0,9};?\s{0,99}(?:do\b|\{))/gi;

const COMMAND_START = "(?:^|[;\\n]|(?<!&)&)[ \\t]{0,99}";
const COMMAND_END = "[ \\t]{0,99}(?=;|&&|\\|\\||\\n|\\}|$)";
const WAIT = new RegExp(`${COMMAND_START}wait(?:[ \\t][^;&|\\n]*)?${COMMAND_END}`);
const SLEEP = new RegExp(`${COMMAND_START}sleep[ \\t]{1,9}(\\d{1,9}(?:\\.\\d{1,9})?|\\.\\d{1,9})([smhd]?)${COMMAND_END}`, "g");
const SECONDS = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

/** `wait`, or a sleep of a plain number that makes a second or more, as a command of its own, not in the background. */
function pauses(body) {
  const code = withoutQuotes(body);
  return WAIT.test(code) || Array.from(code.matchAll(SLEEP)).some((m) => Number(m[1]) * SECONDS[m[2]] >= 1);
}

/** A loop ends at the `done` that closes it, or at the brace of `for ((;;)) { … }`. */
function loopEnd(text, from, m) {
  if (m[0].endsWith("{")) return nextBrace(text, from);
  let depth = 1;
  for (const word of text.slice(from).matchAll(/([;&|\n]|\b(?:do|then|else))\s{0,99}(do|done)\b/g)) {
    depth += word[2] === "do" ? 1 : -1;
    if (depth === 0) return from + word.index + word[1].length;
  }
  return text.length;
}

const endlessShellLoop = (text) =>
  firstBody(text, ENDLESS_SHELL, loopEnd, (body) => {
    const code = withoutComments(body);
    return BACKGROUND.test(code) && !pauses(code);
  });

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
  const execCall = new RegExp(`${owner}exec(?:File)?\\s{0,9}\\(`);
  const anyCall = new RegExp(`${owner}(?:exec(?:File)?|spawn|fork)\\s{0,9}\\(`);
  const timer = new RegExp(`\\bsetInterval\\s{0,9}\\([^\\n]{0,500}?${anyCall.source}[^\\n]{0,500}?,\\s{0,9}\\d{1,3}\\s{0,9}\\)`);
  const heads = /\b(?:(?:while|for)\s{0,99}\(([^)]{0,500})\)|function\s{1,99}(\w{1,80}))[^{;]{0,200}\{/g;
  const found = firstBody(text, heads, nextBrace, (body, [, condition, name]) => {
    if (name) return new RegExp(`\\b${name}\\s{0,9}\\(\\s{0,9}\\)`).test(body.split(anyCall).slice(1).join(" "));
    const endless = /^\s*(?:true|1|!0|;\s*;)\s*$/.test(condition);
    return execCall.test(body) || (endless && !/\bawait\b/.test(body) && anyCall.test(body));
  });
  return found ?? text.match(timer)?.[0];
}

// ── the two recorded freezes: two signs in one text, wherever they stand ─────

/** `.zshenv` under any folder or dotfile name, not `.zshenv.example`. */
const ZSHENV = /zshenv(?![\w-]|\.(?!tmpl\b)\w)/;
/** An activation, however the tool is found or its output is loaded. The group holds its own options. */
const ACTIVATION = /(?:[$<]\(|`)[^)`]{0,200}\b(?:mise|proto)["']?\s{1,99}activate\b([^)`\n;|&#]{0,200})|\b(?:mise|proto)["']?\s{1,99}activate(?=\s)([^\n;|&#>]{0,200})>|\bactivate\s{1,99}["']?zsh\b([^)`\n;|&#]{0,200})/g;
const activatesFully = (text) => /\b(?:mise|proto)\b/i.test(text) && Array.from(text.matchAll(ACTIVATION)).some((m) => !/\s--shims\b/.test(m[1] ?? m[2] ?? m[3]));

/** The helper by its file name, or git's setting with anything between the two words: an address, a variable, quotes. */
const HELPER = /git-credential-\w|\bcredential\.(?:\S{0,300}?|(?:[^\s"']|"[^"\n]{0,200}"|'[^'\n]{0,200}'){0,300}?)helper\b|\[credential\b[^\]\n]{0,200}\][^[]{0,500}\bhelper\s{0,9}=|\bGIT_ASKPASS\b/i;
const ASKS_GH = /(?:\b|\\n)gh["']?\s{1,99}auth\s{1,99}(?:token|git-credential)\b/i;
/** GitHub's own helper, exactly: `gh auth git-credential` as the whole value. It does not ask back. */
const SAFE_HELPER = /\bhelper["']?[=\s,]{1,9}["']?!\s{0,9}(?:[\w./~-]{1,200}\/)?gh\s{1,9}auth\s{1,9}git-credential(?=["'\n;&|)]|$)/gi;

// ── the text ─────────────────────────────────────────────────────────────────

const MARKER = {
  markerNameTokenIncludingSuffix: "PROCESS-STORM-OK",
  caseSensitivityMode: "CASE_INSENSITIVE",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};
const REASON = "PROCESS-STORM-OK:[ \\t]*(?!<)\\S[^\\n]{9}"; // a copied `<reason>` is none
const LINE_MARKER = new RegExp(`^(?:#+|//+|<!--)[ \\t]*${REASON}`, "i");
const BLOCK_MARKER = new RegExp(`(?:^/\\*+|\\n)[ \\t]*\\**[ \\t]*${REASON}`, "i");

/**
 * Whether the text holds the escape as a real comment with its reason on the same line. One pass that steps over quoted
 * texts and over comments, so an apostrophe in a comment opens no quote. In a shell a quoted text can go over lines,
 * and the text of a heredoc is stepped over too.
 */
function hasMarker(text, isShell) {
  if (!hasFileWideEscapeHatchMarkerInContent(text, MARKER)) return false; // the usual case, answered at once
  const lineEnd = (from) => (text.indexOf("\n", from) + 1 || text.length + 1) - 1;
  let heredocs = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const heredoc = isShell && c === "<" ? text.slice(i, i + 100).match(/^<<-?[ \t]*["'\\]?([\w.-]+)["']?/) : null;
    const startsWord = i === 0 || /\s/.test(text[i - 1]);
    if (heredoc) {
      heredocs.push(heredoc[1]);
      i += heredoc[0].length - 1;
    } else if (c === "\n" && heredocs.length > 0) {
      for (const word of heredocs) {
        const end = text.slice(i).match(new RegExp(`\\n\\t*${word.replaceAll(".", "\\.")}(?=\\n|$)`));
        if (!end) return false;
        i += end.index + end[0].length;
      }
      heredocs = [];
      i--;
    } else if (text.startsWith("<<<", i)) i += 2;
    else if (c === "\\") i++;
    else if (c === "'" || c === '"' || c === "`") {
      const limit = isShell || c === "`" ? text.length : lineEnd(i);
      const escapes = !isShell || c !== "'" || (text[i - 1] === "$" && text[i - 2] !== "\\"); // not in '…', but in $'…'
      let close = i + 1;
      while (close < limit && text[close] !== c) close += escapes && text[close] === "\\" ? 2 : 1;
      if (close < limit) i = close;
      else if (isShell) return false; // an open quote: the rest is quoted text
    } else if (startsWord && (c === "#" || (!isShell && (text.startsWith("//", i) || text.startsWith("<!--", i))))) {
      const end = lineEnd(i);
      if (LINE_MARKER.test(text.slice(i, end))) return true;
      i = end - 1;
    } else if (!isShell && startsWord && text.startsWith("/*", i)) {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? text.length : close;
      if (BLOCK_MARKER.test(text.slice(i, end))) return true;
      i = end;
    }
  }
  return false;
}

const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg", "head", "tail", "sort", "uniq", "wc", "cut", "cd", "ls"]);

/** A call that only searches and prints: a sample in its pattern is no storm. A heredoc or output into a file ends that. */
function onlySearches(command) {
  if (command.length > 20_000 || /<<|>(?!\s?\/dev\/null\b|&[12]\b)/.test(command)) return false;
  const { commands, incomplete } = lexShellCommands(command);
  return !incomplete && commands.every(([first]) => SEARCHES.has(first?.value));
}

/**
 * @typedef {object} StormFinding
 * @property {keyof typeof FORMS} form
 * @property {string} match The text that has the form, shortened.
 * @property {string} why
 */

/** @returns {StormFinding[]} */
function judge(source, path, isShell) {
  if (hasMarker(source, isShell)) return [];
  const text = joinLines(source);
  const signs = `${path}\n${text.replace(/^[ \t]*#.*$/gm, "")}`; // a line that is a comment holds no sign
  const helped = signs.replace(SAFE_HELPER, "");
  const found = {
    self_copy: selfCopy(text),
    endless_background: endlessShellLoop(text) ?? text.match(ENDLESS_PYTHON)?.[0] ?? javaScriptLoop(text),
    credential_helper: ASKS_GH.test(helped) ? helped.match(HELPER)?.[0] : undefined,
    shell_start: activatesFully(signs) ? signs.match(ZSHENV)?.[0] : undefined,
  };
  return Object.entries(found)
    .filter(([, match]) => match !== undefined)
    .map(([form, match]) => ({ form, match: match.trim().replace(/\s+/g, " ").slice(0, 60), why: FORMS[form] }));
}

/** @param {string} command */
export const judgeCommand = (command) => (onlySearches(command) ? [] : judge(command, "", true));

const DOCUMENT = /\.(?:md|txt)$/i;
/** A shell file by its extension, or a file without one, such as `.zshrc` or `tool`. */
const SHELL_FILE = /\.(?:ba|z|k)?sh$|(?:^|\/)\.?[^/.]+$/;

/**
 * @param {string} path
 * @param {string} content The new text: the whole file, or the new part of an edit. A document never runs.
 */
export const judgeFile = (path, content) => (DOCUMENT.test(path) ? [] : judge(content, path, SHELL_FILE.test(path)));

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
