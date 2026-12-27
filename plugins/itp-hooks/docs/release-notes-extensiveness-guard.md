# Release-Notes Extensiveness Guard

**Hook**: `pretooluse-release-notes-extensiveness-guard.ts` (matcher `Bash`) **Classifier**: `release-notes-extensiveness-patterns.ts` (pure, unit-tested) **Doctrine SSoT**: `~/.claude/skills/release-notes/references/doctrine.md` **ADR**: [/docs/adr/2026-07-21-release-notes-extensiveness-guard.md](/docs/adr/2026-07-21-release-notes-extensiveness-guard.md)

## Policy

Every semantic-release release — any repo, any bump — must ship notes that carry **both** a narrative paragraph (the _why_) **and** a point-form list (the _what_). Terse commit-dump releases (a bare `Bug Fixes` / `Features` one-liner list) are blocked. Full rationale + mandatory format live in the doctrine SSoT.

## Interception points and criteria

| Command                                                                    | Measured                                        | Blocked when                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- |
| `gh release create` / `gh release edit`                                    | `--notes` / `-n` / `--notes-file` / `-F` text   | missing a narrative paragraph OR fewer than 4 bullets, or no notes at all |
| `git tag -a/-s/-m/-F <semver>`                                             | the annotated-tag message                       | same narrative + point-form bar                                           |
| `semantic-release`, `npx/bunx semantic-release`, `moon run repo:release-*` | releasable commit **bodies** since the last tag | bodies collectively thin, OR fewer than 4 bullets in total                |

For semantic-release, "releasable" = commits whose subject is `feat`/`fix`/`perf` (optional scope, optional `!`) or whose body carries a `BREAKING CHANGE:` footer. Notes are derived from those bodies, so that is what the guard measures. The bullets are counted in total across those commits, not per commit, with the same `countBullets` the notes-text path uses. A bullet line in a `docs`, `chore` or other non-releasable commit does not count, although this repository's own release rules publish those types too.

### When the commits are already on main

Published commits are never amended to satisfy this guard. The totals run over everything since the last tag, so there are two ways forward:

- **Another `feat`/`fix`/`perf` change is due**: carry the missing bullets in that commit's body.
- **Nothing further to ship**: `RELEASE-NOTES-OK: <reason>` is the only way through. A curated notes file is not read on this path. After the release, replace the published body with full notes (`gh release edit <tag> --notes-file <path>`, or `bash tasks/release/augment` here), which this guard measures.

### Which repository is measured

The one the release command runs in, which is often not the session's directory. [`lib/shell-command-directory-tracker.ts`](../hooks/lib/shell-command-directory-tracker.ts) follows the command text, runs nothing, and reports one of three answers for each release command in it:

- **A directory**: the guard measures it, and a denial names it in its `MEASURED:` line. Covers no `cd` at all (the session's directory) and literal existing paths: `cd`, `pushd` and `popd` in sequence, quoted, relative, `~`, `$HOME`; `( … )` and `$( … )`; `bash -c`, `eval`, `pueue add -w` and heredocs fed to a shell; `env -C`, `git -C`, `make -C`, `yarn --cwd`, `bunx --cwd` and similar flags.
- **Unknown**: the guard allows, with a `NOT CHECKED` notice in the agent's context. A variable, a command substitution, a missing folder, `cd -`, a `cd` that runs only if something else succeeds, `case`, functions, or a release script in another folder (`bash /elsewhere/tasks/release/full`).
- **Remote** (`ssh`): allowed with the same notice, never judged by a local folder.

The guard never falls back to the session's directory when the answer is unknown: that denied good releases and passed thin ones, depending on where the session stood. Several releases in one command are all measured, and the first that fails is denied.

### What this path cannot see

- A release started inside another script, or by hand in a terminal.
- What an `ssh` release publishes: the notice says so, nothing more.
- Commits the same command fetches first (`cd <dir> && git pull && …`): the hook runs before the command, so it measures the repository as it stands.

## Thresholds (tunable — top of the patterns file)

| Constant                          | Default | Meaning                                         |
| --------------------------------- | ------- | ----------------------------------------------- |
| `NARRATIVE_MIN_CHARS`             | 240     | longest prose paragraph must reach this         |
| `NARRATIVE_MIN_SENTENCES`         | 3       | …and hold this many sentence terminators        |
| `POINT_FORM_MIN_BULLETS`          | 4       | minimum bullet items, on both paths             |
| `COMMIT_AGGREGATE_MIN_CHARS`      | 400     | sum of releasable commit body chars             |
| `COMMIT_RICH_PARAGRAPH_MIN_CHARS` | 160     | at least one commit body must reach this        |
| `COMMIT_THIN_BODY_CHARS`          | 160     | a releasable commit shorter than this is "thin" |

## Allowed / fail-open

- Not a release/tag command → allow (fast-path keyword gate: `gh`/`git`/`release`).
- Notes value is a `$(…)` command substitution, backticks, or `$VAR` → allow (cannot prove thinness).
- `--notes-file` path unreadable, or any git/parse error → allow (fail-open).
- `gh release … --notes-from-tag` → allow here (the tag message is measured on the `git tag` path instead).
- The repository a semantic-release command runs in cannot be determined, or is on another machine → allow with a visible `NOT CHECKED` notice.
- No releasable commits for the semantic-release path → allow (semantic-release would no-op anyway).

## Escape hatch

`RELEASE-NOTES-OK: <≥10-char reason>` anywhere in the command — for a genuinely un-narratable release (pure dependency/chore bump, re-tag). Reason-gated so the bypass is deliberate. Registered in the canonical marker registry ([`lib/escape-hatch-marker-registry-iter111.ts`](../hooks/lib/escape-hatch-marker-registry-iter111.ts)) (CASE_SENSITIVE, FILE_WIDE, ≥10-char reason).

## Tests

`pretooluse-release-notes-extensiveness-guard.test.ts` — pure classifier + measurers + subprocess wiring (block/allow/escape/fail-open, semantic-release commit inspection via an injected git runner, and real temporary repositories for the thin-session/rich-target cases). `lib/shell-command-directory-tracker.test.ts` — which directory each command shape runs in.
