# Stop-hook output: where summaries go

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md).

## What each event does with hook output

From the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) (decision-control table, "Stop decision control" and the exit-code table):

| Event              | `additionalContext`                                                                                                                                                                                                                                                 | Blocking                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Stop, SubagentStop | Accepted as `hookSpecificOutput.additionalContext`, but it **continues the conversation**: "The conversation continues so Claude can act on it", under the same loop protections as `decision: "block"` (`stop_hook_active` and the 8-consecutive-continuation cap) | `decision: "block"` or exit 2 prevents Claude from stopping |
| PreCompact         | Not part of its decision pattern                                                                                                                                                                                                                                    | `decision: "block"` or exit 2 blocks compaction             |
| SessionEnd         | Discarded: "Claude Code discards their JSON output fields"                                                                                                                                                                                                          | No decision control; stderr is shown to the user only       |
| Notification       | Not part of its decision pattern                                                                                                                                                                                                                                    | No blocking; "Exit code and stderr are ignored"             |

So on Stop, `additionalContext` is not a passive note: every emission keeps Claude running for another turn. An informational summary must not use it.

## How itp-hooks routes Stop summaries

`stop-orchestrator.ts` runs the Stop subhooks (`stop-hook-error-summary.ts`, `stop-ty-project-check.ts`, `stop-markdown-lint.ts`, `stop-cloudflare-sitemap-pending.ts`) and writes their aggregated summary to **stderr**, where it is visible in the transcript for debugging but does not keep the session going.

A subhook that genuinely needs Claude to act before stopping returns `decision: "block"` with a `reason`; the orchestrator joins those reasons and emits them on stdout. Only `stop-cloudflare-sitemap-pending.ts` does so, at most a fixed number of times per deploy.

## Whose errors the error summary shows

`stop-hook-error-summary.ts` shows the errors that hooks recorded in `~/.claude/logs/hook-errors.jsonl` for the session named by `session_id` in its own stdin JSON. The hook that fails files its error under the `session_id` of its stdin JSON in the same way: `parseStdinOrAllow()` hands it to the tracker, and a hook that reads stdin itself calls `rememberHookSession(input)` right after parsing. The tracker never reads stdin, because a second read would leave the hook with an empty one. `hooks/hook-session-handover.test.ts` fails for a registered hook that forgets.

An error without a session id (stdin that does not parse, for example) is logged with `session_id: null` and appears in no summary. Until 2027-01 the tracker fell back to the parent process id, which the system reuses, so a summary could show another session's old errors; those entries (`ppid-…`) are not shown any more.

## A Stop hook never ends work

Stop fires at the end of every turn, not at the end of the session. A `run_in_background` command, a Monitor, a subagent's command and a queued pueue task are all meant to outlive the turn, so no Stop subhook may signal a process or touch the pueue queue. `hooks/stop-keeps-background-work.test.ts` runs the real orchestrator and fails if one does.

Until 2026-12-26 `stop-subprocess-session-cleanup.ts` did both. It was written to stop leftover processes from holding the terminal, and was removed because none of its steps had a case left:

| Step | What it did | Why it went |
| --- | --- | --- |
| Orphan kill | SIGKILL to processes of the session whose command line contained `stdin` or `/dev/tty` | Text is not evidence of a held terminal. A Bash command cannot hold one: Claude Code starts it in a session of its own without a controlling terminal, so opening `/dev/tty` fails with "No such device or address" (measured on Linux, Claude Code 2.1.358, with `claude` itself on a terminal) |
| Pueue kill | Killed the tasks pueue-wrap had recorded for the session | Those tasks were queued on purpose. It took effect only where `CLAUDE_SESSION_ID` was set |
| `pueue clean` | Removed every finished task from the queue | It deleted other sessions' logs and results too |
| `jobs -l` | Meant to kill background jobs | It listed the jobs of the new shell it had just started, which has none |
| Final check | Counted remaining processes | Its result was only printed, and it threw an error on current bun |

To end something you left running, stop the background command from the session, or use `pueue kill <id>`.

## The guard

`tasks/hook-lint/stop-additional-context.sh` (part of `moon run repo:hook-lint`, so it runs on every push) scans every registered Stop, SubagentStop, SessionEnd, PreCompact and Notification hook and fails on an `additionalContext` emission without a justification. The escape hatch is a `STOP-HOOK-ADDITIONAL-CONTEXT-OK: <reason ≥ 10 chars>` source comment, for a hook that deliberately continues the conversation.
