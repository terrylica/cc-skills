#!/usr/bin/env bun
/**
 * Pure detection logic for the release-notes extensiveness guard.
 *
 * Policy (operator directive 2026-07-21): every semantic-release release — in
 * ANY repo, for ANY version bump — must ship extensive, humanly-readable
 * explanations in BOTH paragraph (narrative "why") AND point form (a bullet
 * summary). Terse commit-dump releases like opendeviationbar v13.79.0 (a bare
 * `Bug Fixes` / `Features` one-liner list) are the failure mode this guard
 * blocks.
 *
 * The guard hard-blocks at the release/tag interception points, picking the
 * strongest MEASURABLE criterion at each:
 *
 *   1. `gh release create` / `gh release edit` — measure the inline notes text
 *      (`--notes` / `-n` / `--notes-file` / `-F`). Must contain both a narrative
 *      paragraph AND a point-form list.
 *   2. `git tag -a/-s/-m/-F <semver>` — measure the annotated-tag message. Same
 *      bar.
 *   3. semantic-release (`semantic-release`, `npx/bunx semantic-release`, and
 *      `moon run repo:release-*` wrappers) — notes are DERIVED from commit bodies,
 *      so inspect the Conventional-Commit bodies of releasable commits since the
 *      last tag. This enforces the "rich commit bodies" source exactly when they
 *      are about to become immutable release notes. Only a command that RUNS a release
 *      counts, and only the session's own repository is measured; anything else is
 *      allowed with a NOT CHECKED notice. scripts/check-release-notes.ts runs the same
 *      inspection inside this repository's release task, where the target is certain.
 *
 * This module is PURE (the only IO is an injectable git runner used by
 * `inspectReleasableCommitBodies`, which defaults to a real `git` spawn but is
 * overridable in tests). The stdin/stdout wrapper lives in
 * pretooluse-release-notes-extensiveness-guard.ts.
 *
 * Doctrine SSoT: ~/.claude/skills/release-notes/references/doctrine.md
 * ADR: /docs/adr/2026-07-21-release-notes-extensiveness-guard.md
 * Spoke: plugins/itp-hooks/docs/release-notes-extensiveness-guard.md
 */

// ════════════════════════════════════════════════════════════════════════
//  TUNABLE THRESHOLDS — the single home for the "how extensive is enough" bar
// ════════════════════════════════════════════════════════════════════════
//
//  All six knobs live here (named exports) so tuning after real-world use is a
//  one-file edit with an obvious landing spot. They split into two
//  paths, matching the two ways a release is measured:
//
//    • NOTES-TEXT path — `gh release …` / `git tag …` inline notes. A body
//      passes only when it has BOTH a narrative paragraph AND a point-form list:
//        NARRATIVE_MIN_CHARS · NARRATIVE_MIN_SENTENCES · POINT_FORM_MIN_BULLETS
//
//    • COMMIT-BODY path — semantic-release / `moon run repo:release-full`, where notes are
//      derived from commit bodies. Passes when the releasable commits since the
//      last tag are collectively substantial AND together carry the point form:
//        COMMIT_AGGREGATE_MIN_CHARS · COMMIT_RICH_PARAGRAPH_MIN_CHARS · COMMIT_THIN_BODY_CHARS
//        POINT_FORM_MIN_BULLETS (shared; the total across those commits, not per commit)
//
//  Rationale for the current values (raised from the initial set 2026-07-21 on
//  operator request for a stricter bar): a genuine "why + what" release note is
//  ~3 sentences of prose plus ≥4 bullets; anything thinner reads as a commit
//  dump. Lower them if the bar produces false blocks on legitimately small
//  releases; raise them to force more detail. Keep the two paths in the same
//  ballpark so `gh release` notes and semantic-release notes demand comparable
//  substance. The spoke's threshold table mirrors these values — update both.
// ────────────────────────────────────────────────────────────────────────

import { basename, walkShellInvocations } from "./lib/shell-command-invocation-walker.ts";
import { lexShellCommands, type Word } from "./lib/shell-command-quote-aware-static-lexer.ts";

/** A narrative paragraph must reach this many characters of prose. */
export const NARRATIVE_MIN_CHARS = 240;
/** …and contain at least this many sentence terminators (`.`/`!`/`?`). */
export const NARRATIVE_MIN_SENTENCES = 3;
/** Both paths: a release must carry at least this many point-form bullet items. */
export const POINT_FORM_MIN_BULLETS = 4;

