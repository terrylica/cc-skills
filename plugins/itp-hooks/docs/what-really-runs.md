# The shared reader: what a Bash call really runs

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Code: [`hooks/lib/what-really-runs.ts`](../hooks/lib/what-really-runs.ts); the list of hiding places is its test, [`what-really-runs.test.ts`](../hooks/lib/what-really-runs.test.ts).

Guards that searched the whole text of a call refused commit messages, search patterns and stored documents that only named a command (owner decision, 2026-12-30: guards judge what a command really runs). This reader replaces those searches. Guards move to it one at a time, each after a trial week; none uses it yet.

## "Complete" must be earned

`whatReallyRuns(command)` says `complete: true` only when every part of the call has a form in its tables: the program, the options that decide what runs, where the input comes from, and where the output goes. Everything else makes the call unreadable, with the reason in `unread`. An error inside the reader and every limit do the same; it never throws.

**The rule for a guard:** while `complete` is false, keep the old rule on the whole call. When it is true, judge the lists alone. So a gap in the tables costs a needless refusal at worst, as today.

## The answer

| Field | Holds |
| --- | --- |
| `complete`, `unread` | whether the call was read completely, and if not, why |
| `commands` | each program with its arguments (`text`: holds spaces; `known`: false when a variable could not be filled in), what stands in front of it, background, and the script file it runs |
| `shell` | the shell text that runs, without stored heredocs, quoted texts and comments, for rules about loops and `&` |
| `code` | Python or JavaScript handed to an interpreter |
| `files` | the files the call writes, with their text when it stands in the call. `$F?` or `code?` is a file whose name is not known |

A program that is not in the tables has `known: false`. It may run its arguments, as in `op run -- gh …`; `runsOf(reading, /^gh$/)` finds both kinds. `describeRun(run)` names a finding for the message, for example `` `git push` (in `bash -c`, in `ssh host`) ``.

## What it reads

Programs that only read or send text, `bash -c`, `eval` and `trap` with a literal text, `ssh` with a literal command, every `-exec` of `find`, a shell or an interpreter with one quoted heredoc, the wrappers of the shared walker with their usual options, and a variable that is set exactly once in the call. `${NAME:-default}` counts as its default when the call never sets the name; the environment is not seen.

Code counts as read when it names nothing that can start a program and loads only modules from a short list. A name in a comment or a text counts as well: such code is unreadable.

## What it does not read

- a text piped or given to a shell, a script or a program it does not know;
- a variable set twice, in a loop, by `read` or behind `eval`, where it decides what runs;
- a file the call writes and may then run, under any name, also through a copy, a link, a program or code. Once a call writes anything but a document, every script, task or unknown program in it counts as one that may run it;
- code that starts programs or loads other code, and Perl and Ruby altogether;
- settings, variables and options that hold a command for another program, aliases, unknown git commands, and areas of Orca that start programs;
- open quotes, and a substitution inside a heredoc.

**Limits:** 5 levels of nesting, 5,000 commands, 2 million characters over all levels, 10,000 characters for the value of a variable. They hold before the work grows; past them the call is unreadable.

**Not seen at all, also in a complete call:** the content of a script already on disk (`runsFile` names it), what a task such as `bun test` runs, what git hooks do, and programs replaced through `PATH`. A guard that cares about a script has to open it itself, and only an ordinary file with a size limit.
