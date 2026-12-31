# Telegram CLI Plugin

> Send Telegram messages as your personal account via MTProto (GramJS) — not as a bot. Also the one sender for agent-sent iMessages (`imsg-say`) and for Lark messages posted as the owner (`lark-say`).

**Hub**: [Root CLAUDE.md](../../CLAUDE.md) | **Sibling**: [gmail-commander CLAUDE.md](../gmail-commander/CLAUDE.md)

## Architecture

Single function/enum-driven **Bun TypeScript** CLI using **GramJS** (MTProto client), run directly with `bun` (no build). Multi-profile support for multiple accounts.

| Component      | Path                                      | Purpose                                                                                     |
| -------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| CLI Script     | `scripts/tg-cli.ts`                       | Bun TS, invoked via `bun`; `telegram` is vendored in `scripts/vendor/`, no install          |
| Session footer | `scripts/session-footer.ts`               | SSoT for the provenance footer appended to every send (tests: `session-footer.test.ts`)     |
| Whose message  | `scripts/session-bot.ts`                  | Finds the Orca bot of the session, for all three senders (below)                            |
| iMessage       | `scripts/imsg-say.ts`                     | The one iMessage sender: footer with `im:` ref, ledger, chat.db check (below)               |
| Lark           | `scripts/lark-say.ts`                     | The one Lark sender as the owner: italic footer with `lk:` ref, ledger, read-back (below)   |
| Message ID     | `scripts/msg-id.ts`                       | Send-then-edit: each footer ends with its message's own `· #<id>` (tests: `msg-id.test.ts`) |
| Splitting      | `scripts/split-message.ts`                | Long text → chunks, each with its own footer and room for the ID                            |
| Exact links    | `scripts/safe-links.ts`                   | Dependency-free: `exactLinks` (bare links → exact `<a>`), `badLinks` (read-back check)      |
| Linked text    | `scripts/safe-links.ts`                   | `bareLinks`/`bareGithubLinks`/`bareLinksInMessage` + `linkedTextVerdict` (`--show-url`)     |
| Link entities  | `scripts/link-entities.ts`                | The same cut as GramJS entities, `relink` fixes, mention entities for `EditMessage`         |
| Gate input     | `scripts/gate-io.ts`                      | `--stdin`, `--check`/`--expect`, `download --stdout`: for a program that relays (below)     |
| Mentions       | `scripts/mentions.ts`                     | `--attn` mentions, the bare-name check, id mentions made sendable and read back             |
| Cleanup        | `scripts/cleanup_deleted.ts`              | Purge deleted/ghost accounts (reuses CLI helpers)                                           |
| Sessions       | `~/.local/share/gramjs/<profile>.session` | Per-profile GramJS StringSession (one per account)                                          |
| Credentials    | 1Password (`DEFAULT_OP_VAULT`, tg-cli.ts) | Per-profile Telegram API id/hash                                                            |

## Profiles

Profile names and their 1Password item IDs are machine-local, never committed: `~/.config/cc-skills/tlg-profiles.json`, shaped `{ "default": "<profile>", "profiles": { "<profile>": "<item-id>" } }` (read by `loadProfiles()` in `scripts/tg-cli.ts`). `TELETHON_OP_UUID` overrides the item for one run.

## Standing policies

