# Gmail Commander Plugin

> Gmail CLI + draft builder for interactive use, plus the shared Telegram bot code that an unattended deployment imports. 1Password OAuth.

**Hub**: [Root CLAUDE.md](../../CLAUDE.md) | **Sibling**: [calcom-commander CLAUDE.md](../calcom-commander/CLAUDE.md)

**Skill**: [bot-process-control](./skills/bot-process-control/SKILL.md) — where the bot and digest actually run, how to check them, and what never to start on a workstation.

**Skill**: [mailbox-consolidation](./skills/mailbox-consolidation/SKILL.md) — folding consumer Gmail and other-tenant mailboxes into one shared Workspace inbox: the mechanism per source, the routing-rule spam default that silently drops copies, and forward-first-then-final-import.

## Where things run

Nothing in this plugin runs as a background job on a workstation any more. The laptop launchd jobs `com.example.gmail-commander-bot` and `com.example.gmail-commander-digest` were retired on 2026-09-24; do not recreate them, and do not add launchd templates back to this plugin.

| Component           | Where it runs                                                                  | Entry point in this plugin                      |
| ------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------- |
| Gmail CLI (`gmail`) | Interactively, wherever an agent or the operator calls it                      | `scripts/gmail-cli/gmail` (tracked launcher)    |
| Draft builder       | Interactively                                                                  | `scripts/gmail-draft.ts`                        |
| Interactive bot     | A private Restate tenant on an always-on Mac mini (`GmailBot`, `GmailBotChat`) | `scripts/bot.ts` → `buildBot()`, `scripts/lib/` |
| Scheduled digest    | The same tenant (`GmailDigest`), with its own implementation                   | none — see below                                |
| OAuth token minting | The same tenant (`GmailAuth`), from a refresh token held in its secret store   | none                                            |

The tenant is deployed from a **private repository**, and every operational task for it — deploy, restart, logs, secret rotation, OAuth re-consent — follows that repository's runbook. This public plugin deliberately carries no host names, deploy commands or credential locations for it.

### The contract the deployment depends on

The deployment bundles this plugin's code at deploy time and ships the CLI, so the following are load-bearing. Changing them changes what runs in production, silently, on the next deploy:

