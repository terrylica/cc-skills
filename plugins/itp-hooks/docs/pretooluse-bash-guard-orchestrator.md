# PreToolUse:Bash guard orchestrator

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Introduced in [commit 8e9b4b079](https://github.com/terrylica/cc-skills/commit/8e9b4b079a906f5fd4a4d0c9500a054f2eeec4b3).

`hooks/pretooluse-bash-guard-orchestrator.ts` runs the plugin's Bash guards in one bun process; `BASH_GUARD_REGISTRY` in that file is the list. Before it, every Bash tool call started 26 bun processes from this plugin alone, one per guard, and every one of them was unconditional.

## How a guard runs inside it

Nothing about a guard's logic changes. Each guard file exports its existing `main()` and only calls it itself when run directly (`if (import.meta.main)`), so its standalone entry point and its tests are untouched. The orchestrator imports every `main()` and runs each through `runGuardMainInProcess()` in `pretooluse-helpers.ts`, which works like this:

- each run gets its own `AsyncLocalStorage` context holding the parsed input and an empty response list;
- `parseStdinOrAllow()` returns that input instead of reading stdin;
- `output()` (and therefore `allow`, `deny`, `ask`, `allowWithInput`) appends to the list instead of printing.

A guard that overruns its time budget is abandoned, not killed. If it calls `output()` later, the response lands in its own discarded list, never in another guard's. Once the orchestrator has started, an `output()` outside any run is dropped, so nothing can print a second JSON line. The orchestrator exits explicitly after printing its one response, so an abandoned guard cannot keep the process alive.

## Precedence

The orchestrator folds the guards' responses the way Claude Code folds parallel hooks: deny > ask > allow.

| Responses seen             | Result                                                                            |
| -------------------------- | --------------------------------------------------------------------------------- |
| any deny                   | The first deny in registry order. Later guards do not run.                        |
| an ask and no deny         | The first ask. Later guards still run, because a later deny outranks it.          |
| only allows                | Allow, with every guard's `additionalContext` joined by blank lines.              |
| a guard throws or overruns | That guard is skipped (fail-open), as a crashed or timed-out standalone hook was. |

Reasons are the deciding guard's own text, verbatim. `pretooluse-bash-guard-orchestrator.test.ts` checks this differentially. For every command in its corpus, it runs every guard standalone as Claude Code did, folds them with the rules above, and requires the orchestrator's response to be identical.

## What stays outside it

- **`pretooluse-pueue-wrap-guard.ts`** rewrites the command through `updatedInput`, which the orchestrator does not apply, so it stays a separate entry, last (invariant 3 in the hub). It is the only hook that may rewrite a Bash command.
- **`pretooluse-process-storm-guard.mjs`** and **`pretooluse-broad-process-signal-guard.ts`** also inspect files written with Write and Edit. Their Bash path runs inside the orchestrator, and they keep a `Write|Edit` entry of their own.

### pueue-wrap-guard

[`pretooluse-pueue-wrap-guard.ts`](../hooks/pretooluse-pueue-wrap-guard.ts) does three things, combined in one hook because two rewriting hooks race and only one rewrite survives:

1. **Token injection**: prepends `OP_SERVICE_ACCOUNT_TOKEN="$(…)"` to commands that target the "Claude Automation" 1Password vault, avoiding biometric prompts. The substitution comes from a source you configure in Claude Code's environment: `OP_SA_TOKEN_CMD`, a command that prints the token (for example `vault get op-service-account token`), emitted as single-quoted words so the shell runs it with no expansion; or else `OP_SA_TOKEN_FILE`, a token file you name. There is no default path. Only the command or the path goes into the rewritten command, never the token, because Claude Code records the rewritten command in transcripts. Skipped when the command already sets the variable, when `OP_SERVICE_ACCOUNT_TOKEN` is already exported (the Bash tool inherits it), or when nothing is configured.
2. **Pueue wrapping**: wraps known long-running Bash commands (an allowlist, `LONG_RUNNING_PATTERNS`, plus loops whose body runs python, `uv run` or a populate/bulk/cache script) as `pueue add` → `pueue wait` → `pueue log` → the task's own exit code, so the output still flows back to Claude, and records the task ID for session-scoped cleanup. If queueing fails it runs the command directly. A `# PUEUE-WRAP` comment forces wrapping; `# PUEUE-SKIP` prevents it. Pueue commands, pueue scripts, already-backgrounded commands, fast local tools (`git`, linters, `cargo` subcommands) and SSH commands are never auto-wrapped.
3. **Cargo TTY isolation** (from `pretooluse-cargo-tty-guard.ts`, which is now its library): a backgrounded `cargo bench|test|build|run|check … &`, or any cargo command marked `CARGO-TTY-WRAP`, runs in pueue; if the daemon cannot be started the command is denied. That guard sat inside this orchestrator from 2026-10-01 to 2026-10-17, where `updatedInput` is dropped, so its rewrite never took effect in that window.

Rules every rewrite follows since 2026-10-17 (`lib/pueue-safe-wrap.ts`), after a session on a zsh host got parse errors from wrappers around commands it had written correctly:

- Patterns are matched on the command line only: data heredoc bodies (`lib/shell-heredoc-data.ts`) and quoted spans are removed first, and an inline `python -c '…'` is not a job. Writing a script that contains a loop, or running a loop inside `bash -c '…'`, is not wrapped.
- The command reaches pueue as one single-quoted argument. The old wrapper pasted it unquoted after `--`, so the outer shell parsed its `;`, `do`, `&&` and quotes.
- The task runs as `<shell> -c '<command>'` under the shell the Bash tool would have used (the user's bash or zsh), not pueue's default `sh -c` (dash on Linux, which parses but cannot run bashisms such as `${arr[@]}`).
- The rewrite is emitted only when the original parses under that shell and the wrapper parses under bash and `$SHELL` (`-n -c`), all checks within a 2.5 s budget. Otherwise the command passes through unchanged; on the cargo path it is denied instead, because the unwrapped command is exactly the backgrounded cargo that suspends the session.
- The wrapper ends with the task's exit code from `pueue status --json`, read with the hook's own bun (both the pueue 4 and the older JSON shape): measured on pueue 4.0.4, `pueue wait` exits 0 when the task failed. Cargo tasks are recorded in the session task log too, so the Stop hook cleans them up.

**A rewrite keeps the rest of the call.** Claude Code replaces the whole tool input with `updatedInput`, so a hook that returned only `{command}` silently dropped `run_in_background`, `timeout` and the other fields. `allowWithInput(hook, input, change)` returns the original input with the change on top. The strict schema judges only the change; a field Claude Code sent is passed on even when `lib/tool-schemas.ts` does not know it.

**What a timeout or a stop does to a wrapped command.** Both act on the wrapper, which only waits. The task belongs to the pueue daemon and is not touched (measured on Claude Code 2.1.358 and pueue 4.0.4):

- `timeout` passes: Claude Code moves the wrapper to the background. It goes on waiting, and prints the task's log and exit code when the task ends. The timeout does not limit the task.
- the background wrapper is stopped (measured with an agent's stop; Claude Code's own time limit for background commands ends the wrapper too): the task keeps running in pueue, but nothing reports its result to the session. Use the id the wrapper printed: `pueue log <id>` or `pueue kill <id>`.
- `run_in_background`: the wrapper waits in the background from the start, with the same consequences.

**Only one hook may rewrite a Bash command.** Hooks run in parallel. On Claude Code 2.1.358 a plain allow does not erase another hook's rewrite, but when two hooks return `updatedInput` the one that finishes last wins, whatever their order in `hooks.json` (measured 2026-12-26: 30 of 30 calls, one of them losing pueue-wrap's rewrite by 3 ms). Check (d) of `scripts/validate-plugins.mjs` fails the gate when a second PreToolUse hook that can match Bash returns `updatedInput`. It sees this marketplace's hooks only, not those in your settings or in other marketplaces.

pueue-wrap also stays the last PreToolUse entry. That is a convention, not protection against the race; [`tasks/hook-lint/pueue-wrap-last.sh`](../../../tasks/hook-lint/pueue-wrap-last.sh) enforces it in `moon run repo:hook-lint` and as Check 4g of `tasks/release/preflight`.

Related: [pueue-local-guard.md](./pueue-local-guard.md), [pueue-reminder.md](./pueue-reminder.md), and `devops-tools`' [claude-code-integration.md](/plugins/devops-tools/skills/pueue-job-orchestration/references/claude-code-integration.md).

## Why not the `if` field

The [`if` field](https://code.claude.com/docs/en/hooks#common-fields) skips a hook unless a subcommand matches a permission rule, and it costs nothing to add. It was measured first, on 2026-10-01. Fifteen command forms were run through a hook gated by `"if": "Bash(gh *)"` and through an ungated control, which fired 15 of 15. The gated hook did not run for nine of them:

- `bash -c '…'` and `sh -c "…"`
- an absolute path such as `/opt/homebrew/bin/gh`
- `env gh`, `command gh` and `time gh`
- `eval "…"`
- a heredoc fed to `bash`
- `ssh host '…'`

Every guard here matches its regex against the whole command string, so it sees all fifteen. The official docs also call the filter best-effort:

> Because the `if` filter is best-effort, use the [permission system](https://code.claude.com/docs/en/permissions) rather than a hook to enforce a hard allow or deny.

The full table is in the message of [commit 8e9b4b079](https://github.com/terrylica/cc-skills/commit/8e9b4b079a906f5fd4a4d0c9500a054f2eeec4b3).

## Adding a Bash guard

1. Write the guard as usual with the `pretooluse-helpers.ts` outputs. Use `export async function main()`, and make the top-level call `if (import.meta.main) void main().catch(…)`.
2. Add it to `BASH_GUARD_REGISTRY`, with a `timeoutMs` and a `description`. Do not add it to `hooks.json`.
3. Add a command that exercises it to the differential test's corpus.

A guard that must rewrite the command goes inside `pretooluse-pueue-wrap-guard.ts`, as the token injection and the cargo isolation do. A second rewriting hook fails the gate.
