# lark-raw-send-guard

**Hook:** `hooks/pretooluse-lark-raw-send-guard.ts` · **Detector:** `hooks/lib/lark-raw-send-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** the `LARK-RAW-SEND` marker with an `-OK` suffix, a colon and a reason of 10+ characters · **Fails:** open

Denies a Bash command that posts a Lark (Larksuite IM) message as the owner around tlg's `lark-say`, the one sender for those messages (owner, 2026-12-13). It is the Lark counterpart of [imessage-raw-send-guard](./imessage-raw-send-guard.md) and shares its runner and indirection resolution.

## Why

Every agent-sent Lark message posted as the owner ends with the italic provenance footer `via … · cc:<8 hex> · lk:<6 hex>`, has its lines in the request ledger, and is read back to confirm it. Only `lark-say` does all three ([tlg CLAUDE.md](../../tlg/CLAUDE.md#lark-lark-say)). A raw send produces a message with no reference, no ledger line and no confirmation, so nobody can tell later which agent sent it or why. Lark's edit API refuses a user token, so a footer cannot be added afterwards either.

## What it denies

- `lark-cli im +messages-send` and `lark-cli im +messages-reply` as the user: `--as user`, `--as=user`, or no `--as` at all, because `lark-cli`'s default identity can be `auto`, which picks the user when one is signed in.
- `lark-cli api POST /open-apis/im/v1/messages` (with or without a query string) and `…/messages/<id>/reply`, by the same identity rule.
- The owner's older local scripts: `lark-send.mjs <target>` without `--dry`, `lark-msg.mjs send|reply|quote|thread` without `--dry`, and `mcp-call.mjs call im.v1.message.create|im.v1.message.reply` (the patched Lark MCP server run by hand), whether run as `node`/`bun <path>` or directly.
- Interpreter code that starts a process and sends (`python -c`, `node -e`, `bun -e`, `deno eval`, a heredoc or pipe fed to one), unless the code says `--as bot`.
- All of the above behind the indirections the iMessage guard resolves: `uv run`, `npx`, `bunx`, `pnpm dlx`, `find -exec`, `watch`, `eval`, `echo … | bash`, `$(which lark-cli)`, a `$VAR` or an alias set in the same command, loop and branch bodies, `bash -c`, `ssh host '…'`.

## What it allows

- `--as bot`: the app's own messages are not the owner's and need no owner footer.
- `--dry-run` (lark-cli prints the request and sends nothing), `--help`, and `--dry` for the local scripts.
- Every read: `lark-cli api GET …`, `+chat-messages-list`, `auth status`, `schema`; other `api POST` paths (chats, docs).
- Forwards and recalls (`lark-msg.mjs fwd|mfwd|recall`): they compose no new text, as Telegram's `forward` is exempt from its footer.
- The sender itself: `bun "$(cc-plugin-root tlg)/scripts/lark-say.ts" send|reply …`. The `lark-cli` it runs is its own child process, which no Bash hook sees.
- Mentions: quoted arguments (`git commit -m`, `echo`, `grep`), heredoc bodies written to a file, `print()` in inline code.

## What a text-matching guard cannot catch

- The Lark MCP server's tools called directly by an agent (`im.v1.message.create` as an MCP tool call is not a Bash command).
- A script file that sends and is run later under a name the detector does not know.
- A value built at run time, or a command run outside Claude Code's Bash tool.

## Fix

```bash
printf '%s\n' "The body, no footer" > body.md
bun "$(cc-plugin-root tlg)/scripts/lark-say.ts" send --chat-id oc_0123456789abcdef --text-file body.md --item 42 --dry-run
bun "$(cc-plugin-root tlg)/scripts/lark-say.ts" send --chat-id oc_0123456789abcdef --text-file body.md --item 42
```

## Escape

Add the marker (`LARK-RAW-SEND` plus `-OK`), a colon and a reason of 10+ characters anywhere in the command. A bare marker does not count. Each use is written to the hook log (`lark-raw-send-guard`) with its reason.

## Tests

`hooks/pretooluse-lark-raw-send-guard.test.ts` spawns the real hook over a table of 50 commands (25 deny, 25 allow: the user identity in every spelling, no `--as`, raw API posts, the local scripts, runners, loops, pipes into a shell, `ssh`, inline code; the bot, dry runs, help, reads, forwards, recalls, the sender and mentions), the escape with and without a reason, and the detector's route names.
