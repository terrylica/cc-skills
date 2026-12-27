#!/usr/bin/env bun
/**
 * Refuse a release whose commit bodies would make thin notes, before anything is versioned.
 *
 * Runs inside the release, in the repository being released, so it cannot measure the wrong one
 * the way a hook on the typed command can. The bar is the release-notes guard's own, imported.
 * Unlike that hook it fails closed: commits it cannot read stop the release.
 *
 * Usage: bun scripts/check-release-notes.ts [--warn]
 *   --warn            report only, exit 0 (dry run, status, preflight: nothing is published)
 *   RELEASE_NOTES_OK  release anyway, for this written reason (at least 10 characters)
 */

import {
  buildCommitDenyMessage,
  inspectReleasableCommitBodies,
  isEscapeReason,
} from "../plugins/itp-hooks/hooks/release-notes-extensiveness-patterns.ts";

const inspection = inspectReleasableCommitBodies(process.cwd());
const escape = process.env.RELEASE_NOTES_OK;

if (inspection.ok && !inspection.problem) {
  console.log(`✓ Release notes: ${inspection.bulletCount} bullets in ${inspection.releasableCount} feat/fix/perf commit(s) since the last tag`);
  process.exit(0);
}

console.error(
  inspection.problem
    ? `✗ Release notes not checked: ${inspection.problem}. Fetch the full history and its tags, or set RELEASE_NOTES_OK="<reason, 10+ characters>".`
    : buildCommitDenyMessage("this release", inspection),
);
if (process.argv.includes("--warn")) {
  console.error("⚠ Warning only: nothing is published here, but a release of these commits would stop.");
} else if (isEscapeReason(escape)) {
  console.error(`⚠ Releasing anyway, RELEASE_NOTES_OK: ${escape?.trim()}`);
} else {
  if (escape !== undefined) console.error("✗ RELEASE_NOTES_OK is set, but its reason is shorter than 10 characters.");
  process.exit(1);
}
