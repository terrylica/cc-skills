# imessage-raw-send-guard

**Hook:** `hooks/pretooluse-imessage-raw-send-guard.ts` · **Detector:** `hooks/lib/imessage-raw-send-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** the `IMSG-RAW-SEND` marker with an `-OK` suffix, a colon and a reason of 10+ characters · **Fails:** open

Denies a Bash command that sends an iMessage or SMS around tlg's `imsg-say`, the one sender for agent-sent iMessages (owner, 2026-12-13).

## Why

Every agent-sent iMessage ends with the provenance footer `via … · cc:<8 hex> · im:<6 hex>`, has its lines in the request ledger, and is confirmed in chat.db. Only `imsg-say` does all three ([tlg CLAUDE.md](../../tlg/CLAUDE.md#imessage-imsg-say)). A raw `imsg send` produces a message with no reference, no ledger line and no confirmation, so nobody can tell later which agent sent it or why. Since imsg-say 1.3.0 (issue #64) nothing an agent did with `imsg send` needs it any more: `--file` sends an attachment and `--chat-guid | --chat-id | --chat-identifier` sends to a group chat, both confirmed in chat.db, so a raw send is never the only way.

## What it denies

- `imsg` with an outgoing subcommand: `send`, `send-rich`, `send-multipart`, `send-attachment`, `send-sticker`, `send-balloon`, `poll`, and also `edit` (it can rewrite a sent message and strip its footer), `react`, `tapback`, `typing`, `unsend`, `notify-anyways` and the `chat-*` writers. `imsg-say` offers none of the latter, so they need the escape. `--help` alone passes; `--help` next to a recipient, text or file is denied conservatively (imsg 0.22 prints help and sends nothing in that case, but `--text=--help` would send).
- `imessage-reply` without a standalone `--dry-run` (`--text "--dry-run"` is a body, not the flag).
- `osascript` whose AppleScript or JXA addresses Messages (`tell app` or `tell application`, optionally `id`, `"Messages"`, `com.apple.iChat` or `com.apple.MobileSMS`, in any quoting or escaping; `Application('Messages')`) and says `send`: from `-e`, from a regular script file named on the command line (read, up to 256 KB), or else from the command's own text (stdin from a pipe or a heredoc, or a script written earlier in the same command).
- `shortcuts run` of a shortcut whose name reads as messaging (contains message, iMessage, SMS or MMS, or starts with "Send", or with "Text" followed by anything but a text-tool word such as Expander or Replace), with `-i`/`-o` options before the name allowed for.
- Interpreter code that starts a process and sends: `python -c`, `node -e`, `bun -e`, `deno`, `ruby -e`, `perl -e`, `tsx -e`, or a heredoc or pipe fed to one. "Starts a process" means a spawn API in the code (`subprocess`, `child_process`, `spawn`, `exec…(`, `Bun.$`, `system(`, backticks); `print('… imsg send …')` is a mention and passes.
- All of the above behind a runner or an indirection: `uv run`, `uv tool run`, `uvx`, `npx`, `bunx`, `pnpm|yarn dlx|exec`, `pipx|poetry|pdm|hatch run`, `watch`, `find -exec|-execdir|-ok`, `script`, `parallel`, `eval`, `deno eval`, `echo … | bash` (any shell reading stdin), `echo send … | xargs imsg` (the subcommand on stdin), `$(which imsg)`, `$(command -v imsg)` or backticks (quoted or not), `$VAR` or `"$VAR"` assigned in the same command (to a path or to such a lookup), an `alias` set in the same command, and names split by quotes or backslashes (`'im'sg`, `i\msg`), which the shell joins back.
- Inside compound commands: `for`/`while`/`until` bodies, `if`/`then`/`else` branches, `case` arms, `{ …; }` groups, `( … )` subshells and `!` pipelines. The shared walker used to report the reserved word (`do`, `then`, `{`) as the program, which hid the command from this and every other guard built on it; it now skips them (review of PR 61). The shared walker already looks through assignments, `env`, `sudo`, `nice`, `timeout`, `xargs`, `bash|sh -c`, `$(…)`, `ssh host '…'`, `pueue add` and heredocs fed to a shell.

## What it allows

- Reading: `imsg history|chats|watch|group|stats|status|rpc`, `imsg --version`, `imessage-reply --dry-run`, `imessage-reply --help=json`, `sqlite3` on chat.db.
- The sender itself: `bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send|reply …` or `imsg-say …`. The `imsg` and `imessage-reply` it runs are its own child processes, which no Bash hook sees.
- Mentions: quoted arguments (`git commit -m`, `echo`, `grep`, `find -exec grep`), comments, heredoc bodies written to a file, `print()` in inline code.
- Other `osascript` (Finder, Messages without `send`) and other shortcuts ("Text Expander Refresh").

## What a text-matching guard cannot catch

It reads the command, so anything not visible in the command's text passes:

- a script file that sends and is run later (`bun sender.ts`, `bash send.sh`, `python job.py`); a repository-level audit test that lists every sender is the control for those;
- a value built at run time (`p=$(echo aW1zZw== | base64 -d); $p send …`), or a program name assembled from pieces (`a=im; b=sg; $a$b send`);
- `imsg rpc` requests on stdin, and other programs that drive Messages' private frameworks or the Messages window (keystrokes through System Events);
- a shortcut whose name says nothing about messaging;
- a command run outside Claude Code's Bash tool (a launchd job, a terminal, another agent without these hooks).

## Fix

```bash
printf '%s\n' "The body, no footer" > body.txt
bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to +15555550101 --text-file body.txt --item 42 --dry-run
bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to +15555550101 --text-file body.txt --item 42
```

The doors the guard closes, and the imsg-say flag that replaces each:

| Raw command                                               | Through imsg-say                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `imsg send --to <handle> --text …`                        | `imsg-say send --to <handle> --text-file body.txt`                                     |
| `imsg send … --file <path>` (or `send-attachment`)        | `imsg-say send --to <handle> --file <path> [--text-file body.txt]` (one file per send) |
| `imsg send --chat-id / --chat-guid / --chat-identifier …` | `imsg-say send --chat-id <rowid> \| --chat-guid <guid> \| --chat-identifier <chat…> …` |
| `imessage-reply --reply-to-guid <guid> …`                 | `imsg-say reply --to-guid <guid> --text-file body.txt` (one-to-one chats)              |

A file sent alone gets a text part that is the footer line only, which carries its `im:` reference; the attachment row is confirmed in chat.db as well as the text row. `imsg edit`, `react`, `tapback`, `typing`, `unsend` and the `chat-*` writers have no imsg-say equivalent and still need the escape.

## Escape

Add the marker (`IMSG-RAW-SEND` plus `-OK`), a colon and a reason of 10+ characters anywhere in the command. A bare marker does not count. Each use is written to the hook log (`imessage-raw-send-guard`) with its reason.

## Bounded

The only file the detector opens is an AppleScript file named on the command line, and only when `statSync` says it is a regular file under 256 KB: a FIFO, device or directory is never read, so the hook cannot block (review of PR 61: `osascript /tmp/fifo` used to hang the orchestrator until its 60 s timeout).

## Tests

`hooks/pretooluse-imessage-raw-send-guard.test.ts` spawns the real hook over a table of 111 commands (74 deny, 37 allow: raw sends, quoted and escaped variants, `bash -c`, env-prefixed, piped, heredocs, ssh, runners, indirections, inline code, loop and branch bodies; reading, the sender, mentions), the escape with and without a reason, a FIFO and `/dev/zero` as script files, and the detector's route names.
