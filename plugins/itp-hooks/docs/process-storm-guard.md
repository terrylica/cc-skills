# process-storm-guard

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Hook: [`pretooluse-process-storm-guard.mjs`](../hooks/pretooluse-process-storm-guard.mjs) (Bash through the [Bash guard orchestrator](./pretooluse-bash-guard-orchestrator.md), Write and Edit on their own). The forms: [`process-storm-patterns.mjs`](../hooks/process-storm-patterns.mjs).

It refuses a command or a file that can start programs without end and freeze the computer. Since 2026-12-30 (owner decision) it keeps only forms that can really do that. In the week before, 1 of its 51 refusals was right.

## What it refuses

| Form                 | What                                                                                                                                                                                         | Incident                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `self_copy`          | A shell function, or a script through `$0`, that starts itself twice in one go, the second time in the background                                                                            | None on record. It stays because one such line is enough to fill the process table, and nobody writes it by accident                                                                                                         |
| `endless_background` | A loop without an end that starts programs with a single `&` and neither waits nor sleeps for a second or more; in JavaScript and TypeScript a call that starts a program and is not awaited | None on record. It was the one right refusal of the measured week (a test program)                                                                                                                                           |
| `credential_helper`  | `gh` as git's credential helper or askpass program, and any `gh` call inside a script named `git-credential-*`                                                                               | 2026-01-12: a helper script fell back to gh, gh called git, git asked the helper again, until the Mac froze. GitHub's own one-line helper setting (`gh auth git-credential` as the whole value) does not ask back and passes |
| `shell_start`        | Full `mise activate` or `proto activate` written to `.zshenv`, also in its chezmoi source                                                                                                    | 2026-01-12: every new shell started programs, which started shells. Activation in `.zshrc` and shims in `.zshenv` are right and pass                                                                                         |

Hooks that call the network (the other cause of 2026-01-12) are a design question, not a form a pattern can see: [HOOKS.md](../../../docs/HOOKS.md#network-calling-hooks-critical-warning). A `timeout` without `--foreground` has [its own guard](./plain-timeout-guard.md). Memory storms are bounded where they arise: [subprocess-resource-guard](./subprocess-resource-guard.md).

## What it judges

- **A command**: the text that may run. A heredoc that `cat`, `tee`, `git`, `gh` or `orca` only stores or sends is not part of it, nor is a commit message, a pull request body or a search pattern. When the call also runs a shell, `eval`, or a program given by path or variable, or when it cannot be read to the end, everything in it counts.
- **A file**: shell files (by extension, by name such as `.zshrc`, or by their first line), scripts named `git-credential-*`, and JavaScript or TypeScript that really starts programs (`child_process` or `Bun.spawn`); quoted text and comments in it are not code. A file written with a heredoc is judged by the same rule. Documents and other languages are not judged.

## What went on 2026-12-30, and why

| Former pattern                                                                                 | Reason                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A function that names itself anywhere near a pipe and an ampersand                             | Matched comments and ordinary helper functions. Replaced by "starts itself twice"                                                                 |
| An endless loop with any ampersand after it                                                    | Matched output redirections, `&&`, and loops that sleep. Replaced by the rule above                                                               |
| An endless C-style loop with any ampersand                                                     | Matched C, Objective-C and TypeScript conditions; those files are no longer judged, JavaScript has its own rule                                   |
| A shell loop around `git credential fill`                                                      | An ordinary loop that waits for each call; no incident                                                                                            |
| Activation of mise in any `eval` or `source`                                                   | Right in `.zshrc` and in a terminal; only `.zshenv` is dangerous                                                                                  |
| `mise activate --shims`                                                                        | Shims start nothing                                                                                                                               |
| Python: a subprocess with a shell, `os.system`, `os.popen`, and any of them in an endless loop | One call that is waited for. An endless Python loop that starts programs without waiting passes now; no incident                                  |
| JavaScript: an `exec` call in any loop                                                         | Nearly always the `exec` of a regular expression, a text search                                                                                   |
| JavaScript: a program started from a short interval timer                                      | No incident                                                                                                                                       |
| JavaScript: a function that starts a program and calls itself                                  | No incident; matched ordinary retries. A program that starts its own file cannot be told from a worker pool by a pattern, so it passes, as before |

## Escape

`PROCESS-STORM-OK` as a comment, with a reason, for a deliberate and bounded case. Text that only names a form should not be refused; report it instead of using the escape, because an escape saved in a file switches the guard off for that file for good. Markers in files that the guard no longer judges have no effect and can go.
