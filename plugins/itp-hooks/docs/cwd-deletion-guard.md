# CWD Deletion Guard

> Spoke of [itp-hooks CLAUDE.md](../CLAUDE.md) — moved verbatim from the hub 2026-06-11 (CLAUDE.md size-guard refactor: hub was 112k chars, limit 40k).

## CWD Deletion Guard

The `pretooluse-cwd-deletion-guard.ts` hook prevents commands that would delete the current working directory. When CWD is deleted, the shell becomes permanently broken — every subsequent command (including `cd`) fails with exit code 1.

### Two Lessons Encoded

| Lesson              | Problem                                   | Solution                                                |
| ------------------- | ----------------------------------------- | ------------------------------------------------------- |
| Never delete CWD    | Shell unrecoverable after `rm -rf $(pwd)` | Delete it from a session started elsewhere              |
| Don't rm + re-clone | Wasteful and breaks CWD                   | `git remote set-url` + `git fetch` + `git reset --hard` |

### Detection Patterns

| Pattern          | Example                                               |
| ---------------- | ----------------------------------------------------- |
| Exact path match | `rm -rf /path/to/cwd` where path = CWD                |
| Parent deletion  | `rm -rf ~/fork-tools` when CWD is `~/fork-tools/repo` |
| Relative CWD     | `rm -rf .` or `rm -rf ./`                             |
| Shell expansion  | `rm -rf $(pwd)` or `rm -rf $PWD`                      |
| Tilde expansion  | `rm -rf ~/project` matching CWD                       |

### What counts (2026-10-17)

Only an `rm -r` (or `-R`, `--recursive`), `rmdir`, or `mv` whose SOURCE operand resolves to the protected directory or one of its parents. Invocations are found with the shared invocation walker, so quoted text, comments, commit messages and heredocs written to files are not commands, while `bash -c '…'` and `xargs` are looked through and `ssh host '…'` (another machine) is skipped.

- The previous matcher read text: any `rm` with `-f` plus `$PWD` or `$(pwd)` anywhere in the command was a hit, so `pueue add -w "$PWD" -- cmd && rm -f reports/x.json` was denied. `-w "$PWD"` is not an rm operand.
- Operands resolve against the directory after any `cd` earlier in the command (also a `cd` inside `bash -c '…'`); `$PWD`, `${PWD}`, `$(pwd)` and `` `pwd` `` mean that directory, `~` and `$HOME` the home directory, and a variable set by a plain assignment earlier in the command (`D=$PWD; rm -rf "$D"`) is substituted. Any other expansion is unknowable and is not reported.
- `mv -t DIR` / `--target-directory` makes every operand a source.
- A glob counts when it can match the protected directory itself (`rm -rf ../*`), not when it only matches its children (`rm -rf *`).
- Protected: the session's working directory always (Claude Code resumes there after the command, so `cd /tmp && rm -rf <cwd>` still strands the session), and the directory the command has `cd`'d into.

Tests: `hooks/cwd-deletion-patterns.test.ts`.

### Git-Aware Guidance

When the command includes `git clone` or `gh repo clone` (rm-before-reclone pattern), the denial message suggests `git remote set-url` instead:

```bash
# Instead of: rm -rf ~/fork-tools/repo && git clone <new-url> ~/fork-tools/repo
# Do:
git remote set-url origin <new-url>
git fetch origin
git reset --hard origin/main
```

### Escape Hatch

Add `# CWD-DELETE-OK` comment to bypass:

```bash
rm -rf ~/fork-tools/repo  # CWD-DELETE-OK
```

## Temporary folders

`pretooluse-temp-folder-deletion-guard.ts` refuses a delete that would remove or empty a whole temporary folder. It guards against accidents; it is **not a security boundary**, and anyone who wants to get past it can. It has no escape marker: name your own items instead.

| Question             | Answer                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which folders        | `/tmp`, `/var/tmp`, `$TMPDIR` and the macOS per-user folder, under every name for the same real folder, and every folder above them                                                                  |
| Which deletes        | `rm`, `rmdir`, `unlink`, and `find` with `-delete` or `-exec rm`, found with the shared invocation walker (wrappers, `bash -c`, heredocs fed to a shell)                                             |
| What counts as whole | The folder itself, or a glob with no literal part: `X`, `X/*`, `X/.*`, `X/{*,.*}`, `cd X && rm -rf *`                                                                                                |
| `find`               | Refused unless every alternative (`-o`) that leads to the delete selects by name (`-name 'my-task-*'`, `-path`, `-regex`, `-inum`); age, type and owner tests alone also match other programs' files |
| What passes          | Named items, a glob with a literal part (`/tmp/my-task-*`), any target the text does not reveal (`"$d"`, `$(…)`), and commands run on another host                                                   |

Knowingly missed: a variable that turns out to be empty or to hold the folder (`rm -rf "/tmp/$unset"`, `for f in /tmp/*; do rm -rf "$f"; done`), names piped to `xargs`, `eval`, `find … -exec sh -c '…'`, `trap` strings, script files, `mv`, deletes made by other programs (`python`, `rsync --delete`), a variable given two different values in one command, a relative delete after `popd` or a bare `pushd` (the folder stack is not followed), and a heredoc fed to a local shell when an `ssh` command follows it.

Knowingly refused without need: a quoted glob (`'/tmp/*'`) is read as a glob, and a `cd` in backticks is believed to hold afterwards (one in `( … )` or `$( … )` is not).

The file system is read only when a delete with a known target is present.

## Original hub-table narrative (PreToolUse, moved 2026-06-11)

> Moved VERBATIM from the PreToolUse hook table of the pre-refactor plugin CLAUDE.md when the full-table snapshot docs were dissolved (operator decision 2026-06-11 — snapshots drift; per-hook spokes are the living home).

**Matcher**: Bash

Prevents deleting the current working directory