- `scripts/bot.ts` exports `buildBot({ mailFilter, claudeStart })`, which returns `{ bot, state, config, mailFilter, claudeStart }` with every command and callback registered, and starts no transport. The tenant owns its own durable `getUpdates` chain and feeds each update in through `bot.handleUpdate()`.
- Importing `scripts/bot.ts` must never take the PID lock or start polling. `main()` is guarded by `import.meta.main` for exactly that reason: Telegram permits one `getUpdates` consumer per token, and a second poller makes both unreliable (the tenant pages on the resulting `409 Conflict`).
- `mailFilter` (optional, `scripts/lib/mail-filter.ts`) is a rule of the caller about which mail the bot may show, beside the rules of the CLI. Every way from mail to Telegram or to the model asks it, after Gmail gave the text and before it is used: lists, search, one message, `/digest`, the tools of the model; free questions ask it too, and forwarded messages do not go to the model. It fails closed and what it hides is counted. One free question has one time limit (`AGENT_TIMEOUT_MS`), checks included; at its end the model is stopped. **A new command, tool or button that shows mail must go through `onlyShown` or `assertShown`.** `buildBot()` gives the filter back so that a caller can prove that this version knows it. The rule itself never belongs in this public repository.
- `claudeStart` (optional, `scripts/lib/claude-start.ts`) gives the working folder and ALL variables of each Claude that the bot starts. Claude Code lists its whole working folder at every start, also without tools, so a service that runs in `/` walks the disk and macOS asks the person at the screen for access to Photos, Documents and the data of other apps: give it an empty folder. It is asked before each start; when it throws, no Claude starts. Every `query()` takes its options from `claudeOptions()`. Tests: `scripts/claude-start.test.ts`.
- **The bot only reads mail.** It makes, changes and sends nothing, and the model has no tool for it (`scripts/lib/read-only.ts`). The bot can start only the commands `list`, `search`, `read` and `drafts` of the CLI, and `scripts/read-only.test.ts` fails when code that writes mail comes into `bot.ts` or `scripts/lib`; a deployment can use its search (`scripts/testing/writes-mail.ts`) on its own files. Old Reply buttons and a typed `/compose`, `/reply` or `/abort` get one answer that says so. Drafts are made by the CLI and `gmail-draft.ts`.
- `scripts/lib/*` is imported through `bot.ts` (bot factory, commands, callbacks, state, audit, Gmail client, formatting, chunking, agent router, circuit breaker, triage). Keep every export behaviour-identical.
- `scripts/lib/gmail-client.ts` shells out to the `gmail` CLI. `GMAIL_CLI_BIN` points it at the shipped copy; without it the default is the marketplace path, which exists only on a workstation. Since 2026-12-07 `scripts/gmail-cli/gmail` is a tracked bash launcher and the compiled binary is `gmail-bin` beside it (`bun run build`); the launcher runs the binary when present and current, else `bun cli.ts`. `GMAIL_CLI_BIN` may name either file, but a deploy that copied the built `gmail` file alone now copies the launcher and must ship the whole `scripts/gmail-cli/` directory (or point at `gmail-bin`).
- `scripts/gmail-cli/` is shipped as a directory. Its one runtime package, `@googleapis/gmail`, is vendored in `vendor/googleapis-gmail.js` (built from the committed `bun.lock` by `scripts/vendor-plugin-deps.ts`, #91), so `bun cli.ts` and `bun run build` need no install.

The scheduled digest does **not** use this plugin's code.

## Bot Commands (7 total, all of them read)

SSoT: `BOT_COMMANDS` in [`scripts/lib/commands.ts`](./scripts/lib/commands.ts).

| Command    | Description                                  |
| ---------- | -------------------------------------------- |
| `/inbox`   | Show recent inbox emails                     |
| `/search`  | Search emails (Gmail query syntax)           |
| `/read`    | Read email by ID                             |
| `/drafts`  | List draft emails                            |
| `/digest`  | Triage the last N hours now (default 6)      |
| `/status`  | Bot status and stats                         |
| `/help`    | Show all commands                            |

## The sign-in of the interactive CLI

- An account signs in from its two sign-in files or from the owner's vault (`sign_in_from`), never from both. The CLI refreshes an expired access token itself.
- **Consent is for a person at a terminal.** Without a saved sign-in the CLI exits 1 and names the `gmail auth` command for Orca's floating terminal. Never loop over accounts to see which ones work, and never set `GMAIL_ALLOW_BROWSER_CONSENT` for an agent.
- **Reading only:** `gmail auth --read-only` makes a sign-in that cannot draft or send, and `gmail auth --show-permissions` prints what Google says a stored one may do: [`docs/oauth-sign-in.md`](./docs/oauth-sign-in.md#a-sign-in-that-only-reads-mail).
- "Not signed in", or `invalid_grant`: tell the owner. The files, the causes, a host without 1Password and a rotated client: [`docs/oauth-sign-in.md`](./docs/oauth-sign-in.md). The vault: [`docs/vault-sign-in.md`](./docs/vault-sign-in.md).

## Environment Variables

`GMAIL_OP_UUID` names the account and is the only one that the CLI always needs. The bot needs `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and `HAIKU_MODEL`; in the deployment they come from its own secret store, and none of them belongs in a workstation env file. All variables, with what reads them: [`docs/environment-variables.md`](./docs/environment-variables.md).

## Canonical Gmail draft builder + guard

**Every Gmail draft create/replace goes through `scripts/gmail-draft.ts`** — enforced by the PreToolUse(Bash) hook `hooks/gmail-draft-guard.sh`, which BLOCKS ad-hoc drafts-API writes (no escape for a raw write; read-only GET fetches pass, and so does one fixed `curl` form to a local helper that an administrator [put on a list](./docs/draft-integrity-guards.md#approved-sockets-a-local-helper-that-an-administrator-vouches-for-2027-01-02)).

→ **Six layers now stand between a composed message and a draft** (builder enforcement, mojibake detection, a builder test gate, a post-write read-back, one draft per thread, and no earlier version lingering). What each is _observed_ to do, how two of them were caught silently not working, and the both-directions checks to re-run after touching any of them: [`docs/draft-integrity-guards.md`](./docs/draft-integrity-guards.md).

**Why:** Gmail hard-folds ingested `text/plain` at about 72 columns, so ad-hoc drafts show mid-paragraph breaks. The builder sends `multipart/alternative` with a `text/html` part, so the draft reflows like one composed in Gmail.

**Write emphasis in Markdown; it arrives as rich text.** In the body file, `**bold**`, `*italic*` or `_italic_`, and `` `code` `` become real bold, italic and code in the HTML part, and the plain-text part drops the markers. Identifiers stay literal (`snake_case_name`, `2*3*4`). Never hand-write HTML or leave asterisks for the recipient to read.

**An ordinary paragraph is never a list (2026-12-25).** `-`, `*`, `+` and `•` always make an item; numbers and letters only in sequence (`1. 2.`, `a. b.`, `i. ii.`), so "Dr. Example," never gets a bullet. The rule is `scripts/body-lists.ts` alone: never add a second marker pattern, and never a list of titles to the rule. Its `findListProblems` checks the finished HTML against the body before upload. For authors: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "Lists".

**Quote people verbatim in `>` blocks; they arrive in their own colour.** Every quotation in a draft is the other person's exact words, one `>` block per passage, with the reply outside it. The HTML part renders each block as a coloured, left-barred `<blockquote>` (`QUOTE_BLOCK_STYLE`); the plain-text part keeps `>`. This is the house style for every reply: one quoted passage, then the answer to it. An inline quotation is marked `<q>"exact words"</q>` and arrives italic with its quote marks upright; the marker reaches neither part, and the read-back proves both (since 2026-12-03, logic in `scripts/gmail-cli/lib/inline-quotes.ts`, shared by the CLI). The convention, the command and its edge cases (multi-line sign-off, quoting only the sender's own text) are in [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "Replying to someone: the house style".

```bash
bun $HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts \
  --account <tokenbase>            # token base name in ~/.claude/tools/gmail-tokens/
  --body <file.md>                 # body text; paragraphs unwrap, URLs auto-link
  --from 'Name <addr@example.com>' \
  [--reply-to <messageId>]         # derives Subject/In-Reply-To/References/threadId
  [--to a@b]... [--cc c@d]... [--subject '…'] [--replace <staleDraftId>]
  [--attach <file>]...             # repeatable; each file's SHA-256 is verified after upload
  [--prune-superseded]             # delete earlier versions of this draft found in other threads
  [--github-repo owner/repo]       # bare #N links to this repo; its links read #N
  [--github-reader <login>]...     # everyone who will open GitHub links; private repos are checked with gh
  [--github-access-ok '<reason>'] [--no-github-access-note]
  [--dry-run]                      # every check, no draft
  [--google-authuser <work address>]  # Google file links open in this signed-in account
# stdout: {"draftId":"…","threadId":"…","account":"…","replaced":…,"attachments":[…],"pruned":[…],"superseded":[…],"related":[…],"lingeringCheck":"ok","githubAccess":{…},"accessNote":"…","googleAuthuser":{"email":"…","links":N}|null}
# exit: 0 clean · 1 failed · 3 earlier versions still linger · 4 the lingering check could not read the folder · 5 --reply-to a private thread · 6 private-address list unreadable · 7 --reply-to a thread that could not be checked · 9 refused by the sender rules
```

**GitHub issue links (2026-11-25).** Issue references become short links (`#12`, `acme/handbook#12`), every private repository linked is checked with `gh` for each `--github-reader` (the run refuses when one cannot open it), and the email gets a note that the links need access. Logic in `scripts/github-links.ts`; the rules: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "GitHub issue links".

**No earlier version may linger (2026-11-21).** Every run compares the new draft with every other draft in the account (`scripts/lingering-drafts.ts`): the same sender, a shared recipient and the same subject, once Braille Tally cells and `Re:` are ignored, is an earlier version; another subject to the same people is reported as `related`. For a batch whose drafts in play are listed in a manifest, `scripts/gmail-drafts-audit.ts --account <tokenbase> --keep-file <manifest> [--prune]` flags everything else from the same sender to the same people. Procedure: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "No earlier version may linger".

## Sender rules: who may write to certain people

`~/.claude/tools/mail-sender-rules.txt` (private) can say three things. **Agents do not send** (`no-sending`): the owner presses Send. **Every draft needs the owner's confirmation of its sender** (`confirm-drafts`). **Mail to certain people leaves only from certain domains.** The mail tool refuses with **exit 9**; the hook `mail-sender-guard.ts` refuses the other ways that it knows, in every agent program that starts it. It is a guard against mistakes, not a lock.

- **The card:** a draft without confirmation is refused, and the refusal prints a card. Put it to the owner with AskUserQuestion, unchanged and in full, then run the same command again. It is good for one draft and 30 minutes. Never write a record, never fill in the answer, never change a word or the order of the answers, never take another yes for it.
- **WRONG SENDER** on the card or in the refusal: take the allowed sender that it names. Only the owner makes an exception, by its own answer, which stands last.
- **Programs that may send** stand in `send-program` lines of that file, written by the owner. In another worktree the same program runs when it is a version from `origin/main`; run the copy of your own worktree, because it writes its data beside itself. That a script is committed, or has a marker, opens nothing where that file exists. Checking, formatting and testing a file with mail code is no run of it and goes on.
- **A refusal is final:** never use another mailbox, sender, tool or wording to get round it. If no allowed address can send the mail, ask the owner. For one single mail the owner can confirm another sender, on the card, but none of the never list.
- **Before Send:** every card or message that asks the owner to press Send names From, To and Reply-To in full, as the tool prints them after the draft. The tool compares what Gmail stored with what was confirmed; a difference is a failure, never a detail.
- **About these people, but to somebody else:** no program can see that. Use an allowed sender there too.

The file, the table of programs, how strong the confirmation is, what is not covered: [`docs/sender-rules.md`](./docs/sender-rules.md).

## Private addresses: mail only the owner reads

A conversation that involves an address in `~/.claude/tools/gmail-private-addresses.txt` is never shown to an agent by any tool here, and one message is enough to hide the whole thread. **This is a rule in the tool, not a lock**: the token can still read everything, so never look for another way to the mail.

- **Exit 5:** refused, the message is private or left out by a rule. **Exit 6:** the list cannot be read, so nothing is read. **Exit 7:** nobody knows, because a check failed or Google wants a person's approval; never report that as private. **Exit 8:** a list is shown but may not be complete; never report it as "nothing found".
- **The lines of the list:** an address, an address with `before <time>`, `visible-address`, `no-ai-domain` (mail of a company whose subject says NO AI). Older versions refuse a line that they do not know, with exit 6: update the plugin first. `gmail check-list <file>` judges a candidate.
- **One place decides:** `threadVerdict` in `scripts/gmail-cli/lib/private-addresses.ts`. A new content rule belongs there, and every new read path must screen through it. Never scan a message on its own elsewhere.
- **Never commit a real address:** tests and docs use example.com. An error carries a status and fixed words, never an address, a Message-ID or Gmail's answer.
- The scheduled digest has its own implementation in the private deployment and is **not** covered by this code.

The matching rules, the retry rule, complete answers, the tests and the reasons: [`docs/private-addresses.md`](./docs/private-addresses.md). Read it before you change anything about screening.

## Accounts, routes and limits: `gmail-routes.json`

From 2027-02-01 Google's terms require AI agents to use Google's Gmail MCP server, on personal and company accounts. Accounts that have not moved yet are still on the direct route: [`docs/google-mcp-route.md`](./docs/google-mcp-route.md). `~/.claude/tools/gmail-routes.json` says for each account which route it takes, `direct` or `google-mcp`. An account that it does not name stays direct, and a file that cannot be understood stops every program. Never infer a route.

| The account can have | What it does | Document |
| --- | --- | --- |
| `route`, `mailbox`, `requests_a_day`, `own_addresses`, `lists_complete_until` | the way to Gmail, its limit, and how far a list counts as complete | [google-mcp-route](./docs/google-mcp-route.md) |
| `closed_labels` | closes every conversation with one of these labels | [closed-labels](./docs/closed-labels.md) |
| `drop` | leaves out single messages from or to an address, and counts them | [drop-list](./docs/drop-list.md) |
| `folders` | works only for a program started inside one of them | [rules-for-changes](./docs/rules-for-changes.md) |
| `sign_in`, `reads_visible` | a reader: sees only the conversations with its own addresses | [reader](./docs/reader.md) |
| `sign_in_from`, `address` | takes the sign-in from the owner's vault | [vault-sign-in](./docs/vault-sign-in.md) |

**For every agent that uses the tools:**

- Never run `gmail approve` or `gmail auth` for the owner (`gmail auth --show-permissions` is allowed), and never answer Google's approval question.
- No variable switches a protection off (labels, private addresses, drop list, folders): what the standard files close stays closed. The file that `GMAIL_ROUTES_FILE` names can choose an account's route and daily limit, and can close more.
- Requests on `google-mcp` are dear (5,000 a day by default, a search counts 10).
- On `google-mcp` drafts are only ever made, never changed or deleted.

**Before you change the code, read [`docs/rules-for-changes.md`](./docs/rules-for-changes.md).** The rules that are broken most easily:

- A new request for something to show passes through `assertStillOpen` or `stillOpen`, asks for `DROP_HEADERS`, and on `google-mcp` shows only what was judged, from the same answer.
- A new Gmail call goes through `createGmailClient()` or `connect()`, and one that Google's server cannot serve ends in a `RouteCannotError`.
- A new command that lists something goes through `printList`; a new flag goes through `readArguments`, never `process.argv`.
- Never write another pattern for addresses: `mailboxes` and `entriesOf` in `lib/addresses.ts` are the two readers.
- A reader is told nothing about other mail: look at `source.reads` before a new line, count or command.
- Start another program only with `startProgram`, and call `assertSafeStart()` before a new way to a sign-in. Never call the real vault in a test.
- A new setting that closes something is merged from both files in `settingFor`.
- A change in a rule file needs a new `RULES_VERSION`; the test prints it.

## Nothing here sends mail: send guard and the token directory

**No tool in this plugin sends Gmail, and none may be written ad hoc.** A human sends every draft from Gmail, where the From line is visible. `hooks/gmail-send-guard.ts` denies direct calls to the send endpoints and raw reads of the cached OAuth tokens in `~/.claude/tools/gmail-tokens/`, on Bash, Write, Edit, MultiEdit, Read and Grep. A message sent without a From header goes out under the account's **default** send-as identity, and on 2026-10-08 that was the wrong identity on both accounts a raw send used.

To see which mailbox each cached token owns, its send-as aliases and which one is the default, run the sanctioned reader (it never prints a token):

```bash
bun $HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-accounts.ts [--account <tokenbase>] [--json]
```

What the guard catches, what it allows, its escape token and its known gaps: [`docs/gmail-send-guard.md`](./docs/gmail-send-guard.md).

Gotcha the builder also absorbs: Gmail's `drafts.update` rejects with `400 Message not a draft` on threaded drafts — the tool always creates-then-deletes (`--replace`) instead of updating.

## Hooks

| Hook                         | Event                                                 | Purpose                                                             |
| ---------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------- |
| `gmail-draft-guard.sh`       | PreToolUse (Bash)                                     | Blocks ad-hoc drafts-API writes; drafts go through `gmail-draft.ts` |
| `gmail-mojibake-detector.sh` | PreToolUse (Bash)                                     | Blocks drafts whose Subject or body carries UTF-8-as-Latin-1 bytes  |
| `gmail-send-guard.ts`        | PreToolUse (Bash, Write, Edit, MultiEdit, Read, Grep) | Denies direct Gmail sends and raw reads of the cached OAuth tokens  |
| `mail-sender-guard.ts`       | PreToolUse (Bash, Write, Edit, AskUserQuestion, MCP)  | Refuses the ways to send that it knows, drafts past the mail tool, and senders against the rules |
| `draft-confirmation-card.ts` | PostToolUse (AskUserQuestion)                         | Turns the owner's answer on a draft card into a single-use record    |

## Conventions

- **Hooks**: Use `$HOME`-based paths, never `$CLAUDE_PLUGIN_ROOT`
- **Skills**: Follow Suite Pattern (Template F) with mandatory preflight
- **CLI entry point**: `"$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail"`, a tracked launcher, so it exists in every install. Never document the compiled binary as the entry point: it is gitignored, so each plugin update installs a version directory without it (incidents after 35.6.1 and 35.7.2, 2026-12-07). Proved by `scripts/gmail-cli/launcher.test.ts`, which runs the launcher from a copy of only the tracked files laid out like a fresh cache
- **CLI build (optional)**: `bun run build` in `scripts/gmail-cli/` writes the gitignored `gmail-bin` (no install: the dependency is vendored). It saves about 4 MB per run: 13 to 14 MB footprint against 16 to 18 MB for `bun cli.ts`, measured with `footprint` on 2026-12-07. The launcher skips a binary older than any source file, and never builds one itself
- **Sender alignment**: Auto-detect for replies, AskUserQuestion for new emails

## Skills

- [bot-process-control](./skills/bot-process-control/SKILL.md)
- [email-triage](./skills/email-triage/SKILL.md)
- [gmail-access](./skills/gmail-access/SKILL.md)
- [health](./skills/health/SKILL.md)
- [interactive-bot](./skills/interactive-bot/SKILL.md)
- [mailbox-consolidation](./skills/mailbox-consolidation/SKILL.md)
- [setup](./skills/setup/SKILL.md)
