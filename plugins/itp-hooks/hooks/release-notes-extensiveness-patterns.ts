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
 *      are about to become immutable release notes. They are read from the repository
 *      the command runs in (`cd <dir> && …`), not from the session's directory.
 *
 * This module is PURE (the only IO is an injectable git runner used by
 * `inspectReleasableCommitBodies`, which defaults to a real `git` spawn, and the
 * directory check of the shared directory tracker; both are overridable in tests). The stdin/stdout wrapper lives in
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

import { resolve } from "node:path";
import { extractFlagValue, extractFlagValues } from "./lib/shell-arg-extractor.ts";
import { locateCommands, type DirectoryTrackerOptions } from "./lib/shell-command-directory-tracker.ts";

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
}

/** Values we cannot statically resolve (command substitution / variables). */
function isUnmeasurableValue(raw: string): boolean {
  return /\$\(|`|\$\{?[A-Za-z_]/.test(raw);
}

/** First line of the command, trimmed — used for the deny-message preview. */
function firstLine(command: string): string {
  const nl = command.indexOf("\n");
  return (nl === -1 ? command : command.slice(0, nl)).trim();
}

/** Is this command a semantic-release invocation (direct or via a wrapper)? */
function isSemanticReleaseCommand(command: string): boolean {
  const lower = command.toLowerCase();
  if (/\bsemantic-release\b/.test(lower)) return true;
  // Task-runner wrappers. `moon run repo:release-full` is this marketplace's
  // own entry point; the bare `<runner> run release…` shape is kept broad so a
  // consumer repo on a different orchestrator is still guarded.
  if (/\bmoon\s+run\s+[\w-]*:?release(?:[:-][\w-]+)?\b/.test(lower)) return true;
  // Direct task-file execution, e.g. `bash tasks/release/full`.
  if (/\btasks\/release\b/.test(lower)) return true;
  return false;
}

/** A semver token anywhere in a string (unanchored — command may be compound). */
const SEMVER_ANYWHERE = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/;

function classifyGhRelease(command: string): ReleaseCommandClassification {
  const segment = firstLine(command);
  // Notes may legitimately come from the tag message → measured on the tag path.
  if (extractFlagValue(command, ["--notes-from-tag"]).present) {
    return { isRelease: false };
  }
  const file = extractFlagValue(command, ["--notes-file", "-F"]);
  if (file.present && file.value) {
    if (isUnmeasurableValue(file.value)) {
      return { isRelease: true, kind: "gh-release-notes", segment, notesUnmeasurable: true };
    }
    return { isRelease: true, kind: "gh-release-notes", segment, notesFile: file.value };
  }
  const notes = extractFlagValue(command, ["--notes", "-n"]);
  if (notes.present) {
    if (notes.value === undefined || isUnmeasurableValue(notes.value)) {
      return { isRelease: true, kind: "gh-release-notes", segment, notesUnmeasurable: true };
    }
    return { isRelease: true, kind: "gh-release-notes", segment, notesText: notes.value };
  }
  // No --notes / --notes-file / --notes-from-tag → no body at all.
  // `--generate-notes` alone counts as absent (GitHub auto-list, no narrative).
  return { isRelease: true, kind: "gh-release-notes", segment, notesAbsent: true };
}

function classifyGitTag(command: string, afterTag: string): ReleaseCommandClassification {
  const segment = firstLine(command);
  const annotated =
    /(?:^|\s)(?:-a|-s|--annotate|--sign)(?=\s|$)/.test(afterTag) ||
    /(?:^|\s)(?:-m|--message|-F|--file)(?:=|\s)/.test(afterTag);
  if (!annotated) return { isRelease: false }; // lightweight/list/delete tag → not a release note
  if (!SEMVER_ANYWHERE.test(afterTag)) return { isRelease: false }; // non-semver tag → not a release

  const file = extractFlagValue(afterTag, ["-F", "--file"]);
  if (file.present && file.value) {
    if (isUnmeasurableValue(file.value)) {
      return { isRelease: true, kind: "git-tag-message", segment, notesUnmeasurable: true };
    }
    return { isRelease: true, kind: "git-tag-message", segment, notesFile: file.value };
  }
  const messages = extractFlagValues(afterTag, ["-m", "--message"]);
  if (messages.length > 0) {
    if (messages.some(isUnmeasurableValue)) {
      return { isRelease: true, kind: "git-tag-message", segment, notesUnmeasurable: true };
    }
    return { isRelease: true, kind: "git-tag-message", segment, notesText: messages.join("\n\n") };
  }
  // Annotated (-a/-s) but message via editor — cannot measure → allow.
  return { isRelease: false };
}

/**
 * Classify a full (possibly compound / multi-line) command. Detection runs over
 * the WHOLE command (not per-newline segments) so multi-line `--notes "…"` and
 * `-m "…"` bodies are not fragmented.
 */
export function classifyReleaseCommand(command: string): ReleaseCommandClassification {
  if (isSemanticReleaseCommand(command)) {
    return { isRelease: true, kind: "semantic-release", segment: firstLine(command) };
  }
  if (/\bgh\s+release\s+(?:create|edit)\b/.test(command)) {
    return classifyGhRelease(command);
  }
  const tagMatch = command.match(/\bgit\s+tag\b([\s\S]*)$/);
  if (tagMatch) {
    return classifyGitTag(command, tagMatch[1]);
  }
  return { isRelease: false };
}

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
  const lastTag = git(["describe", "--tags", "--abbrev=0"]);
  const range = lastTag.ok && lastTag.stdout.trim() ? `${lastTag.stdout.trim()}..HEAD` : "HEAD";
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
    };
  }
  return analyzeCommitBodies(parseGitLogRecords(log.stdout));
}

export interface ReleaseTargetInspection {
  /** The first repository whose pending commits fail the bar. */
  failing: { dir: string; inspection: CommitBodyInspection } | null;
  /** Why a release in the command was not measured, one entry per reason. */
  unchecked: string[];
}

/** `bash /elsewhere/tasks/release/full`: the script decides which repository it releases. */
function scriptOutsideDirectory(text: string, dir: string): boolean {
  const prefix = text.match(/(?:^|\s)(\S*\/)tasks\/release\b/)?.[1];
  if (prefix === undefined) return false;
  const root = resolve(dir, prefix);
  return dir !== root && !dir.startsWith(root === "/" ? root : `${root}/`);
}

/**
 * Measure every repository a semantic-release command runs in. The session's own directory answers
 * only for a command that stays there. A release that cannot be placed, or runs over ssh, is
 * reported as unchecked and never judged by a local folder that is not its target.
 */
export function inspectReleaseTargets(
  command: string,
  cwd: string,
  run?: (dir: string) => GitRunner,
  options?: DirectoryTrackerOptions,
): ReleaseTargetInspection {
  const locations = locateCommands(command, cwd, isSemanticReleaseCommand, options);
  const dirs = new Set<string>();
  const unchecked = new Set<string>();
  for (const at of locations) {
    if (at.kind === "remote") unchecked.add("it runs over ssh, in a repository on another machine");
    else if (at.kind === "unknown") unchecked.add(at.why);
    else if (scriptOutsideDirectory(at.text, at.dir)) unchecked.add("its release script lies outside the directory it is started from");
    else dirs.add(at.dir);
  }
  if (locations.length === 0) {
    // Only a comment or a heredoc names a release. Without a `cd` this is the session's directory.
    if (/\b(?:cd|pushd|ssh)\b/.test(command)) unchecked.add("no command in it could be identified as the release");
    else dirs.add(cwd);
  }
  for (const dir of dirs) {
    const inspection = inspectReleasableCommitBodies(dir, run?.(dir));
    if (!inspection.ok) return { failing: { dir, inspection }, unchecked: [...unchecked] };
  }
  return { failing: null, unchecked: [...unchecked] };
}

/** Context attached to an allow, so a release nobody measured does not look approved. */
export function buildUncheckedNotice(reasons: readonly string[]): string {
  return `[RELEASE-NOTES-GUARD] NOT CHECKED, allowed anyway: ${reasons.join("; ")}. The guard could not measure the commits this command would release. If this is a release, check it yourself: the feat/fix/perf commits since the last tag need ≥${COMMIT_AGGREGATE_MIN_CHARS} characters and ≥${POINT_FORM_MIN_BULLETS} bullets in total. To have it checked, run it as: cd <literal existing path> && <release command>`;
}

// ────────────────────────────────────────────────────────────────────────
//  Deny-message builders
// ────────────────────────────────────────────────────────────────────────

const HEADER = "[RELEASE-NOTES-GUARD] Release blocked — notes must be extensive and human-readable.";

const FORMAT_BLOCK = `REQUIRED (every release, any bump):
  • A NARRATIVE PARAGRAPH — plain-English "why": the problem, the change, the impact.
  • A POINT-FORM LIST — ≥${POINT_FORM_MIN_BULLETS} bullets summarizing what changed (link each PR/issue).
  • Keep-a-Changelog categories where they fit (Added / Changed / Deprecated /
    Removed / Fixed / Security) + issue/PR links (Common Changelog audit trail).

Doctrine (mandatory format + workflow): ${DOCTRINE_DOC}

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
  dir?: string,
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

BLOCKED: ${preview}${dir ? `\nMEASURED: the repository at ${dir}` : ""}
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
  • Nothing further to ship: the RELEASE-NOTES-OK escape below is the only way
    through. Say so in the reason, then replace the published body with full notes:
    gh release edit <tag> --notes-file <path>

${FORMAT_BLOCK}`;
}
