# long-job-pueue-guard

**Hook:** `hooks/pretooluse-long-job-pueue-guard.ts` · **Detector:** `hooks/lib/long-job-outside-pueue-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** `LONG-JOB-OK: <reason of 10+ characters>` · **Default:** off · **Fails:** open

On a host that opts in, denies a Bash command that starts a long job directly instead of through pueue.

## Opt-in (off by default)

Either of these, following the `ITP_REMOTE_HOSTS` pattern of the pueue-local guard (env var first, then a config file):

- `ITP_HOOKS_REQUIRE_PUEUE=1` (also `true`, `yes`, `on`). Any other non-empty value turns the guard off, even if the file exists.
- an `itp-hooks/require-pueue` file under `${XDG_CONFIG_HOME:-~/.config}` (an empty file is enough).

With neither, the guard allows everything, so a laptop or CI machine is unaffected.

## What it denies

| Form                                                                                                                        | Notes                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pytest`, `python -m pytest`, `uv run pytest`, `uvx pytest`                                                                 | whole-suite runs; not with a node id (`f.py::t`), `-k`, `--collect-only`/`--co`, `--help`, `--version`, `--fixtures`                                                                                                  |
| `python[3] <script>`, `python -m <module>`, `uv run [python] <script>`                                                      | script or module name has a whole-word part `train`, `training`, `trainer`, `backfill`, `sweep`, `finetune`, `populate`, `bulk-load/insert/import`; `test_*` files and `--help`/`-h`/`--dry-run`/`--version` excluded |
| `cargo build --release` / `-r`                                                                                              | also with `+toolchain`                                                                                                                                                                                                |
| `aria2c`; `hf download` / `huggingface-cli download`; `wget` with `-c`, `-m`, `-r`, `--continue`, `--mirror`, `--recursive` | long downloads                                                                                                                                                                                                        |

The list is short on purpose: a false negative costs a missed queue, a false positive blocks ordinary work.

## What it never touches

Anything already under `pueue add`, `memjob` or `systemd-run`, because the wrapped command is an argument of those programs and is not visited. `moon run repo:check` and `moon run <project>:check` are never flagged either: the gate already routes pytest through memjob and must not be wrapped in it again. Also skipped: commands inside `ssh host '…'` (another machine), `python -c` snippets, and mere mentions (quoted arguments, comments, heredocs written to files, `gh` bodies).

## Escape

`# LONG-JOB-OK: <reason of 10+ characters>` anywhere in the command; a bare marker does not count. Each use is written to the hook log (`long-job-pueue-guard`).

## Relation to pueue-wrap-guard

`pretooluse-pueue-wrap-guard.ts` is active on every host where the pueue daemon answers; it is the last PreToolUse entry and rewrites a short allowlist of long commands (`LONG_RUNNING_PATTERNS`: populate/bulk/cache scripts, `--phase N`, loops over python or `uv run`) into `pueue add` through `updatedInput`. This guard runs earlier, inside the Bash orchestrator. Claude Code keeps one `updatedInput` and resolves parallel decisions deny > ask > allow, so a deny here would beat the wrap guard's rewrite. The two therefore share one definition of "long":

- **Handled by the wrap guard, so allowed here:** whatever `shouldWrap()` accepts (imported, not copied) while the daemon is up and the default group is not paused, and a backgrounded cargo command (`cargoCommandNeedsPueueIsolation()`), which that guard queues too. The rewrite is never blocked.
- **Everything else on this guard's list** (whole-suite pytest, training/backfill scripts outside the wrap allowlist, foreground `cargo build --release`, long downloads) is denied, because the wrap guard leaves it alone. With the daemon down or the group paused the wrap guard passes commands through, so this guard denies those too.
- `# PUEUE-WRAP` forces wrapping, so it is allowed here; `# PUEUE-SKIP` turns wrapping off, so the guard judges the command itself. A backgrounded (`&`, `nohup`) job is never wrapped and is denied here.

The wrap allowlist is not widened: adding pytest or release builds to it would start auto-queuing them on every host, not only an opted-in one.

## Tests

`hooks/pretooluse-long-job-pueue-guard.test.ts` spawns the real hook: deny cases, the already-safe list (pueue, memjob, systemd-run, moon repo:check), ordinary short commands, mentions, the opt-in (default off, env on, env 0, config file), the escape and the tool gate, and the interaction with the wrap guard (a fake `pueue` on PATH sets daemon up or down; for each command the wrap guard's real hook is spawned to see whether it rewrites, and this guard must allow exactly those).
