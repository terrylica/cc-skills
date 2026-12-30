# The shared reader: is this call only plain text work?

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Code: [`hooks/lib/what-really-runs.ts`](../hooks/lib/what-really-runs.ts), its test [`what-really-runs.test.ts`](../hooks/lib/what-really-runs.test.ts).

**What it is for.** Guards that searched the whole text of a call refused messages, search patterns and stored documents that only named a command (owner decision, 2026-12-30: guards judge what a command really runs). This reader recognises calls made only of plain commands: reading, printing, storing a text in a file, sending a message. In such a call no text runs, so a guard need not search the texts.

**What it is not for.** It does not find commands, and it does not defend against somebody hiding one on purpose. It frees plain text from a refusal, nothing more. No guard uses it yet; guards move to it one at a time, each after a trial week.

## The rule for a guard

`whatReallyRuns(command)` returns `complete`, `unread` (the reasons when it is not complete) and `commands` (each program with its arguments, also those inside a substitution).

- **`complete` is false:** keep the old rule on the whole call. This is the normal case.
- **`complete` is true:** look at `commands` only. A guard about `gh pr create` still finds it there.

## The tables

`PLAIN_PROGRAMS` and `PLAIN_SUBCOMMANDS` in the code list every program with every option it may have. Whatever is not listed makes the call unreadable: another program, a path in front of a name, another option in any spelling, a wrapper, an assignment, a loop, a condition, a function, a word that a variable, a substitution or a file pattern would fill in. Exceptions, all of them exact forms:

- `echo` only prints its words, so any word will do.
- The value of a listed option may hold a substitution when it is one quoted word: `--body "$(cat text.md)"`. The commands inside are read as well.
- Orca's command as its own guide writes it, `"${ORCA_CLI_COMMAND:-orca}"`, also held by one variable.
- Python in a quoted heredoc that imports at most `json` and `os` and names nothing that starts programs or loads code. A name in a text counts as well.

A call that writes a file stays complete only when the name is written out and is no setting (no name that begins with a dot; in a folder that does, only `.md` and `.txt`). With a commit or a `gh` message in the call, the only file it may write is that message, because a git hook could run any other.

**An entry must earn its place:** it is listed only because a refusal of the measured week needs it. The five entries for commits and GitHub messages were asked for. A test gives every entry options that it does not list. Before adding an entry, name the refusal that needs it.

## Limits

2 million characters and 5,000 commands; past them, on broken syntax and on any error in the reader, the call is not complete.

Even a complete call can start programs that do not stand in it: git hooks and settings already on disk, a program replaced through `PATH`, an agent that a message or `worker-start` sets to work. The old rules do not see these either.
