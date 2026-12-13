---
name: imessage-send
description: Use when an agent must send an iMessage or SMS, or reply to one in its thread, from this Mac: the one sender, imsg-say, adds the provenance footer with its im: reference, writes the request ledger and confirms the message in chat.db. Raw imsg send, imessage-reply and osascript sends are denied by a guard.
allowed-tools: Bash, Read, Write
---

# Send an iMessage (imsg-say)

Every agent-sent iMessage goes through `imsg-say` (owner, 2026-12-13). The convention, the ledger and the exit codes are defined in the plugin's [CLAUDE.md](../../CLAUDE.md#imessage-imsg-say); this page is the procedure.

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

## Procedure

1. Write the body to a file. No footer, no name signature (instant messages carry none), no `im:` reference: the sender adds the one footer line.
2. Dry run, and read the final text it prints (its `im:` ref is a sample; the real send mints its own):

   ```bash
   SAY="$(cc-plugin-root tlg)/scripts/imsg-say.ts"
   bun "$SAY" send --to +15555550101 --text-file body.txt --item 42 --dry-run
   ```

3. Send without `--dry-run`. Add `--json` for a machine-readable result.
4. Read the exit code. `0` confirmed in chat.db (or `already_sent`: this run retried an attempt that had gone out, and nothing was sent again). `1` failed. `2` refused, nothing sent (the reason says why). `3` sent or possibly sent but unconfirmed: **never send again** before `bun "$SAY" ledger show --ref im:<ref>` and a look in chat.db for the ref. `4` sent and confirmed, but the ledger's final line could not be written: fix the ledger file, then `bun "$SAY" ledger reconcile`.

A run takes at most `--timeout-s` seconds (default 100), lock wait included, which fits the Bash tool's default 120 s timeout. With a larger `--timeout-s`, set the Bash call's `timeout` above it (milliseconds), or run it in the background. If a run is cut off anyway, run the same command again: it settles the stopped attempt from chat.db first, and does not send that message twice; if you know the ref, `--retry-ref im:<ref>` says so explicitly. After an interrupted or unconfirmed attempt it refuses the same text until you have checked chat.db and pass `--resend-after-check`. A send that finished normally is never treated as a retry: sending the same text again sends it again.

## A threaded reply

```bash
bun "$SAY" reply --to-rowid 12345 --text-file body.txt --dry-run   # or --to-guid <guid>
bun "$SAY" reply --to-rowid 12345 --text-file body.txt
```

It drives Messages' own "Reply…" through `imessage-reply` (Messages comes to the front for a few seconds), works in one-to-one chats only, and confirms `thread_originator_guid` in chat.db.

## The ledger

```bash
bun "$SAY" ledger show --since 24h          # newest lines, one per attempt
bun "$SAY" ledger show --ref im:c0ffee --json
bun "$SAY" ledger path
bun "$SAY" ledger reconcile                # settle attempts whose sender was stopped
```

## Recipients

`--to` takes an E.164 number or an email address, never a contact name. Never message a person the task did not name.

## Post-Execution Reflection

After this skill completes, check before closing:

1. **Did the send confirm (exit 0)?** If not, fix the instruction that caused the failure, or record the case in the plugin's CLAUDE.md.
2. **Did imsg-say's interface change?** Compare with `bun "$SAY" spec` and update the commands above to match.
3. **Was a workaround needed?** If you had to improvise, update this SKILL.md so the next send does not need the same workaround.

Only update if the issue is real and reproducible — not speculative.