/** Commit-body path: aggregate body chars across releasable commits. */
export const COMMIT_AGGREGATE_MIN_CHARS = 400;
/** …and at least one releasable commit must have a body paragraph this long. */
export const COMMIT_RICH_PARAGRAPH_MIN_CHARS = 160;
/** A releasable commit whose body is shorter than this is reported as "thin". */
export const COMMIT_THIN_BODY_CHARS = 160;

/** Doctrine link surfaced in every deny message. */
export const DOCTRINE_DOC = "~/.claude/skills/release-notes/references/doctrine.md";

// ────────────────────────────────────────────────────────────────────────
//  Command classification
// ────────────────────────────────────────────────────────────────────────

export type ReleaseKind = "gh-release-notes" | "git-tag-message" | "semantic-release";

export interface ReleaseCommandClassification {
  /** True when a release/tag-publishing command was detected. */
  isRelease: boolean;
  kind?: ReleaseKind;
  /** The offending segment, trimmed (for the deny message). */
  segment?: string;
  /** Concrete inline notes/message text, if it could be extracted verbatim. */
  notesText?: string;
  /** Literal path from `--notes-file`/`-F` — the wrapper reads + measures it. */
  notesFile?: string;
  /**
   * True when the command DID pass notes, but via an unresolvable expression
   * (`$(...)`, backticks, `$VAR`) — we cannot prove thinness → wrapper allows.
   */
  notesUnmeasurable?: boolean;
  /** True when a gh release command carried NO notes body at all → block. */
  notesAbsent?: boolean;
  /** semantic-release only: the runs found, and why any of them cannot be measured. */
  runs?: ReleaseRun[];
  uncheckedReason?: string | null;
}

/** First line of the command, trimmed — used for the deny-message preview. */
function firstLine(command: string): string {
  const nl = command.indexOf("\n");
  return (nl === -1 ? command : command.slice(0, nl)).trim();
}

/** Text that could be a semantic-release run. Only a prefilter: it also matches mere mentions. */
function mentionsSemanticRelease(command: string): boolean {
  return /\bsemantic-release\b|\bmoon\s+run\b[^\n]*\brelease\b|\btasks\/release\b/i.test(command);
}

/** One command that runs a release task, as opposed to text that names one. */
export interface ReleaseRun {
  /** False when the session's directory may not be the repository released. */
  inSessionDirectory: boolean;
  /** False for a dry run or a task that only reports or checks. */
  publishes: boolean;
}

const SHELL_PROGRAM = /^(?:bash|sh|zsh|dash|ksh|source|\.)$/;
const SEMANTIC_RELEASE = /^(?:.*\/)?semantic-release(?:@[\w.^~-]+)?$/;
const RELEASE_TARGET = /^[\w-]*:?release(?:[:-][\w-]+)?$/i;
const RELEASE_SCRIPT = /^(.*\/)?tasks\/release\/[\w.-]+$/;
const NON_PUBLISHING_TASK = /release[/:-](?:dry(?:-run)?|status|preflight|presync|sync|verify|postflight|history|clean|augment|hooks|chronicle|cdn-purge)$/i;
const PACKAGE_RUNNER = /^(?:npx|bunx|pnpx)$/;
const PACKAGE_MANAGER = /^(?:npm|pnpm|yarn|bun|uv)$/;
/** Programs whose words after `--` are text or paths, not a command. */
const TEXT_PROGRAM = /^(?:e|f)?grep$|^(?:rg|ag|ack|git|cat|ls)$/;
const DIRECTORY_CHANGER = /^(?:cd|pushd|popd|chdir)$/;
const DIRECTORY_FLAG = /^(?:-[CD]|--(?:chdir|cwd|dir|directory|prefix|working-directory|working-dir)(?:=|$)|GIT_(?:DIR|WORK_TREE)=)/;

