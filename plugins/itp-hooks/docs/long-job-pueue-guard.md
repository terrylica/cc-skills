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

`pretooluse-pueue-wrap-guard.ts` quietly rewrites a short allowlist of long commands into `pueue add`. This guard is the stricter, opt-in sibling for the shared GPU workstation: it denies and says how to queue, so the memory cap (`memjob` or `systemd-run`) is chosen deliberately. See [pueue-job-orchestration](../../devops-tools/skills/pueue-job-orchestration/SKILL.md) and [distributed-job-safety](../../devops-tools/skills/distributed-job-safety/SKILL.md).

## Tests

`hooks/pretooluse-long-job-pueue-guard.test.ts` spawns the real hook: deny cases, the already-safe list (pueue, memjob, systemd-run, moon repo:check), ordinary short commands, mentions, the opt-in (default off, env on, env 0, config file), the escape and the tool gate.
