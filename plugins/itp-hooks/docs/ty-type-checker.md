# ty Type Checker Configuration

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Hooks: [`posttooluse-ty-type-check.ts`](../hooks/posttooluse-ty-type-check.ts) (subhook `ty-type-check` of the [PostToolUse Write/Edit orchestrator](./posttooluse-write-edit-orchestrator.md), orchestrator timeout 5000 ms) and [`stop-ty-project-check.ts`](../hooks/stop-ty-project-check.ts) (run by `stop-orchestrator.ts` as `ty-check`, 15000 ms).

## Two levels

ty runs **per-file** on every `.py`/`.pyi` edit (PostToolUse) and **project-wide** at the end of a turn in which Python files were edited (Stop hook). Both argument vectors live in [`lib/stop-ty-project-check-args.ts`](../hooks/lib/stop-ty-project-check-args.ts), and neither passes `--python-version`:

| Level               | Command                                         |
| ------------------- | ----------------------------------------------- |
| Per-file (edit)     | `ty check <file> --output-format gitlab`        |
| Project-wide (Stop) | `ty check . --output-format gitlab --exit-zero` |

Both run in the session's working directory, so ty resolves the same Python version for each: `ty.toml` → `requires-python` → active env → ty's 3.14 default. Leaving the version to ty is what makes a repository's own pin win (issue #157); a command-line flag would override it. The per-file check used to force `--python-version 3.14`, which disagreed with the Stop check on any repository pinned below 3.14.

## Reading ty's output

Both hooks ask for ty's GitLab Code Quality report and read it with [`lib/ty-diagnostics.ts`](../hooks/lib/ty-diagnostics.ts). It is JSON (`[]` when the code is clean, one object with rule, severity and location per diagnostic), so a change in ty's wording cannot break the count. Until 2027-01 the hooks counted `: error:` in the concise text, ty prints `a.py:1:10: error[invalid-assignment] ...`, and so the Stop check never reported anything and the per-file check always said "0 warning(s)". Measured on ty 0.0.64 and 1.5.0.

The exit code alone is not enough: the Stop check passes `--exit-zero`, and whether warnings alone give 0 or 1 depends on ty's version and configuration. It does mark ty's own failures (2 for a bad option or configuration, 101 for a bug in ty). Those, a run stopped by a signal, a timeout, and output that is not the report are reported as "ty did not run", never as silence:

- per file: one message per session, because the cause usually stays and would return after every edit;
- project-wide: one line at the end of each turn that edited Python.

## Recommended ty.toml

Projects using ty should pin the version in `ty.toml` so manual `ty check` runs and the Stop hook agree:

```toml
[environment]
python-version = "3.14"

[terminal]
output-format = "concise"
```

## Per-file check

- Skips paths under `/.venv/` or `/node_modules/`, throwaway files in temp directories, and files no longer on disk.
- If `ty` is not installed, shows an install reminder (`uv tool install ty`) once per session, and nothing after that. Until 2026-10-17 this did not work through the resource guard: the guard runs the tool as `sh -c 'ulimit -t N; exec "$@"'`, so a missing `ty` was sh's exit 127 rather than a spawn failure, and "/bin/sh: 1: exec: ty: not found" was reported as ty output after every Python edit. The shared helper now resolves the program on PATH before wrapping it (and treats a guarded exit 127 with "not found" the same way), so a missing tool is `spawnFailed` again. The Stop-hook check tests `which ty` first and was already silent.
- The subprocess has its own 4000 ms limit. A timeout and a failure of ty itself are reported once per session (see above).
- Real diagnostics are shown to Claude as additional context with an error/warning summary line, errors first, capped at 30 lines of 240 characters and truncated below Claude Code's 10,000-character hook-output limit.

## Resource guard

Both levels spawn ty through the shared async helper with `residentMemoryGuardedToolName: "ty"`, so they get the machine-wide concurrency slots and RSS watchdog described in [subprocess-resource-guard.md](./subprocess-resource-guard.md). When every slot is busy the check is skipped quietly. A watchdog memory kill is **not** swallowed: both hooks report it with the observed peak, because silence after such a kill is how the 2026-07-30 freeze recurred.

## Gate File Mechanism

The gate is per session ([`lib/ty-edit-gate.ts`](../hooks/lib/ty-edit-gate.ts)). The PostToolUse hook touches `/tmp/.claude-ty-edits-<uid>/<session_id>.edited` (one directory per user: on a shared host another account cannot write into yours) after each eligible `.py`/`.pyi` edit. The Stop hook reads `session_id` from its own Stop payload, a common input field on every hook event ([hooks reference, "Common input fields"](https://code.claude.com/docs/en/hooks#common-input-fields)), which `stop-orchestrator.ts` forwards to the subhook's stdin unchanged. It runs only if **its own** `<session_id>.edited` exists, `ty` is on `PATH` (no install reminder at exit), and the working directory has a `pyproject.toml` or a top-level `.py` file. It deletes only that one file, before the run, so that a check that is killed does not come back every turn; other sessions' gates are never read or removed.

A session id that is missing, or not a plain file-name token, means there is no gate: the PostToolUse hook writes none, and the Stop hook skips the check and deletes nothing. A shared fallback name such as `unknown.edited` would be consumed by whichever session stopped next, which is the cross-session behaviour this design removes. Skipping costs one advisory check; the per-file check still ran on every edit.

Before this change, the Stop hook ran when the directory held any session's gate and then deleted the whole directory, so one session's exit both ran a check for edits it never made and discarded every other session's pending check.

`CLAUDE_TY_EDIT_GATE_DIR` overrides the directory; tests use it so they never touch the live one.

The Stop hook's result is the error, warning and file counts plus the first 10 diagnostics, errors first. `stop-orchestrator.ts` writes it to stderr, so a person can read it in the transcript, it does not enter Claude's context, and it cannot block a turn. ty gets 12 s, less than the 15 s after which the orchestrator kills the whole subhook, so that a timeout is reported and no ty process is left behind. Measured through the hook on an Apple-silicon Mac: 0.3 to 0.5 s for projects of about 120 to 300 Python files, 1.5 s (ty 1.5.0) and 3.3 s (ty 0.0.64) for one of about 1,500.

## Code

The per-file classifier is `classifyTyPythonTypeCheckOnEditedFileForPostToolUseOrchestrator`, exported to the orchestrator under the alias `classifyTyTypeCheckForPostToolUseOrchestrator`. The file also runs standalone through its `import.meta.main` guard.