- **Session-reference footer on every send.** Every composed send — `send`, a `send-file` caption, and a `draft` — ends with ONE short italic line right after the text (one newline: no `------` rule, no blank line), for all recipients, so the Telegram history doubles as a provenance trail: `<i><name> · cc:<8 hex></i>` for an Orca bot's session or its worker's ([found by itself](#whose-message-is-it-session-botts)), so the responsible bot is always in the footer, and `<i>cc:<8 hex></i>` for a person's session (no line at all without `CLAUDE_CODE_SESSION_ID`). This is footer v3, byte for byte the format of the staff Telegram relay: no `via`, no `bot:<8 hex>`, no "Claude Code" word. The bot's name is checked against its id in a bot registry (`--bot-registry FILE` or `TLG_BOT_REGISTRY`, a TOML file with `schema = "<name>/v1"` and `[[bot]] id, name` entries, the relay's own bot list), as the relay takes it: a name that differs from the registered one, or an id not listed, is refused. An older line (`via … · bot:… · cc:…`) is recognised, never written. `<i>` in an `--html` send, `__…__` in the default markdown mode. No context label and no time (Telegram shows the time; `--context` is accepted and ignored). A hand-written bot line, a second footer and the old two-line form are refused for a bot, and `--no-footer` is refused for a bot. Use `--no-footer` for an external or sensitive chat where the session reference should not be disclosed. Logic + tests live in `scripts/session-footer.ts`; `forward` is exempt (it relays, composing no new text). A person's content already bearing a Claude Code footer (a draft tool's "Parked by" marker) is not re-stamped. Each chunk of a split message carries its own footer. Footer v3 is Telegram's only: the iMessage (`imsg-say`) and Lark (`lark-say`) footers keep the older `via …` line, ending with their `im:` / `lk:` reference.

- **The message's own ID in its footer** (owner, 2026-12-06). Every footered send — `send`, `send-file` captions, `draft` — ends its footer line with `· #<id>`, Telegram's number for that message in that chat (per chat in supergroups and channels, per account in DMs and basic groups): `Example Bot · cc:00000000 · #12`. The ID exists only after the send, so tg-cli sends, reads each message back and edits it once (`scripts/msg-id.ts`): the stored text plus the suffix, every entity kept as stored (the footer's italic grows over it; mentions go out as `InputMessageEntityMentionName`), a text message's link preview kept. It reads back again and exits 1, naming the message, if the stored footer does not end with its ID or the text or entities changed; a message whose edit failed was sent and stays in the output. Each post shows Telegram's "edited" mark. `--no-msg-id` skips the ID; `--no-footer` sends carry none, and neither does a person's session without `CLAUDE_CODE_SESSION_ID` (it has no footer line). The footer regexes accept the suffix on the v3 and the older line, and a caller's text whose footer already names an ID is refused (`ownTextProblem`): only the sender knows it.

- **Exact links on every send.** Telegram's server extends a bare link over the full-width punctuation and CJK text after it, up to the next whitespace (measured 2026-11-22). `send`, `draft`, `send-file` captions and `edit` therefore give each bare link an explicit link that ends where its URL ends, read each message back, and exit 1 naming any stored link that covers more than its URL; `relink <chat> <ids>` fixes sent messages. Logic, tests and the measurement: `scripts/safe-links.ts` and [send-message](./skills/send-message/SKILL.md#exact-links-automatic--no-link-may-swallow-chinese-text). Other code imports `exactLinks`/`badLinks` from `"$(cc-plugin-root tlg)/scripts/safe-links.ts"`, as it already imports `tg-cli.ts` and `session-footer.ts`.

- **Native mentions, never a plain name** (2026-12-09). A message that wants a person's attention mentions them natively: `@username`, else `<a href="tg://user?id=ID">Name</a>`, which needs `--html` (GramJS's default markdown has no link syntax, so `[Name](tg://user?id=ID)` is refused: it would arrive as literal text); `--attn @user|ID|ID=Name` puts the mentions in front of the text on `send` and `draft`; a name inside the text, and every edit, uses an inline `<a href="tg://user?id=ID">Name</a>` anchor where the name stands, which keeps the wording (`edit` and `send-file` refuse `--attn`, because a leading mention would rewrite the text). `send`, `draft`, `edit` and `send-file` captions refuse (exit 2, nothing sent) a text addressing a member of the target group by bare first name ("Name, …", "Hi Name:", or `@Name` that is not their username) when it mentions that member nowhere; `--allow-bare-name` sends it anyway. Id mentions are resolved before the send, built by tg-cli as `InputMessageEntityMentionName` with a real `InputUser` (GramJS alone drops an unresolvable one silently and sends an `InputPeerUser`; recorded in `scripts/mention-request.test.ts`), and read back after it (exit 1 if Telegram did not store one). Logic and tests: `scripts/mentions.ts`; detail: [send-message](./skills/send-message/SKILL.md#native-mentions--address-a-person-with-a-mention-never-a-plain-name).

- **Linked text, not bare links** (2026-11-28). A link reads as its title with the URL in the `href`: `<a href="https://github.com/example/repo/issues/36">Title (#36)</a>`. `send`, `draft`, `edit` and `send-file` captions refuse (exit 2, nothing sent) a text whose visible part, outside `<a>`, `<code>` and `<pre>`, shows a `github.com` URL (a label equal to the URL counts) or a bare `#N`, `repo#N` or `owner/repo#N`; `--show-url` sends it anyway. Bare links to other hosts get an `Advice:` line on stderr. The check is `bareLinks(text, { html })` → `BareLink[]` plus `linkedTextVerdict(bare, { showUrl })` in `scripts/safe-links.ts`, the one source other senders import. Plain text has no link syntax in GramJS, so linked text needs `--html` (now on `send-file` captions too). Detail: [send-message](./skills/send-message/SKILL.md#linked-text-not-bare-links--tlg-refuses-bare-github-links).

- **For a program that relays requests** (`scripts/gate-io.ts`, 2026-12-29). A gate between a remote caller and the owner's account must show the owner exactly what will be sent and must not leave texts in the process list or files on the disk. `send` and `send-file` take the text or caption from standard input with `--stdin` (at most 64 KB, strict UTF-8). `--check` sends nothing and prints JSON: the chat and the answered message as Telegram has them, each final text with the footer, its links, the file's name and kind, and a sha256 over chat, reply, texts, the file's bytes and name, `--document`/`--voice`/`--video-note`, and whether the footer gets the message's ID. `--expect <sha256>` sends only when all of that is the same again, else exit 2 with nothing sent; a file is read once, and the hashed bytes are the uploaded bytes (uploaded by themselves before the post, because GramJS's `sendFile` cannot take a Buffer of 20 MiB or more). Exit 3 means the send failed before Telegram was asked to post, so certainly nothing was sent; exit 1 leaves that open, and after the post no failure ends with 2 or 3.
  - **A checked text is plain text:** nothing in it is parsed, so the characters shown are the characters that arrive (`~~not~~` keeps its marks instead of striking the word out unseen). `--html` and `--attn` are refused, the footer line is not italic, and no preview card of a linked page is attached.
  - **Links:** every web address, e-mail address and @name is listed with its complete address. A text is refused (exit 2) when something in it could become a link that the list would not show completely: another scheme, a user name before `@`, letters of another script in the address, `name.tld` glued to other characters, an IPv4 address, `README.md` (`.md` is a domain). The rule is wider than Telegram's own library (tdlib `MessageEntity.cpp`, `fix_url`) on purpose. Characters nobody can see are refused too. Hashtags, bot commands and phone numbers may still become tappable; they lead only to what the text itself shows.
  - The message ID that the footer gets after the send is not known before and so not in the preview.
  - `download <chat> <id> --stdout --from-id ID --max-bytes N` checks sender id, kind and announced size before fetching, stops at the limit whatever was announced, refuses a file whose length is not the announced one, and writes one JSON line and then the bytes to standard output, through memory only.
  - Any other command refuses these flags instead of ignoring them. Tests: `gate-io.test.ts` (the rules) and `gate-io-send.test.ts` (whole commands against a scripted Telegram, asserting that nothing is sent).

## Whose message is it: `session-bot.ts`

The one lookup behind the footer of all three senders (2026-12-31). Orca puts no bot name or id in the environment of a bot's chat, so a sender that read only `ORCA_BOT_NAME` / `ORCA_BOT_ID` signed a bot that forgot the flags as a person, silently. `resolveSender` now asks Orca's CLI about the session itself (`ORCA_AGENT_SESSION_ID`, or `ORCA_TERMINAL_HANDLE` in a terminal), never the current folder, which a chat changes.

- **Order of proof:** (1) `orca bot chats` answers as the bot whose chat this is; (2) the session's workspace is a bot's home folder; (3) a worker belongs to the session that started it (`orchestration worker-list` and `dispatch-show`), looked up the same way, so a helper of a worker counts too; (4) a bot made the workspace (`botOwner`, `created`) and no dispatch says otherwise; (5) the dispatch of a worker that already reported. The name is the one `orca bot list` has for the id.
- **A worker names the bot it works for.** A worker that a person's session started is a person's, also in a bot's workspace.
- **Not certain: nothing is sent** (exit 2). Orca does not answer, does not say who started the worker, or the workspace was handed over to a bot or only placed under one by hand. It never becomes a person's footer.
- **`--bot-name` / `--bot-id`** (or `ORCA_BOT_NAME` / `ORCA_BOT_ID`) confirm the found bot, or are refused. A complete pair names the bot only where Orca found none: outside Orca, or in doubt; there too, a pair that contradicts Orca's list is refused.
- **Paired server:** its chats ask that server's own Orca. A worker there whose bot lives on another computer is named when that Orca lists the bot; otherwise the send stops and the bot passes both flags. **Relay, or a job outside Orca:** no Orca session, so the caller gives the pair, checked against the registry, as before.
- **Known gap, for Orca:** an agent a bot starts with `orca agent launch` in a checkout no bot owns has no record of who started it, so it reads as a person's.
- **Tests:** `session-bot.test.ts`, with an invented Orca (`session-bot.fixture.ts`).

## iMessage (imsg-say)

The SSoT for every agent-sent iMessage (owner, 2026-12-13: "an idiomatic and hard convention ... thoroughly hardened and anti-fragile ... with full request telemetry"). One sender, `scripts/imsg-say.ts`; one footer module shared with Telegram; one local ledger; one guard against the doors around it. Procedure: [imessage-send](./skills/imessage-send/SKILL.md).

- **Footer.** The last line, one newline after the body, plain text (iMessage has no italics): `via Claude Code · cc:<8 hex> · im:<6 hex>` for a person's session, `via <bot name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>` for an Orca bot. It is the older (2026-12-03) Telegram line with `· im:<ref>` in place of Telegram's `· #<id>`; Telegram's footer v3 does not apply to iMessage: `footerLine(bot, "plain", { kind: "imessage", ref })` in `scripts/session-footer.ts`. No name signature (instant messages carry none). The body may carry no footer of any form, no hand-typed `… · bot:<8 hex>` line and no `im:` reference (`imessageBodyProblem`); a bot session missing its name, id or session id is refused. All refusals exit 2 with nothing sent.
- **The `im:` reference.** Telegram's footer ends with the message's own ID, added by an edit after the send. iMessage can do neither (no ID before sending; no edit with SIP on), so `imsg-say` mints the reference BEFORE the send: 6 lowercase hex from the CSPRNG, unique against every ref in the ledger. Because it is unique and in the text, it also finds the sent row in chat.db when `imsg` reports no GUID.
- **Send, then confirm.** `send` wraps `imsg send --json`, the text passed as one `--text=<text>` argument (imsg's parser reads a separate value that starts with `-` as an option, so a bulleted body would otherwise never send); `reply --to-guid|--to-rowid` wraps `imessage-reply` (Messages' own threaded "Reply…" through the accessibility tree, SIP on; one-to-one chats only). Afterwards chat.db (read-only) must hold an outgoing row in the handle's chat, marked sent (`is_sent=1`), with no error, whose text ends with the footer, and for a reply with `thread_originator_guid` set to the target; the reported GUID is used only when its row is this message, else the footer's unique ref finds it. Exit codes: `0` sent and confirmed (or `already_sent`, below), `1` failed, `2` refused before sending, `3` sent or possibly sent but unconfirmed, `4` sent and confirmed but the ledger's final line could not be written. A missing or non-executable tool is a refusal (exit 2) before anything is recorded as pending. A send is never retried automatically.
- **Attachments (1.3.0, issue #64).** `send --file <path>`, once per send, with or without `--text-file`. Evidence from imsg 0.22.0's source: `imsg send` keeps only the last `--file`, stages a copy named after the file, and sends the text and then the file as two separate Messages sends, so chat.db gets a text row and, after it, an attachment row with empty text (`message_attachment_join` → `attachment`, `transfer_name` = the file's basename, measured on this Mac's chat.db). An attachment has no caption, so the footer and its `im:` ref ride on the text row, and a file sent alone gets a text row that is the footer line only. A second `--file` is refused (it would silently replace the first), as is a missing, unreadable, empty or directory path (exit 2, nothing sent). The path is resolved as the filesystem resolves it (`realpath(3)`: symlinks, then `..`), the file is copied into a private snapshot (mode 700, removed when the run ends), and the copy is hashed and handed to imsg, so the file sent is exactly the file the ledger describes even if the original changes during the lock wait. imsg reports only the text row's GUID, so the attachment row is attributed by place and time alone: outgoing, in the text row's own chat (by `chat.ROWID`, so an SMS and an iMessage chat sharing an identifier cannot be mixed), a higher ROWID than the text row, within 60 s of it, `transfer_name` exactly the file's name, not claimed by another attempt. Exit 0 needs exactly one such row, `is_sent=1`, no error. Two or more such rows (the same file sent from another device) are ambiguous; none, an unsent one or one with an error leave a partial send: all are exit 3 (`sent_unconfirmed`), because the text DID go out, so the same request is refused as a retry until `--resend-after-check`. The ledger's argv keeps each `--file` value as its file name only. Known limit: while imsg reports no identifier for the attachment row, a single file of the same name sent into the same chat from another device within those 60 s, while this send's own attachment never appears, would be credited to this send (the per-user lock rules out another imsg-say send). Reconcile seeds its claimed rows from every attachment the ledger already recorded. Scratch copies are removed when the run ends; a killed run's copies are removed by the next run after an hour. Logic: `scripts/imsg-attach.ts`.
- **Chat targets (1.3.0).** `send --chat-guid | --chat-id | --chat-identifier` instead of `--to` (exactly one target), for a group chat or any chat by its chat.db identity. The chat is resolved in chat.db before the send (unknown, or a `--chat-identifier` naming more than one chat, is refused), imsg is called with `--chat-guid=<resolved guid>`, the rows are confirmed in that chat by `chat.ROWID`, and the ledger records it under `chat`. `--service` goes with `--to` only. `reply` stays one-to-one and text-only: `imessage-reply` takes a one-to-one handle.
- **Crash safety and runtime.** An intent line (outcome `pending`) goes into the ledger BEFORE the tool runs, and the result line after it, with the same ref. A run that is killed (a Bash timeout, say) leaves the intent pending; the next run, or `ledger reconcile`, looks the ref up in chat.db and records `sent_confirmed`, `sent_unconfirmed` or `interrupted`. A request RETRIES an earlier attempt when it names its ref (`--retry-ref im:<ref>`) or, within 24 hours, repeats the handle, body (trailing whitespace dropped) and reply target of an attempt whose run never reported a result (settled by reconcile, `settled_by: reconcile`) or of an `interrupted` or `sent_unconfirmed` one. A retry of an attempt that went out sends nothing and exits 0 (`already_sent`); a retry of an uncertain one is refused until `--resend-after-check`. A send that finished normally told its caller so: the same text again, or the same "Yes" to a different message, is a new message and is sent. `ledger reconcile` on a ledger it cannot write exits 5 with a JSON error; a send in that state refuses (exit 2). `--timeout-s` (default 100, 15 to 900) bounds the whole run, lock wait included, so the default fits Claude Code's 120 s Bash timeout; a caller that raises it raises its Bash `timeout` above it. One send at a time per user: a lock at `~/.local/state/imsg-say/send.lock` (`IMSG_SAY_LOCK`), whatever the ledger path; a dead owner's lock is renamed aside before removal, so only one contender takes it over.
- **Ledger.** `${XDG_DATA_HOME:-~/.local/share}/imsg-say/sent.jsonl` (`--ledger` or `IMSG_SAY_LEDGER` overrides it), local only, append-only, mode 600: an intent and a result line per send, one line per refusal, none for a dry run. Fields: BC time with offset, ref, mode, channel, handle, bot name and id, Claude Code session, Orca item and label, in-reply-to GUID and ROWID, the chat of a chat target (ROWID, GUID, identifier, style, display name), the request (argv, service, SHA-256 and length of body and final text, NEVER the text; each file's name, size and SHA-256, NEVER its content) and the result (exit, outcome, reason, ROWID, GUID, service, delivered, `thread_originator_guid`, error, each file's attachment row, the tool's exit and its stderr with every stretch of 8+ characters shared with the text replaced by `[text]`), plus tool versions. A retry matches on handle, chat, body, files and reply target. Schema: `scripts/imsg-ledger.schema.json`. `ledger show` (newest line per ref; `--all` for every line), `ledger path`, `ledger reconcile`, `ledger migrate --from` (the first ledger's lines, 2026-12-13; only its known fields are copied).
- **Guard.** itp-hooks' [imessage-raw-send-guard](../itp-hooks/docs/imessage-raw-send-guard.md) denies `imsg send` and its siblings, `imessage-reply` without `--dry-run`, `osascript` telling Messages to send, messaging shortcuts and inline code doing the same; reading passes. Since 1.3.0 no agent workflow needs the raw sender: text, a file and a group chat all go through `imsg-say send`, a threaded reply through `imsg-say reply`.
- **Interface.** `bun scripts/imsg-say.ts spec` prints every command, flag, environment variable and exit code as JSON. Modules: `imsg-say.ts` (CLI and send flow), `imsg-confirm.ts` (chat.db confirmation and reconcile), `imsg-attach.ts` (file checks and attachment rows), `imsg-chatdb.ts`, `imsg-ledger.ts`. Tests: `imsg-say.test.ts` and `imsg-say-files.test.ts` (fake `imsg`/`imessage-reply` and a fixture chat.db from `imsg-say.fixture.ts`; nothing is sent), `imsg-footer.test.ts`.

## Lark (lark-say)

The SSoT for every agent-sent Lark (Larksuite IM) message posted as the owner (2026-12-13), built on the iMessage pattern above: one sender, `scripts/lark-say.ts`; the same footer module; one local ledger; one guard. Procedure: [lark-send](./skills/lark-send/SKILL.md).

- **Transport.** The official `lark-cli`, signed in as the owner: `im +messages-send --as user (--chat-id oc_… | --user-id ou_…)` and `im +messages-reply --as user --message-id om_… [--reply-in-thread]`, always `--msg-type post --content -` (the content on stdin, never argv) and `--idempotency-key lk-<ref>-<16 hex>` (Lark delivers at most one message per key per hour; the random part keeps two machines with their own ledgers apart). Not the Lark MCP server. `lark-cli` can exit 0 on an API error, so the sender reads its JSON envelope (`ok`, `data`, `error`), never its exit code alone.
- **Footer.** The last paragraph of a rich-text (post) message, ONE text element styled `["italic"]`: `via Claude Code · cc:<8 hex> · lk:<6 hex>`, or `via <bot name> · bot:<8 hex> · cc:<8 hex> · lk:<6 hex>` for an Orca bot. It is the older (2026-12-03) Telegram line with `· lk:<ref>` where Telegram has `· #<id>`; Telegram's footer v3 does not apply to Lark: `footerLine(bot, "plain", { kind: "lark", ref })`. The body goes before it as one `md` element (Lark markdown), or with `--plain` as one literal text element per line. The footer is never markdown, so a bot name with `_` or `*` cannot break it. A bot session missing its name, id or session id is refused, and `--no-footer` is refused for everyone (lark-say has no unfootered mode). The body may carry no footer of any form, no hand-typed bot line and no `im:` or `lk:` reference (`larkBodyProblem`). All refusals exit 2 with nothing sent.
- **The `lk:` reference.** Lark's edit API refuses a user token (lark-cli 1.0.101's own help for `im +messages-edit`: "bot only (the edit API does not accept user tokens)"), so the om_ id cannot be appended after the send as Telegram's is. lark-say mints the reference BEFORE the send: 6 lowercase hex from the CSPRNG, unique against every ref in the ledger.
- **Confirm.** `lark-cli api GET /open-apis/im/v1/messages/<om_id> --as user` (not `+messages-mget` or `+chat-messages-list`: they need a scope the app lacks). The read-back must show the same om_id, not deleted, in the target chat (for a chat send), its stored text ending with this footer, and for a reply `parent_id` (or `root_id`) set to the target and, with `--reply-in-thread`, a `thread_id`. Whether the footer element reads back italic is recorded (`footer_italic`) and noted, not required. Exit codes are imsg-say's: `0` confirmed (or `already_sent`), `1` Lark rejected the request (an API error: nothing sent), `2` refused before sending, `3` sent or possibly sent but unconfirmed, `4` confirmed but the ledger's final line could not be written (the JSON output still has the om_ id).
- **Crash safety.** An intent line (outcome `pending`) goes into the ledger before lark-cli runs. Lark gives a user no way to find a message by its text without a chat-history scope, so a stopped attempt is settled as `interrupted` by the next run or `ledger reconcile`, and the same text to the same target (or `--retry-ref lk:<ref>`) is refused until `--resend-after-check`. A resend within 55 minutes of the stopped attempt reuses its ref and idempotency key, so if the first did go out Lark delivers no second copy. A send that finished normally is never a retry. One send at a time per user (`~/.local/state/lark-say/send.lock`, `LARK_SAY_LOCK`); `--timeout-s` (default 100, 15 to 900) bounds the run.
- **Ledger.** `${XDG_DATA_HOME:-~/.local/share}/lark-say/sent.jsonl` (`--ledger` or `LARK_SAY_LEDGER`), local only, append-only, mode 600. Fields: BC time with offset, ref, mode, target, `message_id` and `chat_id` once known, bot, Claude Code session, Orca item and label, the request (argv, format, thread flag, idempotency key, SHA-256 and length of the body and of the post content, NEVER the text) and the result (exit, outcome, reason, msg_type, `footer_italic`, parent/root/thread ids, lark-cli's error with every stretch shared with the text replaced by `[text]`). Schema: `scripts/lark-ledger.schema.json`. `ledger show [--since|--ref|--json|--all]`, `ledger path`, `ledger reconcile`.
- **Guard.** itp-hooks' [lark-raw-send-guard](../itp-hooks/docs/lark-raw-send-guard.md) denies `lark-cli im +messages-send|+messages-reply` and `api POST …/im/v1/messages` as the user (or with no `--as`), and the owner's local `lark-send.mjs` / `lark-msg.mjs send|reply|quote|thread` / `mcp-call.mjs call im.v1.message.create|reply`; `--as bot`, `--dry-run` and reads pass.
- **Interface.** `bun scripts/lark-say.ts spec` prints every command, flag, environment variable, exit code and the exact lark-cli calls as JSON. Tests: `lark-say.test.ts` (a fake `lark-cli` that stores and reads back; nothing is sent), `lark-footer.test.ts`.

## Skills by area

### Messaging

| Skill                                                | Purpose                                 |
| ---------------------------------------------------- | --------------------------------------- |
| [send-message](./skills/send-message/SKILL.md)       | Send text messages                      |
| [send-media](./skills/send-media/SKILL.md)           | Send files, photos, videos, voice notes |
| [forward-message](./skills/forward-message/SKILL.md) | Forward messages between chats          |
| [pin-message](./skills/pin-message/SKILL.md)         | Pin/unpin messages                      |
| [imessage-send](./skills/imessage-send/SKILL.md)     | iMessage/SMS through imsg-say           |
| [lark-send](./skills/lark-send/SKILL.md)             | Lark messages as the owner via lark-say |
| [delete-messages](./skills/delete-messages/SKILL.md) | Delete messages                         |
| [mark-read](./skills/mark-read/SKILL.md)             | Mark chats as read                      |

### Discovery & Search

| Skill                                                | Purpose                                  |
| ---------------------------------------------------- | ---------------------------------------- |
| [list-dialogs](./skills/list-dialogs/SKILL.md)       | Browse chats, read messages, whoami      |
| [search-messages](./skills/search-messages/SKILL.md) | Global + per-chat message search         |
| [find-user](./skills/find-user/SKILL.md)             | Resolve username/phone/ID → profile info |

### Group & Channel Management

| Skill                                              | Purpose                              |
| -------------------------------------------------- | ------------------------------------ |
| [create-group](./skills/create-group/SKILL.md)     | Create groups, supergroups, channels |
| [manage-members](./skills/manage-members/SKILL.md) | Invite, kick, list members           |

### Media, Archival & Setup

| Skill                                                | Purpose                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| [download-media](./skills/download-media/SKILL.md)   | Download files from messages                                |
| [setup](./skills/setup/SKILL.md)                     | First-time auth + credential setup                          |
| [draft-message](./skills/draft-message/SKILL.md)     | Post a long or sensitive draft to Saved Messages for review |
| [dump-channel](./skills/dump-channel/SKILL.md)       | Archive a channel or chat to NDJSON with all media          |
| [cleanup-deleted](./skills/cleanup-deleted/SKILL.md) | Purge deleted or ghost accounts from dialogs and contacts   |

## Quick Reference

```bash
ROOT="$(cc-plugin-root tlg)"
SCRIPT="$ROOT/scripts/tg-cli.ts"

# Messaging
bun "$SCRIPT" send <to> "text" [--html] [--attn @user|ID|ID=Name] [--allow-bare-name] [--no-msg-id] [--no-footer]
bun "$SCRIPT" send-file <to> /path/to/file [-c "caption"] [--html]
bun "$SCRIPT" forward <from> <msg_ids...> <to>
bun "$SCRIPT" edit <chat> <msg_id> "new text"
bun "$SCRIPT" relink <chat> <msg_ids...>     # make the links of sent messages exact
bun "$SCRIPT" delete <chat> <msg_ids...>     # ids: spaces and/or commas; prints "deleted N of M", exit 1 if they differ
bun "$SCRIPT" pin <chat> <msg_id> [--unpin] [--silent]
bun "$SCRIPT" mark-read <chat>

# Reading & Search
bun "$SCRIPT" read <chat> [-n 10] [--around ID | --after ID | --before ID] [--topic ID] [--json] [--utc]
bun "$SCRIPT" thread <chat> <msg_id> [--replies]   # what a reply answers: climb its ↩ chain
bun "$SCRIPT" search "query" [--chat <chat>] [--from <user>]   # global results name their {chat}
bun "$SCRIPT" dialogs
bun "$SCRIPT" whoami
bun "$SCRIPT" find-user @username

# Media
bun "$SCRIPT" download <chat> <msg_id> [-o /path]
bun "$SCRIPT" dump <chat> <out_dir> [--no-media] [--after ID]

# Groups
bun "$SCRIPT" create-group "Title" [--type supergroup|channel|group]
bun "$SCRIPT" invite <group> @user1 @user2
bun "$SCRIPT" kick <group> @user
bun "$SCRIPT" members <group> [--admins] [--search "name"]
```

All commands accept `-p <profile>` (default: the file's `default`, else its first profile).

## Credentials

Fetched from 1Password at runtime via `op item get`. Each profile maps to a different 1Password item.

**Override**: Set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` env vars to skip 1Password.

**Service-account token** (no Touch ID prompt): resolved by `scripts/op-sa-token.ts` from the first of `OP_SERVICE_ACCOUNT_TOKEN` (already exported), `OP_SA_TOKEN_CMD` (a command printing the token, run as a plain argv with no shell, e.g. `vault get op-service-account token`) or `OP_SA_TOKEN_FILE` (a file you name). There is no default path. With none set, `op` uses the 1Password app; a source that is set but fails is an error, never skipped.

## Upstream

MTProto client library is **GramJS** (`telegram` on npm):

- **Canonical**: <https://github.com/gram-js/gramjs> · docs <https://gram.js.org>
- Vendored, not installed: `scripts/vendor/telegram.js` is bundled from `scripts/bun.lock` by `scripts/vendor-plugin-deps.ts` (`moon run repo:vendor-deps` rebuilds it after a lockfile change).
