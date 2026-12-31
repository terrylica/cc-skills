---
name: lark-send
description: Use when an agent must post a Lark (Larksuite IM) message as the owner, to a chat or a person, or reply to a message in its thread: the one sender, lark-say, adds the italic provenance footer with its lk: reference, writes the request ledger and reads the message back. Raw lark-cli sends as the user and the old local Lark send scripts are denied by a guard.
allowed-tools: Bash, Read, Write
---

# Post a Lark message as the owner (lark-say)

Every agent-sent Lark message posted as the owner goes through `lark-say` (2026-12-13). The convention, the ledger and the exit codes are defined in the plugin's [CLAUDE.md](../../CLAUDE.md#lark-lark-say); this page is the procedure. A message from the app itself (`lark-cli … --as bot`) is not covered.

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

## Procedure

1. Confirm the recipient and the text with the person who asked: the message goes out under the owner's name. Never message a chat or person the task did not name.
2. Write the body to a file. No footer, no name signature (instant messages carry none), no `lk:` reference: the sender adds the one italic footer line. An Orca bot and its workers pass no name: the sender finds the bot by itself, and when a bot is involved but its name is not certain it exits 2 and sends nothing ([how](../../CLAUDE.md#whose-message-is-it-session-botts)). Lark markdown is the default (`**bold**`, lists, `[text](url)`, `<at user_id="ou_…">Name</at>`); `--plain` sends the text literally.
3. Dry run, and read the final text it prints (its `lk:` ref is a sample; the real send mints its own):

   ```bash
   SAY="$(cc-plugin-root tlg)/scripts/lark-say.ts"
   bun "$SAY" send --chat-id oc_0123456789abcdef --text-file body.md --item 42 --dry-run
   bun "$SAY" send --user-id ou_0123456789abcdef --text-file body.md --item 42 --dry-run
   ```

4. Send without `--dry-run`. Add `--json` for a machine-readable result (it carries `ref`, `message_id` and `chat_id`).
5. Read the exit code. `0` confirmed by the read-back (or `already_sent`: this run retried an attempt that had gone out, and nothing was sent again). `1` Lark rejected the request; nothing was sent (the reason has Lark's code). `2` refused, nothing sent (the reason says why). `3` sent or possibly sent but unconfirmed: **never send again** before `bun "$SAY" ledger show --ref lk:<ref>` and a look in the chat for the ref. `4` sent and confirmed, but the ledger's final line could not be written: keep the JSON output, which has the om_ id, and fix the ledger file.

A run takes at most `--timeout-s` seconds (default 100), lock wait included, which fits the Bash tool's default 120 s timeout. If a run is cut off anyway, run the same command again: it records the stopped attempt as `interrupted` and refuses the same text until you have looked in the chat and pass `--resend-after-check`. Within the hour, that resend reuses the stopped attempt's ref and idempotency key, so Lark delivers at most one copy. A send that finished normally is never treated as a retry: the same text again is sent again.

## A reply

```bash
bun "$SAY" reply --message-id om_0123456789abcdef --text-file body.md --dry-run
bun "$SAY" reply --message-id om_0123456789abcdef --reply-in-thread --text-file body.md
```

`--reply-in-thread` puts the reply inside the message's thread instead of the main chat stream; the read-back checks `parent_id` and, in a thread, `thread_id`.

## The ledger

```bash
bun "$SAY" ledger show --since 24h          # newest lines, one per attempt
bun "$SAY" ledger show --ref lk:c0ffee --json
bun "$SAY" ledger path
bun "$SAY" ledger reconcile                # settle attempts whose sender was stopped
```

## Ids

`--chat-id` takes an `oc_…` chat id, `--user-id` a person's `ou_…` open_id, `--message-id` an `om_…` message id. Find them with `lark-cli` reads (`lark-cli im +chat-search`, `lark-cli contact +search-user`), never by guessing; names are not accepted.

## Post-Execution Reflection

After this skill completes, check before closing:

1. **Did the send confirm (exit 0), and did the footer read back italic?** If `footer_italic` was false, record how Lark stored it in the plugin's CLAUDE.md.
2. **Did lark-say's interface change?** Compare with `bun "$SAY" spec` and update the commands above to match.
3. **Was a workaround needed?** If you had to improvise, update this SKILL.md so the next send does not need the same workaround.

Only update if the issue is real and reproducible — not speculative.