/** The release task a program and its arguments run, or null. */
function releaseTask(program: string, args: string[]): string | null {
  const rest = args.indexOf("--");
  const words = (rest === -1 || PACKAGE_MANAGER.test(program) ? args : args.slice(0, rest)).filter((a) => !a.startsWith("-"));
  if (SEMANTIC_RELEASE.test(program) || RELEASE_SCRIPT.test(program)) return program;
  if (SHELL_PROGRAM.test(program)) return words[0] && RELEASE_SCRIPT.test(words[0]) ? words[0] : null;
  if (program === "moon") return words[0] === "run" ? (words.slice(1).find((w) => RELEASE_TARGET.test(w)) ?? null) : null;
  const runsPackage =
    PACKAGE_RUNNER.test(program) ||
    (PACKAGE_MANAGER.test(program) && words.some((w) => /^(?:exec|dlx|x|run)$/.test(w) || w === "semantic-release"));
  if (runsPackage && !words.some((w) => /^(?:add|install|i|remove|view|info|why)$/.test(w))) {
    return words.find((w) => SEMANTIC_RELEASE.test(w)) ?? null;
  }
  // `op run -- moon run repo:release`: any other program that takes a command after `--`.
  return rest !== -1 && args[rest + 1] && !TEXT_PROGRAM.test(program) ? releaseTask(args[rest + 1], args.slice(rest + 2)) : null;
}

/**
 * Every release the shell would really run. Quoted text, heredocs written to a file, `cat` and
 * `grep` are not runs. The directory test is deliberately crude: any earlier `cd` in the line, a
 * directory flag, ssh, or a script outside this directory means "not surely the session's
 * repository". It never tries to work out which repository it is instead.
 */
export function findReleaseRuns(command: string): { runs: ReleaseRun[]; reason: string | null } {
  const runs: ReleaseRun[] = [];
  let moved = false;
  let incomplete = false;
  let runsScriptFile = false;
  let reason: string | null = null;
  if (!mentionsSemanticRelease(command)) return { runs, reason };
  walkShellInvocations(
    command,
    /release/i,
    (inv) => {
      const args = inv.args.map((w) => w.value);
      if (DIRECTORY_CHANGER.test(inv.program) || (inv.program === "eval" && /\b(?:cd|pushd)\b/.test(args.join(" ")))) moved = true;
      if (inv.program === "pueue" && args.some((a) => /^(?:-w|--working-directory)/.test(a))) moved = true;
      // A shell may stand behind any wrapper; `.` and `source` only run a file as the program itself (`git -C .`).
      const sources = /^(?:source|\.)$/.test(inv.program);
      if (sources || inv.commandWords.some((w, i, all) => /^(?:ba|z|k|da)?sh$/.test(basename(w.value)) && /^[^-]/.test(all[i + 1]?.value ?? ""))) runsScriptFile = true;
      const task = releaseTask(inv.programWord.value, args) ?? releaseTask(inv.program, args);
      if ((task || SHELL_PROGRAM.test(inv.program)) && inv.commandWords.some((w) => DIRECTORY_FLAG.test(w.value))) moved = true;
      if (!task || args.some((a) => /^(?:--help|-h|--version|-v)$/.test(a))) return;
      const script = task.match(RELEASE_SCRIPT);
      const remote = inv.context === "ssh remote command";
      const elsewhere = script !== null && script[1] !== undefined && script[1] !== "./";
      const inSessionDirectory = !moved && !remote && !elsewhere;
      if (!inSessionDirectory) {
        reason ??= remote ? "it runs over ssh" : elsewhere ? "its script is in another directory" : "the command changes directory";
      }
      runs.push({ inSessionDirectory, publishes: !NON_PUBLISHING_TASK.test(task) && !args.some((a) => a === "--dry-run" || a === "-d") });
    },
    () => (incomplete = true),
  );
  if (runs.length === 0) {
    // A heredoc is text, unless ssh receives it or the same command goes on to run a script file.
    const scripts = lexShellCommands(command).heredocs.filter((h) => findReleaseRuns(h.body).runs.length > 0);
    if (scripts.some((h) => h.commandWords.some((w) => basename(w.value) === "ssh"))) reason = "it runs over ssh";
    else if (scripts.length > 0 && runsScriptFile) reason = "it writes a release script and runs a script";
    else if (incomplete) reason = "the command could not be read completely";
  }
  return { runs, reason };
}

