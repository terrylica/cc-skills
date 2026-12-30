# Release-Notes Extensiveness Guard

**Hook**: `pretooluse-release-notes-extensiveness-guard.ts` (matcher `Bash`) **Classifier**: `release-notes-extensiveness-patterns.ts` (pure, unit-tested) **Doctrine SSoT**: `~/.claude/skills/release-notes/references/doctrine.md` **ADR**: [/docs/adr/2026-07-21-release-notes-extensiveness-guard.md](/docs/adr/2026-07-21-release-notes-extensiveness-guard.md)

## Policy

Every semantic-release release — any repo, any bump — must ship notes that carry **both** a narrative paragraph (the _why_) **and** a point-form list (the _what_). Terse commit-dump releases (a bare `Bug Fixes` / `Features` one-liner list) are blocked. Full rationale + mandatory format live in the doctrine SSoT.

## Interception points and criteria

| Command                                                                    | Measured                                        | Blocked when                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- |
| `gh release create` / `gh release edit`                                    | `--notes` / `-n` / `--notes-file` / `-F` text   | missing a narrative paragraph OR fewer than 4 bullets, or no notes at all |
| `git tag -a/-s/-m/-F <semver>`                                             | the annotated-tag message                       | same narrative + point-form bar                                           |
| a command that runs `semantic-release` or a `release` / `release-*` task   | releasable commit **bodies** since the last tag | bodies collectively thin, OR fewer than 4 bullets in total                |

For semantic-release, "releasable" = commits whose subject is `feat`/`fix`/`perf` (optional scope, optional `!`) or whose body carries a `BREAKING CHANGE:` footer. Notes are derived from those bodies, so that is what the guard measures. The bullets are counted in total across those commits, not per commit, with the same `countBullets` the notes-text path uses. A bullet line in a `docs`, `chore` or other non-releasable commit does not count, although this repository's own release rules publish those types too.

### When the commits are already on main

Published commits are never amended to satisfy this guard. The totals run over everything since the last tag, so there are two ways forward:

- **Another `feat`/`fix`/`perf` change is due**: carry the missing bullets in that commit's body.
- **Nothing further to ship**: `RELEASE_NOTES_OK="<reason>"` is the only way through. A curated notes file is not read on this path. After the release, replace the published body with full notes (`gh release edit <tag> --notes-file <path>`, or `bash tasks/release/augment` here), which this guard measures.

### What the hook judges, and what it leaves alone

The hook sees only the typed command, so it judges a semantic-release command only when it is sure which repository is released.

- **Measured** in the session's directory: a plain release run, such as `moon run repo:release-full` or `npx semantic-release`, also behind assignments, `nohup`, `bash -c` or `op run --`. Thin bodies are denied. A dry run, `release-status` or `release-preflight` publishes nothing, so there the same finding is a warning.
- **Allowed with a `NOT CHECKED` notice** in the agent's context: any earlier `cd`, `pushd` or `popd` in the line, a directory flag (`env -C`, `yarn --cwd`, `pueue add -w`, …), a release script in another directory, `ssh`, or a release script written by a heredoc in a command that also runs a script file. The test is deliberately crude and never works out the real target.
- **Ignored**: text that only names a release (`cat tasks/release/full`, `grep`, commit messages, pull request and agent message bodies, heredocs written to a file), and `semantic-release --version`. Runs are found with the shared shell walker, not by text.

A GitHub release or a version tag is found by its text anywhere in the call. Since 2026-12-30 there is one exception, the **plain call**: every program in it is on a short list (`PLAIN_PROGRAMS`: `gh`, `git`, `orca`, `cat`, `sed`, …), and none of them runs text it is given. There each release is judged by its own words, so a message or a note that names one does not count, a good first release does not cover a thin second one, and asking for help passes. A shell, an interpreter, `eval`, a script, an unknown program or wrapper, a program held in a variable, or a call that cannot be read to its end makes the call not plain, and then the old rule holds: a sample in a Python program is refused too. Write such a text with the Write or Edit tool. The refusal shows the release that is at fault.

A command that names a release, shows no run and cannot be read to its end (an unclosed quote) gets the notice too.

### The check inside cc-skills' own release task

`scripts/check-release-notes.ts` runs the same inspection inside the release, in the repository being released, so every case the hook leaves alone is still covered **for this repository**. It fails closed: unreadable git, or a last tag that is not a release, stops the release. See [docs/RELEASE.md](../../../docs/RELEASE.md#extensive-release-notes).

### What neither sees

Releases of **other** repositories that the notice only mentions, and shapes the hook does not recognise at all: a release inside another script, `make` or `npm run` target, `eval`, `cat script | bash`, a semantic-release command held in a variable, a command sent to a `tmux` or Orca terminal, a release whose words an interpreter gets as a list (`["gh", "release", …]`), or anything a person types. Notes held in a variable or a substitution cannot be measured and pass, also when the same call sets the variable; so does a notes file that is no ordinary file. Of a notes file the first 1 MB is measured.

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
- No releasable commits for the semantic-release path → allow (semantic-release would no-op anyway).

## Escape hatch

For a genuinely un-narratable release (pure dependency/chore bump, re-tag). Both forms need a reason of at least 10 characters.

- **semantic-release**: `RELEASE_NOTES_OK="<reason>" <release command>`. The hook accepts it and the release task reads the same variable and prints the reason, so one escape serves both. Over `ssh`, set it on the remote side.
- **`gh release` and `git tag`**: `RELEASE-NOTES-OK: <reason>` anywhere in the command. On a semantic-release command this comment passes the hook but never reaches the task. Registered in the canonical marker registry ([`lib/escape-hatch-marker-registry-iter111.ts`](../hooks/lib/escape-hatch-marker-registry-iter111.ts)) (CASE_SENSITIVE, FILE_WIDE, ≥10-char reason).

## Tests

`pretooluse-release-notes-extensiveness-guard.test.ts` — pure classifier + measurers + subprocess wiring (block/allow/escape/fail-open, semantic-release commit inspection via an injected git runner, and which commands count as a run). `scripts/check-release-notes.test.ts` — the release task's check, against throwaway repositories with every publishing step stubbed.
