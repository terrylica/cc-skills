# Review-round gate

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md). Code: `hooks/pretooluse-review-round-gate.ts` (runs inside the Bash orchestrator), `hooks/userpromptsubmit-review-round-status.ts` (the per-turn status line), `hooks/lib/review-round-cli.ts` (the record CLI) and the `hooks/lib/review-round-*.ts` modules beside it.

## What it checks

Before work reaches a reviewer (`gh pr create` without `--draft`, `gh pr ready`, and a push to a branch already in front of a reviewer), the gate asks for a self-review record made at exactly the commit being shown. The record must have the same head, the same base and the same diff hash (untracked files included), and one distinct verdict of at least 24 characters for every changed file and for no other file. The gate decides from local files and git alone, with no network call. `REVIEW_ROUND_OK="<reason, 12+ chars>"` asks the person instead of allowing, and is logged.

## The record form

Write the record as JSON to a file outside every git repository, one entry per changed file:

```json
{
  "head": "<full commit of HEAD>",
  "files": [
    {
      "path": "<path from the repository root>",
      "verdict": "<what you checked and what survived, 24+ characters>",
      "opened": true
    }
  ]
}
```

Then record it on its own, in the checkout of the branch:

```bash
cd '<checkout>' && bun "$(cc-plugin-root itp-hooks)/hooks/lib/review-round-cli.ts" record --from /tmp/review-record-<unique>.json
```

`"opened"` is required on every entry: `true` when you opened that file with a file tool (Read, Edit, Write, NotebookEdit) in this session, `false` when you could not. The file must be a plain file with one name, not a link, at most 1 MB, and outside every repository: not in a work tree, a bare repository or a Git metadata folder. When git cannot say where the file lies, the file is refused. It is checked and read before the checkout is examined, and nothing from it is printed: failures are counts and entry numbers. `review-round-cli.ts status` shows the state of the record. The older `record --file 'path=verdict'` form is retired and refused with a message that shows this form.

## What the counts mean

The record keeps the `"opened"` statements as three counts, checked against Claude Code's own log of this session:

- **opened**: stated opened, and the log shows a file tool called on exactly that path in this checkout with a result that is not an error or a denial;
- **not confirmed**: stated opened, but no such call was found. A denied Read, a file named in a shell command, and a file covered by a general diff do not count;
- **could not open**: stated not opened.

When the log cannot be checked completely (no session id, no log, a folder or log that exists but cannot be read, a log or a tool event in a form the check does not know, an event that names no session, or the time or size limit reached), the first two are "not known", never 0. The counts inform and never block. They appear in the output of `record` and `status`, in the per-turn status line, and in the gate's message on deny and, as added context, on allow. Every output reports a record by counts only, never by a path, a verdict or anything from the log.

The log is `<config dir>/projects/*/<session id>.jsonl` plus `<session id>/subagents/**/*.jsonl` beside it, with the session id from `CLAUDE_CODE_SESSION_ID` and the config dir from `CLAUDE_CONFIG_DIR` (else `~/.claude`). It is read as a stream, within 2 s and 512 MiB in total. The check starts no process and runs nothing from the repository. Only this session's own events count: each event line names its session in `sessionId`, and a fork copies the parent's history into the new log marked with `forkedFrom`, so lines from another session or with `forkedFrom` are not counted. A resumed session keeps its id, so its events count. A final line still being written is skipped. The time limit includes the search for the log.

## What it does not prove

- A trace shows that a file was opened, not that it was understood.
- The log is a file the same user can edit, so it is evidence, not proof.
- Other agents, such as Codex, keep no such log; for them the counts are "not known".
- The record file's folder is checked by name after the file is open, so a process of the same user that swaps a parent folder in between can make the check look elsewhere. Such a process can read the file anyway.
- Changed paths are compared as text. On a file system that allows file names that are not valid UTF-8 (macOS does not), two such names could read as the same text.
- The gate sees only what is recorded and what git can tell it. It does not apply to a pull request opened outside it (web UI, `gh api`), and `"disableAllHooks": true` in any settings file switches it off.

## Records saved before

Records saved in the earlier format stay readable and valid; they carry no counts, and like every record they are reported without paths. Changed paths are read from git NUL-delimited, as stored. For a change that includes a file whose name git would quote (non-ASCII, quotes, backslashes, control characters, or leading and trailing spaces), the gate asks for the record once more.
