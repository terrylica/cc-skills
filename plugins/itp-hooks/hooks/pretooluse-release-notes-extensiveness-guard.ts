#!/usr/bin/env bun
/**
 * PreToolUse hook: Release-Notes Extensiveness Guard
 *
 * Hard-blocks release/tag-publishing commands whose notes are not extensive and
 * human-readable. Every release — any repo, any bump — must carry BOTH a
 * narrative paragraph (the "why") AND a point-form summary. Terse commit-dump
 * releases (opendeviationbar v13.79.0 style) are blocked.
 *
 * Interception points (see release-notes-extensiveness-patterns.ts):
 *   - gh release create|edit  → measure inline --notes / --notes-file text
 *   - git tag -a/-s/-m/-F <semver>  → measure the annotated-tag message
 *   - semantic-release / moon run repo:release-*  → inspect releasable commit bodies,
 *     only for a real run in the session's own repository; otherwise a NOT CHECKED notice
 *
 * Escape hatch: add `RELEASE-NOTES-OK: <≥10-char reason>` to the command for a
 * genuinely un-narratable release (pure dependency/chore bump). On a semantic-release
 * command use `RELEASE_NOTES_OK="<reason>"`, which the release task reads too.
 *
 * Fail-open: any parse/logic/IO error allows the command (never blocks work).
 *
 * Doctrine SSoT: ~/.claude/skills/release-notes/references/doctrine.md
 * ADR: /docs/adr/2026-07-21-release-notes-extensiveness-guard.md
 * Spoke: plugins/itp-hooks/docs/release-notes-extensiveness-guard.md
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { allow, deny, output, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";
import { hasFileWideEscapeHatchMarkerInContent } from "./lib/escape-hatch-marker-detection-iter107.ts";
import {
  classifyReleaseCommands,
  measureNotesExtensiveness,
  inspectReleasableCommitBodies,
  buildNotesDenyMessage,
  buildNotesAbsentDenyMessage,
  buildCommitDenyMessage,
  buildUncheckedNotice,
  hasEnvironmentEscape,
  type ReleaseCommandClassification,
} from "./release-notes-extensiveness-patterns.ts";

const HOOK_NAME = "release-notes-extensiveness-guard";

/** Reason-gated escape hatch (≥10 chars of justification after the colon). */
const RELEASE_NOTES_OK = {
  markerNameTokenIncludingSuffix: "RELEASE-NOTES-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
} as const;

/** Fast-path: if none present, no release/tag tool is involved. */
const FAST_PATH_KEYWORDS = ["gh", "git", "release"];

function isException(command: string): boolean {
  return hasFileWideEscapeHatchMarkerInContent(command, RELEASE_NOTES_OK);
}

/** Allow, with a message the agent sees. */
function allowWithNotice(additionalContext: string): void {
  output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext } });
}

/** Larger files are no release notes; GitHub itself takes at most 125,000 characters. */
const MAX_NOTES_BYTES = 1_000_000;

/** The notes file, or null when it cannot be measured. A pipe or a device would block the hook, so only ordinary files. */
function readNotesFile(path: string, cwd?: string): string | null {
  try {
    const abs = isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path);
    const found = statSync(abs);
    return found.isFile() && found.size <= MAX_NOTES_BYTES ? readFileSync(abs, "utf8") : null;
  } catch {
    return null;
  }
}

interface Answer {
  refusal?: string;
  notice?: string;
}

/** semantic-release takes its notes from the commit bodies. */
function judgeSemanticRelease(release: ReleaseCommandClassification, command: string, cwd: string): Answer {
  if (hasEnvironmentEscape(command)) return {};
  const here = (release.runs ?? []).filter((run) => run.inSessionDirectory);
  const inspection = here.length > 0 ? inspectReleasableCommitBodies(cwd) : null;
  if (inspection && !inspection.ok) {
    const message = buildCommitDenyMessage(release.segment ?? command, inspection);
    if (here.some((run) => run.publishes)) return { refusal: message };
    return { notice: `WARNING only, nothing is published by this command.\n${message.replace("BLOCKED:", "COMMAND:")}` };
  }
  return release.uncheckedReason ? { notice: buildUncheckedNotice(release.uncheckedReason) } : {};
}

/** A GitHub release or a version tag carries its notes itself. What cannot be measured passes. */
function judgeNotes(release: ReleaseCommandClassification, command: string, cwd?: string): Answer {
  const segment = release.segment ?? command;
  if (release.notesUnmeasurable) return {};
  if (release.notesAbsent) return { refusal: buildNotesAbsentDenyMessage(segment) };
  const notes = release.notesText ?? (release.notesFile ? readNotesFile(release.notesFile, cwd) : null);
  if (notes === null) return {};
  const measurement = measureNotesExtensiveness(notes);
  return measurement.ok ? {} : { refusal: buildNotesDenyMessage(segment, measurement) };
}

export async function main() {
  const input = await parseStdinOrAllow(HOOK_NAME);
  if (!input) return;

  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") {
    allow();
    return;
  }

  const command = tool_input.command || "";
  if (!command.trim()) {
    allow();
    return;
  }

  const lower = command.toLowerCase();
  if (!FAST_PATH_KEYWORDS.some((kw) => lower.includes(kw))) {
    allow();
    return;
  }
  if (isException(command)) {
    allow();
    return;
  }

  // Every release of the call is judged; the first refusal decides, and a notice is only given when none is refused.
  let notice: string | undefined;
  for (const release of classifyReleaseCommands(command)) {
    const answer = release.kind === "semantic-release" ? judgeSemanticRelease(release, command, input.cwd ?? process.cwd()) : judgeNotes(release, command, input.cwd);
    if (answer.refusal !== undefined) {
      deny(answer.refusal);
      return;
    }
    notice ??= answer.notice;
  }
  if (notice === undefined) allow();
  else allowWithNotice(notice);
}

// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((err) => {
  trackHookError(HOOK_NAME, err instanceof Error ? err.message : String(err));
  allow();
});
