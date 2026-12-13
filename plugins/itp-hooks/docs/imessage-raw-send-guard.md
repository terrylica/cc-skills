# imessage-raw-send-guard

**Hook:** `hooks/pretooluse-imessage-raw-send-guard.ts` · **Detector:** `hooks/lib/imessage-raw-send-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** the `IMSG-RAW-SEND` marker with an `-OK` suffix, a colon and a reason of 10+ characters · **Fails:** open

Denies a Bash command that sends an iMessage or SMS around tlg's `imsg-say`, the one sender for agent-sent iMessages (owner, 2026-12-13).

## Why

Every agent-sent iMessage ends with the provenance footer `via … · cc:<8 hex> · im:<6 hex>`, has one line in the request ledger, and is confirmed in chat.db. Only `imsg-say` does all three ([tlg CLAUDE.md](../../tlg/CLAUDE.md#imessage-imsg-say)). A raw `imsg send` produces a message with no reference, no ledger line and no confirmation, so nobody can tell later which agent sent it or why.

## What it denies

- `imsg send`, `send-rich`, `send-multipart`, `send-attachment`, `send-sticker`, `send-balloon`, `poll` (not `--help` alone; `--help` next to `--to` or `--text` is still a send).
- `imessage-reply` without `--dry-run` (it presses Return in Messages).
- `osascript` whose AppleScript or JXA addresses Messages (by name, `com.apple.iChat` or `com.apple.MobileSMS`) and says `send`: from `-e`, from a script file named on the command line (read, up to 256 KB), or from stdin (a pipe or a heredoc).
- `shortcuts run` of a shortcut whose name says message, iMessage, SMS or text.
- Inline interpreter code (`python3 -c`, `node -e`, `bun -e`, `ruby -e`, `perl -e`, or `python3 -` fed a heredoc) that runs `imsg send` or `imessage-reply`.

Looked through: assignments, `env`, `sudo`, `bash|sh -c`, `$(…)`, `xargs`, `ssh host '…'` and `pueue add`.

## What it allows

- Reading: `imsg history|chats|watch|group|stats|status`, `imsg --version`, `imessage-reply --dry-run`, `imessage-reply --help=json`, `sqlite3` on chat.db.
- The sender itself: `bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send|reply …` or `imsg-say …`. The `imsg` and `imessage-reply` it runs are its own child processes, which no Bash hook sees.
- Mentions: quoted arguments (`git commit -m`, `echo`, `grep`), comments, heredoc bodies written to a file.
- Other `osascript` (Finder, Messages without `send`) and other shortcuts.

## Fix

```bash
printf '%s\n' "The body, no footer" > body.txt
bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to +15555550101 --text-file body.txt --item 42 --dry-run
bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to +15555550101 --text-file body.txt --item 42
```

## Escape

Add the marker (`IMSG-RAW-SEND` plus `-OK`), a colon and a reason of 10+ characters anywhere in the command. A bare marker does not count. Each use is written to the hook log (`imessage-raw-send-guard`) with its reason.

## Known gaps

- `imsg rpc` (JSON-RPC on stdin) can send; its requests are not visible in the command and it is allowed.
- A script file that calls `imsg send` and is run later (`bun sender.ts`) is not read; that is what a repository-level audit test listing every sender is for.
- A shortcut that sends messages under an unrelated name is not recognised.

## Tests

`hooks/pretooluse-imessage-raw-send-guard.test.ts` spawns the real hook over a table of 51 commands (27 deny, 24 allow: raw sends, quoted and escaped variants, `bash -c`, env-prefixed, piped, heredocs, ssh, inline code; reading, the sender, mentions), the escape with and without a reason, and the detector's route names.