/** A word of a command; not known when the shell fills something in. */
interface Argument {
  value: string;
  known: boolean;
}
const argument = ({ value, raw }: Word): Argument => ({ value, known: /^'[^']*'$/.test(raw) || !/\$[({\w]|`/.test(raw) });

/** What a `gh release create|edit` or `git tag` with these arguments publishes. */
type JudgeRun = (args: readonly Argument[], segment: string) => ReleaseCommandClassification;

/**
 * Every `gh release create|edit` and `git tag` a command really runs, each judged by its own words. Text that names one
 * (a message, a search, a heredoc that is only stored) is not a run. Counted as a run because it cannot be told apart:
 * a program held in a variable, and a heredoc that ssh receives or that is written before the same call runs a script
 * file. Of a command that cannot be read to the end, everything it names counts.
 */
function judgeGithubRuns(command: string): ReleaseCommandClassification[] {
  const found: ReleaseCommandClassification[] = [];
  let runsScriptFile = false;
  const segment = firstLine(command);
  const judge = (rule: JudgeRun, words: readonly Word[]): void => void found.push(rule(words.map(argument), segment));
  walkShellInvocations(
    command,
    /\b(?:gh|git|release|tag)\b/,
    (inv) => {
      const args = inv.args.map((w) => w.value);
      const unknown = inv.programWord.value.startsWith("$");
      if (inv.program === "eval") found.push(...judgeGithubRuns(args.join(" ")));
      if ((unknown || inv.program === "gh") && args[0] === "release" && /^(?:create|new|edit)$/.test(args[1] ?? "")) judge(judgeGhRelease, inv.args.slice(2));
      // `git -C dir -c key=value tag …`: the subcommand is the first word that is neither an option nor its value.
      const sub = args.findIndex((a, i) => !a.startsWith("-") && !/^-[Cc]$/.test(args[i - 1] ?? ""));
      if ((unknown || inv.program === "git") && args[sub] === "tag") judge(judgeGitTag, inv.args.slice(sub + 1));
      // A shell may stand behind any wrapper; `.` and `source` run a file only as the program itself, not in `git -C .`.
      const sources = /^(?:source|\.)$/.test(inv.program);
      if (sources || inv.commandWords.some((w, i, all) => /^(?:ba|z|k|da)?sh$/.test(basename(w.value)) && /^[^-]/.test(all[i + 1]?.value ?? ""))) runsScriptFile = true;
    },
    (unread) => {
      for (const m of unread.matchAll(/\b(?:gh\s+release\s+(?:create|new|edit)|git\s+tag)\b/g)) {
        judge(m[0].startsWith("gh") ? judgeGhRelease : judgeGitTag, lexShellCommands(unread.slice(m.index + m[0].length)).commands[0] ?? []);
      }
    },
  );
  for (const h of lexShellCommands(command).heredocs) {
    if (runsScriptFile || h.commandWords.some((w) => basename(w.value) === "ssh")) found.push(...judgeGithubRuns(h.body));
  }
  return found;
}

/** The reason given with `RELEASE_NOTES_OK="…"` on a command, the escape the release task reads too. */
export function hasEnvironmentEscape(command: string): boolean {
  let found = false;
  walkShellInvocations(command, /RELEASE_NOTES_OK=/, (inv) => {
    const words = inv.program === "export" ? inv.args : inv.commandWords.slice(0, inv.commandWords.length - inv.args.length);
    if (words.some((w) => w.value.startsWith("RELEASE_NOTES_OK=") && isEscapeReason(w.value.slice(17)))) found = true;
  });
  return found;
}

/** An escape needs a written reason of at least 10 characters. */
export function isEscapeReason(value: string | undefined): boolean {
  return (value ?? "").trim().length >= 10;
}

const GH_TAKES_VALUE = /^(?:-[tnFR]|--(?:title|notes|notes-file|notes-start-tag|target|repo|discussion-category|tag))$/;
const TAG_TAKES_VALUE = /^(?:-[mFu]|--(?:message|file|local-user|cleanup|trailer|sort|format|points-at|contains|no-contains|merged|no-merged))$/;
/** A semver token anywhere in a string. */
const SEMVER_ANYWHERE = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/;

/** The flags of a command with their values. A word that is the value of a flag is not a flag itself. */
function flagsOf(args: readonly Argument[], takesValue: RegExp): Map<string, Argument[]> {
  const flags = new Map<string, Argument[]>();
  const add = (name: string, value?: Argument): void => void flags.set(name, [...(flags.get(name) ?? []), ...(value ? [value] : [])]);
  for (let i = 0; i < args.length; i++) {
    const { value } = args[i];
    if (value === "--") break;
    const long = value.match(/^(--[\w-]+)(?:=([\s\S]*))?$/);
    if (long) {
      const [, name, attached] = long;
      if (attached !== undefined) add(name, { ...args[i], value: attached });
      else add(name, takesValue.test(name) ? args[++i] : undefined);
      continue;
    }
    // `-am "text"`, `-n"text"`: letters up to the first that takes a value.
    if (!/^-[a-zA-Z]/.test(value)) continue;
    for (let at = 1; at < value.length; at++) {
      const name = `-${value[at]}`;
      if (!takesValue.test(name)) {
        add(name);
        continue;
      }
      const attached = value.slice(at + 1).replace(/^=/, "");
      add(name, attached ? { ...args[i], value: attached } : args[++i]);
      break;
    }
  }
  return flags;
}

const NO_RELEASE: ReleaseCommandClassification = { isRelease: false };
/** Only the first word asks for help; further back it could be the value of a flag. */
const asksForHelp = ([first]: readonly Argument[]): boolean => /^(?:--help|-h)$/.test(first?.value ?? "");

function judgeGhRelease(args: readonly Argument[], segment: string): ReleaseCommandClassification {
  if (asksForHelp(args)) return NO_RELEASE;
  const flags = flagsOf(args, GH_TAKES_VALUE);
  // Notes may legitimately come from the tag message → measured on the tag path.
  if (flags.has("--notes-from-tag")) return NO_RELEASE;
  const release = { isRelease: true, kind: "gh-release-notes", segment } as const;
  const [file] = [...(flags.get("--notes-file") ?? []), ...(flags.get("-F") ?? [])];
  if (file) return file.known ? { ...release, notesFile: file.value } : { ...release, notesUnmeasurable: true };
  const [notes] = [...(flags.get("--notes") ?? []), ...(flags.get("-n") ?? [])];
  if (notes) return notes.known ? { ...release, notesText: notes.value } : { ...release, notesUnmeasurable: true };
  // `--generate-notes` alone counts as absent (GitHub auto-list, no narrative).
  return { ...release, notesAbsent: true };
}

function judgeGitTag(args: readonly Argument[], segment: string): ReleaseCommandClassification {
  if (asksForHelp(args)) return NO_RELEASE;
  const flags = flagsOf(args, TAG_TAKES_VALUE);
  const messages = [...(flags.get("-m") ?? []), ...(flags.get("--message") ?? [])];
  const [file] = [...(flags.get("-F") ?? []), ...(flags.get("--file") ?? [])];
  // Lightweight, list and delete are no release notes; neither is a tag without a version.
  if ((messages.length === 0 && !file) || !args.some((a) => SEMVER_ANYWHERE.test(a.value))) return NO_RELEASE;
  const tag = { isRelease: true, kind: "git-tag-message", segment } as const;
  if (file) return file.known ? { ...tag, notesFile: file.value } : { ...tag, notesUnmeasurable: true };
  if (messages.some((m) => !m.known)) return { ...tag, notesUnmeasurable: true };
  const texts = messages.map((m) => m.value);
  return { ...tag, notesText: texts.join("\n\n") };
}

/**
 * Every release and version tag a call makes: what it runs, not what it names. A good first one does not cover a thin
 * second one, so the guard looks at all of them.
 */
export function classifyReleaseCommands(command: string): ReleaseCommandClassification[] {
  const { runs, reason } = findReleaseRuns(command);
  const found = judgeGithubRuns(command).filter((c) => c.isRelease);
  if (runs.length > 0 || reason) found.unshift({ isRelease: true, kind: "semantic-release", segment: firstLine(command), runs, uncheckedReason: reason });
  return found;
}

/** The first of them. */
export const classifyReleaseCommand = (command: string): ReleaseCommandClassification => classifyReleaseCommands(command)[0] ?? NO_RELEASE;

// ────────────────────────────────────────────────────────────────────────
//  Notes-text extensiveness measurement
// ────────────────────────────────────────────────────────────────────────

export interface ExtensivenessMeasurement {
  ok: boolean;
  hasNarrative: boolean;
  hasPointForm: boolean;
  bulletCount: number;
  narrativeChars: number;
  reasons: string[];
}

const BULLET_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;

function splitLines(text: string): string[] {
  return (text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Point-form items in a text: lines that START a bullet, so a wrapped item counts
 * once. The only bullet counter; both the notes-text and the commit-body path use it.
 */
export function countBullets(text: string): number {
  return splitLines(text).filter((line) => BULLET_LINE.test(line)).length;
}

const HEADING_LINE = /^\s*#{1,6}\s/;
const LINK_REF_ONLY = /^\s*\[[^\]]+\]:\s/;

/**
 * Measure whether a release-notes body carries BOTH a narrative paragraph and a
 * point-form list. A "narrative paragraph" is a contiguous run of non-bullet,
 * non-heading prose reaching NARRATIVE_MIN_CHARS with ≥NARRATIVE_MIN_SENTENCES
 * sentence terminators.
 */
export function measureNotesExtensiveness(text: string): ExtensivenessMeasurement {
  const reasons: string[] = [];
  const lines = splitLines(text);

  const bulletCount = countBullets(text);
  let bestNarrativeChars = 0;
  let bestNarrativeSentences = 0;
  let paraChars = 0;
  let paraSentences = 0;

  /**
   * Does ANY paragraph qualify — not "does the LONGEST paragraph qualify".
   *
   * The previous form kept only the longest run and judged that one, so a long
   * low-sentence block MASKED a perfectly good narrative elsewhere in the notes. Real
   * false block: v27.0.1's notes carry a 4-sentence narrative, but their 11-row aligned
   * redaction table accumulates as a single 583-char "paragraph" whose only sentence
   * terminator is the full stop in "DR. EXAMPLE". Being longest, the table became the
   * paragraph under test and the release was refused for having no narrative.
   *
   * A guard that rejects correct notes is worse than one that misses: it teaches authors
   * to reach for the escape hatch, and the escape hatch then covers the real misses too.
   */
  let sawQualifyingParagraph = false;

  const flushParagraph = () => {
    if (paraChars >= NARRATIVE_MIN_CHARS && paraSentences >= NARRATIVE_MIN_SENTENCES) {
      sawQualifyingParagraph = true;
    }
    // Retained only to describe the near miss in the failure message. Prefer the run with
    // the most sentences, then the most characters: "583 chars / 1 sentence" pointed at a
    // table and told the author nothing about the prose they actually needed to fix.
    if (
      paraSentences > bestNarrativeSentences ||
      (paraSentences === bestNarrativeSentences && paraChars > bestNarrativeChars)
    ) {
      bestNarrativeChars = paraChars;
      bestNarrativeSentences = paraSentences;
    }
    paraChars = 0;
    paraSentences = 0;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (BULLET_LINE.test(line)) {
      flushParagraph();
      continue;
    }
    if (trimmed === "" || HEADING_LINE.test(line) || LINK_REF_ONLY.test(line)) {
      flushParagraph();
      continue;
    }
    // Prose line: accumulate into the current paragraph.
    paraChars += trimmed.length + 1;
    paraSentences += (trimmed.match(/[.!?](?:\s|$)/g) ?? []).length;
  }
  flushParagraph();

  const hasNarrative = sawQualifyingParagraph;
  const hasPointForm = bulletCount >= POINT_FORM_MIN_BULLETS;

  if (!hasNarrative) {
    reasons.push(
      `no narrative paragraph (needs ≥${NARRATIVE_MIN_CHARS} chars & ≥${NARRATIVE_MIN_SENTENCES} sentences of prose; longest run = ${bestNarrativeChars} chars / ${bestNarrativeSentences} sentences)`,
    );
  }
  if (!hasPointForm) {
    reasons.push(
      `no point-form list (needs ≥${POINT_FORM_MIN_BULLETS} bullet items; found ${bulletCount})`,
    );
  }

  return {
    ok: hasNarrative && hasPointForm,
    hasNarrative,
    hasPointForm,
    bulletCount,
    narrativeChars: bestNarrativeChars,
    reasons,
  };
}

// ────────────────────────────────────────────────────────────────────────
//  Commit-body inspection (semantic-release path)
// ────────────────────────────────────────────────────────────────────────

export interface CommitRecord {
  hash: string;
  subject: string;
  body: string;
}

export interface CommitBodyInspection {
  ok: boolean;
  releasableCount: number;
  totalBodyChars: number;
  richestBodyChars: number;
  /** Bullets across all releasable commit bodies, not per commit. */
  bulletCount: number;
  thinCommits: { hash: string; subject: string }[];
  reasons: string[];
  /** Why the measurement cannot be trusted. The hook stays fail-open; the release task stops. */
  problem?: string;
}

const RELEASABLE_TYPE = /^(?:feat|fix|perf)(?:\([^)]*\))?!?:/i;
const BREAKING_FOOTER = /(^|\n)BREAKING[ -]CHANGE:/;

/** Parse `git log --format=%H%x1f%s%x1f%b%x1e` output into records. */
export function parseGitLogRecords(raw: string): CommitRecord[] {
  return raw
    .split("\x1e")
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((r) => {
      const [hash = "", subject = "", body = ""] = r.split("\x1f");
      return { hash: hash.trim(), subject: subject.trim(), body: body.trim() };
    });
}

/** Pure analysis of commit records against the richness bar. */
export function analyzeCommitBodies(records: CommitRecord[]): CommitBodyInspection {
  const reasons: string[] = [];
  const releasable = records.filter(
    (c) => RELEASABLE_TYPE.test(c.subject) || BREAKING_FOOTER.test(`\n${c.body}`),
  );

  // Nothing releasable → semantic-release would no-op; nothing to enforce.
  if (releasable.length === 0) {
    return {
      ok: true,
      releasableCount: 0,
      totalBodyChars: 0,
      richestBodyChars: 0,
      bulletCount: 0,
      thinCommits: [],
      reasons: [],
    };
  }

  let total = 0;
  let richest = 0;
  let bullets = 0;
  const thin: { hash: string; subject: string }[] = [];
  for (const c of releasable) {
    const len = c.body.trim().length;
    total += len;
    richest = Math.max(richest, len);
    bullets += countBullets(c.body);
    if (len < COMMIT_THIN_BODY_CHARS) {
      thin.push({ hash: c.hash.slice(0, 8), subject: c.subject });
    }
  }

  const ok =
    total >= COMMIT_AGGREGATE_MIN_CHARS &&
    richest >= COMMIT_RICH_PARAGRAPH_MIN_CHARS &&
    bullets >= POINT_FORM_MIN_BULLETS;
  if (total < COMMIT_AGGREGATE_MIN_CHARS) {
    reasons.push(
      `releasable commit bodies total ${total} chars (need ≥${COMMIT_AGGREGATE_MIN_CHARS})`,
    );
  }
  if (richest < COMMIT_RICH_PARAGRAPH_MIN_CHARS) {
    reasons.push(
      `no releasable commit has a substantive body paragraph (longest = ${richest} chars, need ≥${COMMIT_RICH_PARAGRAPH_MIN_CHARS})`,
    );
  }
  if (bullets < POINT_FORM_MIN_BULLETS) {
    reasons.push(
      `releasable commit bodies carry ${bullets} bullet items in total (need ≥${POINT_FORM_MIN_BULLETS})`,
    );
  }

  return {
    ok,
    releasableCount: releasable.length,
    totalBodyChars: total,
    richestBodyChars: richest,
    bulletCount: bullets,
    thinCommits: thin,
    reasons,
  };
}

export type GitRunner = (args: string[]) => { ok: boolean; stdout: string };

/** Default git runner: spawn `git` in `cwd`. Fail-open (`ok:false`) on any error. */
function defaultGitRunner(cwd: string): GitRunner {
  return (args) => {
    try {
      const proc = Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
      return { ok: proc.exitCode === 0, stdout: proc.stdout.toString() };
    } catch {
      return { ok: false, stdout: "" };
    }
  };
}

/**
 * Inspect releasable commit bodies since the last tag. IO wrapper around the
 * pure analyzer. Injectable `run` for tests; defaults to a real git spawn.
 * Fail-open: any git failure → `ok:true` (never block on tooling error).
 */
export function inspectReleasableCommitBodies(cwd: string, run?: GitRunner): CommitBodyInspection {
  const git = run ?? defaultGitRunner(cwd);
  const describe = git(["describe", "--tags", "--abbrev=0"]);
  const lastTag = describe.ok ? describe.stdout.trim() : "";
  const range = lastTag ? `${lastTag}..HEAD` : "HEAD";
  const log = git(["log", range, "--no-merges", "--format=%H%x1f%s%x1f%b%x1e"]);
  if (!log.ok) {
    return {
      ok: true,
      releasableCount: 0,
      totalBodyChars: 0,
      richestBodyChars: 0,
      bulletCount: 0,
      thinCommits: [],
      reasons: [],
      problem: "git could not read the commits",
    };
  }
  const inspection = analyzeCommitBodies(parseGitLogRecords(log.stdout));
  if (!/^v?\d+\.\d+\.\d+/.test(lastTag)) inspection.problem = `the last tag is ${lastTag || "missing"}, not a release`;
  return inspection;
}

// ────────────────────────────────────────────────────────────────────────
//  Deny-message builders
// ────────────────────────────────────────────────────────────────────────

const HEADER = "[RELEASE-NOTES-GUARD] Release blocked — notes must be extensive and human-readable.";

const REQUIRED_BLOCK = `REQUIRED (every release, any bump):
  • A NARRATIVE PARAGRAPH — plain-English "why": the problem, the change, the impact.
  • A POINT-FORM LIST — ≥${POINT_FORM_MIN_BULLETS} bullets summarizing what changed (link each PR/issue).
  • Keep-a-Changelog categories where they fit (Added / Changed / Deprecated /
    Removed / Fixed / Security) + issue/PR links (Common Changelog audit trail).

Doctrine (mandatory format + workflow): ${DOCTRINE_DOC}`;

const FORMAT_BLOCK = `${REQUIRED_BLOCK}

Escape hatch (genuinely nothing to narrate — pure dep/chore bump):
  • add  RELEASE-NOTES-OK: <≥10-char reason>  to the command`;

export function buildNotesDenyMessage(
  segment: string,
  measurement: ExtensivenessMeasurement,
): string {
  const preview = segment.length > 120 ? segment.slice(0, 117) + "..." : segment;
  return `${HEADER}

BLOCKED: ${preview}
FAILED: ${measurement.reasons.join("; ")}

${FORMAT_BLOCK}`;
}

export function buildNotesAbsentDenyMessage(segment: string): string {
  const preview = segment.length > 120 ? segment.slice(0, 117) + "..." : segment;
  return `${HEADER}

BLOCKED: ${preview}
FAILED: no release notes supplied (no --notes / --notes-file, or --generate-notes only)

Provide extensive notes via  --notes-file <path>  pointing at a body that has:
${FORMAT_BLOCK}`;
}

export function buildCommitDenyMessage(
  segment: string,
  inspection: CommitBodyInspection,
): string {
  const preview = segment.length > 120 ? segment.slice(0, 117) + "..." : segment;
  const thin =
    inspection.thinCommits.length > 0
      ? `\nThin commits:\n` +
        inspection.thinCommits
          .slice(0, 10)
          .map((c) => `  • ${c.hash}  ${c.subject}`)
          .join("\n")
      : "";
  return `${HEADER}

BLOCKED: ${preview}
semantic-release derives notes from the BODIES of the feat/fix/perf (or BREAKING CHANGE)
commits since the last tag. Together they need substance AND a point-form list.
FAILED: ${inspection.reasons.join("; ")}${thin}

Fix, without rewriting published history:
  • Commits NOT yet on the release branch: put the missing text in the commit body
    (amend on the feature branch, or edit the squash message when merging).
  • Commits already on the release branch: do NOT amend, rebase or force-push. The
    totals run over every releasable commit since the last tag, so the next
    feat/fix/perf commit can carry the missing bullets in its body. A docs/chore
    commit or a notes file in the repository does not count.
  • Nothing further to ship: the escape below is the only way
    through. Say so in the reason, then replace the published body with full notes:
    gh release edit <tag> --notes-file <path>

${REQUIRED_BLOCK}

Escape hatch, one for the hook and for a release task that checks itself (cc-skills does):
  • RELEASE_NOTES_OK="<≥10-char reason>" <release command>
    (a RELEASE-NOTES-OK: comment passes the hook only, not the task)`;
}

/** Context attached to an allow, so a release nobody measured does not look approved. */
export function buildUncheckedNotice(reason: string): string {
  return `[RELEASE-NOTES-GUARD] NOT CHECKED, allowed: ${reason}, so this hook cannot tell which repository is released. The cc-skills release task checks itself. For any other repository, check that its feat/fix/perf commits since the last tag carry ≥${COMMIT_AGGREGATE_MIN_CHARS} characters and ≥${POINT_FORM_MIN_BULLETS} bullets in total.`;
}
