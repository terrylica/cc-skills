---
name: imessage-send
description: Use when an agent must send an iMessage or SMS from this Mac (text, a photo or other file, to a person or a group chat) or reply to one in its thread: the one sender, imsg-say, adds the provenance footer with its im: reference, writes the request ledger and confirms the message (and any attachment) in chat.db. Raw imsg send, imessage-reply and osascript sends are denied by a guard; imsg-say covers everything they did.
allowed-tools: Bash, Read, Write
---

# Send an iMessage (imsg-say)

Every agent-sent iMessage goes through `imsg-say` (owner, 2026-12-13). The convention, the ledger and the exit codes are defined in the plugin's [CLAUDE.md](../../CLAUDE.md#imessage-imsg-say); this page is the procedure.

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

## Procedure

1. Write the body to a file. No footer, no name signature (instant messages carry none), no `im:` reference: the sender adds the one footer line. An Orca bot and its workers pass no name: the sender finds the bot by itself, and when a bot is involved but its name is not certain it exits 2 and sends nothing ([how](../../CLAUDE.md#whose-message-is-it-session-botts)).
2. Dry run, and read the final text it prints (its `im:` ref is a sample; the real send mints its own):

   ```bash
   SAY="$(cc-plugin-root tlg)/scripts/imsg-say.ts"
   bun "$SAY" send --to +15555550101 --text-file body.txt --item 42 --dry-run
   ```

3. Send without `--dry-run`. Add `--json` for a machine-readable result.
4. Read the exit code. `0` confirmed in chat.db (or `already_sent`: this run retried an attempt that had gone out, and nothing was sent again). `1` failed. `2` refused, nothing sent (the reason says why). `3` sent or possibly sent but unconfirmed: **never send again** before `bun "$SAY" ledger show --ref im:<ref>` and a look in chat.db for the ref. `4` sent and confirmed, but the ledger's final line could not be written: fix the ledger file, then `bun "$SAY" ledger reconcile`.

A run takes at most `--timeout-s` seconds (default 100), lock wait included, which fits the Bash tool's default 120 s timeout. With a larger `--timeout-s`, set the Bash call's `timeout` above it (milliseconds), or run it in the background. If a run is cut off anyway, run the same command again: it settles the stopped attempt from chat.db first, and does not send that message twice; if you know the ref, `--retry-ref im:<ref>` says so explicitly. After an interrupted or unconfirmed attempt it refuses the same text until you have checked chat.db and pass `--resend-after-check`. A send that finished normally is never treated as a retry: sending the same text again sends it again.

## A file (photo, PDF)

```bash
bun "$SAY" send --to +15555550101 --file ~/Desktop/plan.pdf --text-file body.txt --dry-run
bun "$SAY" send --to +15555550101 --file ~/Desktop/plan.pdf --text-file body.txt
bun "$SAY" send --to +15555550101 --file ~/Desktop/photo.jpg        # a file alone
```

One `--file` per send (imsg sends one file per call; send several files one after another). The text goes first and the file after it, as its own bubble. A file sent alone still gets a text bubble: the footer line by itself, which carries the `im:` reference. A missing, unreadable, empty or directory path is refused before anything is sent (exit 2). The file sent is a private snapshot of the path as the filesystem resolves it, so editing the original during the send changes nothing. Exit 0 needs both rows in chat.db: the text row and, right after it in the same chat, exactly one attachment row with the file's name, marked sent. Anything less (no such row, an unsent one, one with an error, or two candidates because the same file was also sent from another device) is exit 3: the text went out, so **do not send again**; the same command is refused until you have checked chat.db and pass `--resend-after-check`. The ledger records the file's name, size and SHA-256, never its content or folder.

## A group chat

```bash
sqlite3 -readonly ~/Library/Messages/chat.db "SELECT ROWID, guid, display_name FROM chat WHERE style = 43"   # find the chat
bun "$SAY" send --chat-id 42 --text-file body.txt --dry-run      # or --chat-guid 'any;+;chat…' or --chat-identifier chat…
bun "$SAY" send --chat-id 42 --text-file body.txt [--file …]
```

Exactly one target per send: `--to` or one of `--chat-guid`, `--chat-id`, `--chat-identifier`. The chat is looked up in chat.db first (an unknown chat, or a `--chat-identifier` naming two chats, is refused), the message goes to its GUID and is confirmed in that chat, and the ledger records it under `chat`. `--service` goes with `--to` only.

## A threaded reply

```bash
bun "$SAY" reply --to-rowid 12345 --text-file body.txt --dry-run   # or --to-guid <guid>
bun "$SAY" reply --to-rowid 12345 --text-file body.txt
```

It drives Messages' own "Reply…" through `imessage-reply` (Messages comes to the front for a few seconds), works in one-to-one chats only (imessage-reply takes a one-to-one handle), carries text only, and confirms `thread_originator_guid` in chat.db. In a group, or with a file, use `send`.

## The ledger

```bash
bun "$SAY" ledger show --since 24h          # newest lines, one per attempt
bun "$SAY" ledger show --ref im:c0ffee --json
bun "$SAY" ledger path
bun "$SAY" ledger reconcile                # settle attempts whose sender was stopped
```

## Recipients

`--to` takes an E.164 number or an email address, never a contact name; a group is named by its chat.db chat (above). Never message a person or a group the task did not name.

## Post-Execution Reflection

After this skill completes, check before closing:

1. **Did the send confirm (exit 0)?** If not, fix the instruction that caused the failure, or record the case in the plugin's CLAUDE.md.
2. **Did imsg-say's interface change?** Compare with `bun "$SAY" spec` and update the commands above to match.
3. **Was a workaround needed?** If you had to improvise, update this SKILL.md so the next send does not need the same workaround.

Only update if the issue is real and reproducible — not speculative.
