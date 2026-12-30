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

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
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

/** Allow, with a message the agent sees. */
function allowWithNotice(additionalContext: string): void {
  output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext } });
}

/** More than this is not read; GitHub itself takes at most 125,000 characters. */
const MAX_NOTES_BYTES = 1_000_000;

/** The start of a notes file, or null when it is no ordinary file. Opened without waiting: a pipe would block the hook. */
function readNotesFile(path: string, cwd?: string): string | null {
  let file: number | undefined;
  try {
    file = openSync(isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path), constants.O_RDONLY | constants.O_NONBLOCK);
    const found = fstatSync(file);
    if (!found.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(found.size, MAX_NOTES_BYTES));
    return bytes.toString("utf8", 0, readSync(file, bytes));
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** The refusal of one GitHub release or version tag, or null. What cannot be measured passes. */
function refusalForNotes(release: ReleaseCommandClassification, command: string, cwd?: string): string | null {
  const segment = release.segment ?? command;
  if (release.notesUnmeasurable) return null;
  if (release.notesAbsent) return buildNotesAbsentDenyMessage(segment);
  const notes = release.notesText ?? (release.notesFile ? readNotesFile(release.notesFile, cwd) : null);
  if (notes === null) return null;
  const measurement = measureNotesExtensiveness(notes);
  return measurement.ok ? null : buildNotesDenyMessage(segment, measurement);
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
  if (hasFileWideEscapeHatchMarkerInContent(command, RELEASE_NOTES_OK)) {
    allow();
    return;
  }

  const releases = classifyReleaseCommands(command);

  // ---- semantic-release: inspect commit bodies (the notes source) --------
  const verdict = releases.find((release) => release.kind === "semantic-release");
  if (verdict) {
    if (hasEnvironmentEscape(command)) {
      allow();
      return;
    }
    const here = (verdict.runs ?? []).filter((run) => run.inSessionDirectory);
    const inspection = here.length > 0 ? inspectReleasableCommitBodies(input.cwd ?? process.cwd()) : null;
    if (inspection && !inspection.ok) {
      const message = buildCommitDenyMessage(verdict.segment ?? command, inspection);
      if (here.some((run) => run.publishes)) deny(message);
      else allowWithNotice(`WARNING only, nothing is published by this command.\n${message.replace("BLOCKED:", "COMMAND:")}`);
    } else if (verdict.uncheckedReason) {
      allowWithNotice(buildUncheckedNotice(verdict.uncheckedReason));
    } else {
      allow();
    }
    return;
  }

  // ---- gh release / git tag: measure the notes of each, the first refusal decides
  for (const release of releases) {
    const refusal = refusalForNotes(release, command, input.cwd);
    if (refusal !== null) {
      deny(refusal);
      return;
    }
  }
  allow();
}

// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((err) => {
  trackHookError(HOOK_NAME, err instanceof Error ? err.message : String(err));
  allow();
});
