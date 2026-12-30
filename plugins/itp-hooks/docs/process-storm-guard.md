# process-storm-guard

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Hook: [`pretooluse-process-storm-guard.mjs`](../hooks/pretooluse-process-storm-guard.mjs) (Bash through the [Bash guard orchestrator](./pretooluse-bash-guard-orchestrator.md), Write and Edit on their own). The forms: [`process-storm-patterns.mjs`](../hooks/process-storm-patterns.mjs).

It refuses a command or a file that can start programs without end and freeze the computer. Since 2026-12-30 (owner decision) it keeps only forms that can really do that. In the week before, 1 of its 51 refusals was right.

## What it refuses

| Form | What | Incident |
| --- | --- | --- |
| `self_copy` | A shell function that starts itself twice, the second time in the background | None on record. It stays because one such line is enough to fill the process table |
| `endless_background` | An endless shell loop with an `&` that is not part of `&&`, `&>`, `>&`, `<&` or `|&`, and no pause. The pause is `wait`, or a sleep of a plain number that makes a second or more, as a command of its own inside the loop; a variable is no pause. In Python an endless loop that starts a program on the same line. In JavaScript `exec` in a loop, a program started by an endless loop without `await`, by a timer under a second, or by a function that calls itself | None on record. It was the one right refusal of the measured week (a test program) |
| `credential_helper` | Two signs in one text: git's credential helper (its setting, whatever address or variable stands in the name) or askpass program, and `gh auth token` or `gh auth git-credential`. A file named `git-credential-*` is the first sign by its name. GitHub's own setting, `!gh auth git-credential` as the whole value, passes | 2026-01-12: a helper script fell back to gh, gh called git, git asked the helper again, until the Mac froze |
| `shell_start` | Two signs in one text: `.zshenv`, also as its chezmoi source, and a full activation of mise or proto, however the program is found or its output is loaded. Only `--shims` in the activation itself makes it safe | 2026-01-12: every new shell started programs, which started shells |

Hooks that call the network (the other cause of 2026-01-12) are a design question, not a form a pattern can see: [HOOKS.md](../../../docs/HOOKS.md#network-calling-hooks-critical-warning). A `timeout` without `--foreground` has [its own guard](./plain-timeout-guard.md). Memory storms are bounded where they arise: [subprocess-resource-guard](./subprocess-resource-guard.md).

## How it judges

It searches the whole text of a call or a file for signs. It never works out what the text does: no variable, copy, link or pipe is followed. Two attempts to do that let real forms through at every step that was not followed.

So it also refuses text that only names a form, such as a commit message. Three things are left out:

- a file that ends in `.md` or `.txt`, written with the Write or Edit tool;
- a call that consists only of search and print programs (`grep`, `rg`, `head`, …) and writes no file;
- for the two signs, a line that is a comment.

A line that ends in a backslash is joined with the next one first. Loops and functions are read to their end, for each form up to 2 million characters of one text. Past that the next loop or function is refused in doubt.

Because the two signs may stand anywhere, a long program that names git's credential helper in one place and `gh auth token` in another is refused too. In the measured week that would have been 2 calls.

## What went on 2026-12-30

Each line is a form that the guard refused before and lets through now.

- **Python:** one call of `os.system`, `os.popen` or a subprocess with a shell. It is waited for. This was nearly half of the week's wrong refusals.
- **JavaScript:** `.exec(` in a loop when the text does not use `child_process` or `Bun.spawn`. It was nearly always a text search. A `…Sync` call, which waits.
- **Shell loops:** an endless loop whose ampersand is a redirection or `&&`, or that pauses.
- **C and similar:** an endless `for (;;)` with an ampersand in its body.
- **Functions:** one whose own name appears in its body only as a path, an argument or in a comment.
- **Activation of mise** in any other place than `.zshenv`, and with `--shims`.
- **A loop around `git credential fill`:** it waits for each call.
- **Documents:** `.md` and `.txt` files.

## Limits

The guard catches accidents of ordinary agents, not somebody who hides a storm. It does not see:

- JavaScript whose start function was imported under another name (`import { spawn as go }`);
- a script already on disk that a command starts;
- an endless Python loop that starts programs on a later line, and loops in other languages;
- two signs that are split over two calls.

## Escape

A comment `PROCESS-STORM-OK: <reason>` with a reason of at least 10 characters on the same line, for a deliberate and bounded case. It does not count without a reason, inside a quoted text, or in the text of a heredoc. For text that only names a form, use a `.md` or `.txt` file instead. An escape saved in a file counts when the whole file is written; a later edit is judged by its new text alone, so an edit that adds such a form elsewhere needs its own. Known limit: behind `$'…'` with an escaped quote the guard loses count of the quotes. It then usually misses a real escape and refuses, but it can also take quoted text for one. The test file of the guard carries one, because its samples spell the forms.
