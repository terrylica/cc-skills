# The shared reader: what a Bash call really runs

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Code: [`hooks/lib/what-really-runs.ts`](../hooks/lib/what-really-runs.ts); the list of hiding places is its test, [`what-really-runs.test.ts`](../hooks/lib/what-really-runs.test.ts).

Guards that searched the whole text of a call refused commit messages, search patterns and stored documents that only named a command (owner decision, 2026-12-30: guards judge what a command really runs). This reader replaces those searches. Guards move to it one at a time, each after a trial week; none uses it yet.

## The five answers

`whatReallyRuns(command, { interest })` returns:

| Answer     | Holds                                                                                                                                                                        | For rules about                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `commands` | each program that runs, its arguments (`text` marks one with spaces, `known` is false when a variable could not be filled in), wrappers, background, whether it only asks for help, the script file it runs | programs and options              |
| `shell`    | the shell text that runs, without stored heredocs, long quotes and comments                                                                                                  | loops, `&`, redirections          |
| `code`     | code handed to an interpreter, with its language                                                                                                                             | calls inside Python or JavaScript |
| `files` | the files the call writes, with their text, under every name the call gives them; `complete` is false when the text is not in the call | start-up files, credential helpers |
| `unread`   | text that may run but could not be followed for certain, with the reason                                                                                                     | the guard's old text rule         |

`interest` is a pattern of the program names the guard cares about: found among the arguments of a program the reader does not know (`some-runner gh …`), they count as run by it.

**A guard must judge `unread` too**, with its old rule, or it overlooks what the reader cannot follow. `describeRun(run)` names the finding for the message, for example `` `git push` (in `bash -c`, in `ssh host`) ``.

The text of a shell file can be read the same way: `whatReallyRuns(fileText)`. For JavaScript and Python files `programStarts(code, language)` finds the calls that start a program.

## What it follows and what it hands back

Followed: `bash -c`, `eval`, `trap`, `ssh`, `find -exec`, `xargs`, job queues, git settings that run a command, heredocs read by a shell or an interpreter (also through a pipe), variables and loop variables set in the call, files the call writes with a heredoc, `tee`, `echo` or `printf` and then runs (in several parts, copied, moved or linked to another name, or run by a test runner), and program-starting calls in Python and JavaScript whose program is written out, also when the function was imported under another name.

Handed back as `unread`: open quotes, a pipe into a shell, a program in a variable that is not set in the call, a long text for a program the reader does not know, code that builds its command from parts, and a file that a program writes and the call may then run. When a call writes a code file from Python and then starts a test runner, the text counts as unread even if the test only holds it as a sample: that cannot be told apart from here.

Not seen: the content of a script file already on disk (it is named in `runsFile`) and of a task such as `npm run x`.
