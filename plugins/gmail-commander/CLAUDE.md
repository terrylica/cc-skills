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

- `scripts/bot.ts` exports `buildBot()`, which returns `{ bot, state, config }` with every command, callback and the compose/reply session flow registered, and starts no transport. The tenant owns its own durable `getUpdates` chain and feeds each update in through `bot.handleUpdate()`.
- Importing `scripts/bot.ts` must never take the PID lock or start polling. `main()` is guarded by `import.meta.main` for exactly that reason: Telegram permits one `getUpdates` consumer per token, and a second poller makes both unreliable (the tenant pages on the resulting `409 Conflict`).
- `scripts/lib/*` is imported through `bot.ts` (bot factory, commands, callbacks, state, audit, Gmail client, formatting, chunking, agent router, circuit breaker, triage). Keep every export behaviour-identical.
- `scripts/lib/gmail-client.ts` shells out to the `gmail` CLI. `GMAIL_CLI_BIN` points it at the shipped copy; without it the default is the marketplace path, which exists only on a workstation. Since 2026-12-07 `scripts/gmail-cli/gmail` is a tracked bash launcher and the compiled binary is `gmail-bin` beside it (`bun run build`); the launcher runs the binary when present and current, else `bun cli.ts`. `GMAIL_CLI_BIN` may name either file, but a deploy that copied the built `gmail` file alone now copies the launcher and must ship the whole `scripts/gmail-cli/` directory (or point at `gmail-bin`).
- `scripts/gmail-cli/` is shipped as a directory. Its one runtime package, `@googleapis/gmail`, is vendored in `vendor/googleapis-gmail.js` (built from the committed `bun.lock` by `scripts/vendor-plugin-deps.ts`, #91), so `bun cli.ts` and `bun run build` need no install.

The scheduled digest does **not** use this plugin's code.

## Bot Commands (10 total)

SSoT: `BOT_COMMANDS` in [`scripts/lib/commands.ts`](./scripts/lib/commands.ts).

| Command    | Description                                  |
| ---------- | -------------------------------------------- |
| `/inbox`   | Show recent inbox emails                     |
| `/search`  | Search emails (Gmail query syntax)           |
| `/read`    | Read email by ID                             |
| `/compose` | Compose a new email                          |
| `/reply`   | Reply to an email                            |
| `/abort`   | Cancel in-progress compose/reply at any step |
| `/drafts`  | List draft emails                            |
| `/digest`  | Triage the last N hours now (default 6)      |
| `/status`  | Bot status and stats                         |
| `/help`    | Show all commands                            |

## OAuth Token Architecture (interactive CLI)

Two-layer token system for the CLI on a workstation:

```
Browser Auth (one-time, interactive)
  → Google issues: access_token (1h TTL) + refresh_token (7d TTL in Testing mode)
  → Saved to: ~/.claude/tools/gmail-tokens/<GMAIL_OP_UUID>.json

Silent refresh (automatic, no browser)
  → The CLI refreshes an expired access_token itself on the next call
  → An optional operator-local hourly refresher can keep the cached token warm
```

### Credential Cache (TCC Anti-Pattern Fix)

The CLI uses a **two-file** strategy so repeated calls never prompt:

| File                          | Contents                                 | Changes?                       |
| ----------------------------- | ---------------------------------------- | ------------------------------ |
| `<uuid>.json`                 | access_token, refresh_token, expiry_date | On every refresh               |
| `<uuid>.app-credentials.json` | client_id, client_secret                 | Never (static OAuth app creds) |

`client_id`/`client_secret` are fetched from 1Password **once** on first run and cached locally. Subsequent runs read only local files → no `op` subprocess → no TCC prompt.

**Without 1Password** (a Linux host has no 1Password desktop app): set `GMAIL_OAUTH_CLIENT_ID` + `GMAIL_OAUTH_CLIENT_SECRET`, or `GMAIL_OAUTH_CLIENT_FILE`, from whatever secret store the machine has. They are read before the cache and never written to disk, and `GMAIL_OP_UUID` then only names the token cache. The consent page opens with `xdg-open` in a Linux graphical session; over SSH the CLI prints the URL and the `ssh -L` port forward instead. Source: `scripts/gmail-cli/lib/credential-source.ts`; doc: [env-setup.md](./skills/gmail-access/references/env-setup.md#without-1password-for-example-on-linux).

**Consent only for a person at a terminal (2026-12-05).** With no saved token, `getAuthClient` opens a consent page only when stdin is a TTY or `GMAIL_ALLOW_BROWSER_CONSENT=1` is set; otherwise it exits 1, before any 1Password read, naming the account and the `gmail auth` command to run in Orca's floating terminal. A cache or 1Password item without a non-empty `client_id` and `client_secret` is never cached, returned or turned into a consent URL. Why: an agent looping over every token base hit two bases with a `{}` cache and opened two `Missing required parameter: client_id` pages in the owner's Chrome. The bot's subprocess calls are non-interactive and so never consent; the deployment mints its own tokens (`GmailAuth`).

To force a fresh 1Password lookup (e.g., after rotating OAuth app credentials):

```bash
rm ~/.claude/tools/gmail-tokens/<uuid>.app-credentials.json
```

### Diagnosing `invalid_grant`

When the refresh token expires, the CLI reports `invalid_grant`. Fix for the CLI: move the token file aside and re-consent via browser — see [gmail-access SKILL.md](./skills/gmail-access/SKILL.md#diagnosing-invalid_grant). The deployment holds its own refresh token; renewing that one is a runbook task in the private repository.

## Environment Variables

| Variable                       | Read by                          | Required | Description                                                                                                        |
| ------------------------------ | -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `GMAIL_OP_UUID`                | CLI, `lib/gmail-client.ts`       | Yes      | 1Password item UUID for OAuth credentials; also names the token cache file                                         |
| `GMAIL_OP_VAULT`               | CLI                              | No       | 1Password vault (default: `Employee`)                                                                              |
| `OP_SERVICE_ACCOUNT_TOKEN`     | `op` (first run only)            | No       | 1Password service account for biometric-free `op read`                                                             |
| `GMAIL_OAUTH_CLIENT_ID`        | CLI                              | No       | OAuth client ID; with `GMAIL_OAUTH_CLIENT_SECRET`, replaces 1Password (Linux)                                      |
| `GMAIL_OAUTH_CLIENT_SECRET`    | CLI                              | No       | OAuth client secret; set together with `GMAIL_OAUTH_CLIENT_ID`                                                     |
| `GMAIL_OAUTH_CLIENT_FILE`      | CLI                              | No       | Client JSON from Google Cloud Console; replaces 1Password                                                          |
| `GMAIL_ALLOW_BROWSER_CONSENT`  | CLI                              | No       | `1` lets a non-interactive process open the consent page                                                           |
| `GMAIL_LAUNCHER_TRACE`         | `scripts/gmail-cli/gmail`        | No       | `1` prints which route the launcher took (binary or source) to stderr                                              |
| `GMAIL_PRIVATE_ADDRESSES_FILE` | every read path                  | No       | A second private-address list; it counts beside `~/.claude/tools/gmail-private-addresses.txt`, never instead of it |
| `GMAIL_ROUTES_FILE`            | every program                    | No       | A second routes file, for a deployment; what `~/.claude/tools/gmail-routes.json` closes stays closed               |
| `TELEGRAM_BOT_TOKEN`           | `lib/bot-factory.ts`, formatting | Bot      | Telegram bot token                                                                                                 |
| `TELEGRAM_CHAT_ID`             | `lib/bot-factory.ts`, formatting | Bot      | The one authorized chat ID                                                                                         |
| `HAIKU_MODEL`                  | `lib/agent-router.ts`, commands  | Bot      | Claude model for triage and free-text routing                                                                      |
| `GMAIL_CLI_BIN`                | `lib/gmail-client.ts`            | No       | Path to the `gmail` launcher or `gmail-bin` (default: the marketplace path)                                        |
| `CLAUDE_BIN`                   | agent router, commands           | No       | Explicit `claude` executable for the Agent SDK                                                                     |
| `AGENT_TIMEOUT_MS`             | `lib/agent-router.ts`            | No       | Per-query timeout for free-text routing                                                                            |
| `AUDIT_DIR`                    | `bot.ts`, `lib/audit.ts`         | No       | NDJSON audit log directory                                                                                         |
| `BOT_STATE_FILE`               | `bot.ts`, `lib/state.ts`         | No       | Bot state file path                                                                                                |

In the deployment these are injected from its own secret store at deploy time. None of them belongs in a workstation env file on the bot's behalf.

## Canonical Gmail draft builder + guard

**Every Gmail draft create/replace goes through `scripts/gmail-draft.ts`** — enforced by the PreToolUse(Bash) hook `hooks/gmail-draft-guard.sh`, which BLOCKS ad-hoc drafts-API writes (escape hatch: prefix the command with `GMAIL_DRAFT_ADHOC_OK=1`; read-only GET fetches pass).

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
  [--google-authuser <work address>]  # Google file links open in this signed-in account
# stdout: {"draftId":"…","threadId":"…","account":"…","replaced":…,"attachments":[…],"pruned":[…],"superseded":[…],"related":[…],"lingeringCheck":"ok","githubAccess":{…},"accessNote":"…","googleAuthuser":{"email":"…","links":N}|null}
# exit: 0 clean · 1 failed · 3 earlier versions still linger · 4 the lingering check could not read the folder · 5 --reply-to a private thread · 6 private-address list unreadable · 7 --reply-to a thread that could not be checked
```

**GitHub issue links (2026-11-25).** Issue references become short links (`#12`, `acme/handbook#12`), every private repository linked is checked with `gh` for each `--github-reader` (the run refuses when one cannot open it), and the email gets a note that the links need access. Logic in `scripts/github-links.ts`; the rules: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "GitHub issue links".

**No earlier version may linger (2026-11-21).** Every run compares the new draft with every other draft in the account (`scripts/lingering-drafts.ts`): the same sender, a shared recipient and the same subject, once Braille Tally cells and `Re:` are ignored, is an earlier version; another subject to the same people is reported as `related`. For a batch whose drafts in play are listed in a manifest, `scripts/gmail-drafts-audit.ts --account <tokenbase> --keep-file <manifest> [--prune]` flags everything else from the same sender to the same people. Procedure: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "No earlier version may linger".

## Private addresses: mail only the owner reads (2026-12-25)

A conversation that involves an address listed in `~/.claude/tools/gmail-private-addresses.txt` (one bare address per line, `#` comments) is never shown to an agent by any tool here. Lists and searches leave out the whole thread and give only a count on stderr. A direct read or reply is refused with **exit 5**. A list file that exists but cannot be read or parsed refuses every read with **exit 6**. With no file, nothing changes. The decision is always about the whole thread, in this order: headers, reply links, snippets, then the text of every message; the first private result ends it. One message that only mentions a listed address in its text hides the whole thread (owner, 2026-12-28). **This is a rule in the tool, not a lock**: the token can still read everything. Logic and adapters: `scripts/gmail-cli/lib/private-addresses.ts`, imported by the CLI library, `gmail-draft.ts`, `lingering-drafts.ts`, `gmail-drafts-audit.ts`, `attribution-parse.ts` and the bot's `lib/gmail-client.ts`. Any new read path must screen through it too.

**The NO AI rule (2026-12-26).** A line `no-ai-domain example.com` in the same file names a company domain: a message that involves an address at that domain (or a subdomain) in any screened address header and whose subject says NO AI (`NO AI`, `no ai`, `NOAI`, `NO-AI`, `NO_AI`, any dash, full-width letters, next to Chinese text; matched after RFC 2047 decoding and NFKC normalisation) is private in the same way, and so is its whole thread. A subject that cannot be read counts as NO AI. With screening on, empty or malformed headers are private too. Because Gmail starts a new thread when a reply changes its subject, a thread that passes is also checked through its `In-Reply-To` and `References` headers (one level, at most 50 ids; a failed lookup leaves the thread unchecked, see below). Versions before this rule reject the domain line and refuse every read with exit 6, which is the intended fail-closed behaviour for an old install. `gmail exists --message-id <id> [--label <name>]` is the delivery probe for real-mail tests: a count and allowed labels for one Message-ID, never a subject, sender, snippet or body; it skips the screen on purpose. The scheduled digest has its own implementation in the private deployment and is **not** covered by this code. Tests: `scripts/gmail-cli/lib/private-addresses.test.ts`, `scripts/private-addresses.test.ts`, `scripts/private-threads.test.ts` (every path against one fake Gmail) and `scripts/private-entry-points.test.ts` (the real programs; removing the check from one fails it). The headers, matching rules and per-path behaviour: [`skills/gmail-access/SKILL.md`](./skills/gmail-access/SKILL.md) § "Private addresses". Never commit a real address: tests and docs use example.com.

**Cut-off times and the reply line (2026-12-27).**

- **Cut-off times:** an address line may end with `before <ISO-8601 UTC time>`. The address is then private only for mail Gmail received before that time (`internalDate`, which the ThreadSource adapters carry as the pseudo header `X-Gmail-Internal-Date`). A missing date counts as earlier. The snippet and text checks ignore cut-off addresses, and no text is fetched for a list that holds only such addresses.
- **The reply line:** in a thread that involves a `no-ai-domain` address, a message whose text parts quote one of `REPLY_LINES` is private. The parts come from `ThreadSource.payloads()` (`format=full`), read in memory after every metadata check passed, and fetched once when the address check needs them too. A failed fetch leaves the thread unchecked.
- **Visible addresses (2026-12-28):** a line `visible-address owner@example.com` closes a conversation wherever the address can be read, but on google-mcp it does not leave one with hidden headers unchecked. Named gap: mail that came only through a hidden delivery header or Bcc, with a file, is shown there. Mail with a file from somebody who also stands in a closed conversation stays closed (`#bySender` in `google-mcp.ts`, one search a run); that needs `own_addresses` in the routes file, and without it the run says that the check was not done. Tests: `scripts/file-sender.test.ts`. Versions up to 36.7.0 refuse the line (exit 6). Tests: `scripts/visible-address.test.ts`; details: [`docs/google-mcp-route.md`](./docs/google-mcp-route.md).
- **HTML names:** the search for addresses decodes every name of the HTML standard, from the generated `scripts/gmail-cli/lib/html-entities.ts` (source and generator are named in it). Never add single names by hand.
- **Old versions refuse both:** versions before 36.3.0 refuse a cut-off line (exit 6), so update the plugin before adding one.
- **Checking a candidate:** `gmail check-list <file>` (`checkCandidate`) judges a file by the same `readLine` as the programs, before the standard list, the routes or a sign-in are looked at. Keep it that way, and keep addresses out of its words. Tests: `scripts/check-list.test.ts`.
- **Required lines:** a file with the list's full name plus `.required` beside it names lines the list must hold. While it exists, a list that is missing, empty or lacks one refuses every read (exit 6). It is checked in `loadPrivateAddresses`, so every tool has it; without the file nothing changes, and older versions ignore it.
- **External digests:** a digest that uses `privateThreads(restThreadSource(get), …)` gets both rules without a code change, but only from its next deploy.

**One decision, one retry rule (2026-12-28).** `threadVerdict` in `private-addresses.ts` is the only place that decides about a thread, and it has three answers: `clear`, `private`, `unchecked`. The last two name the kind of rule that decided, never an address, subject or text. Only `clear` is shown. A new content rule belongs there and nowhere else: a path must never scan a message on its own.

- **Unchecked** means that a request failed, so nobody knows whether the thread is private. A direct read or reply is refused with **exit 7** and says so; `list`, `search`, `export` and `drafts` leave the thread out, count it on its own stderr line and end with exit 8; the lingering check stops with exit 4 and `gmail-drafts-audit.ts` with exit 2. Never report it as private.
- **The retry rule** covers every path: at most 8 screening requests at a time, at most 4 attempts, no retry later than 10 seconds after the run's first failure (`screeningRun()`, one per program run, handed to every check), and never earlier than `Retry-After` asks. It covers 408, 429, 5xx, a 403 that names a rate limit, and a broken connection. The Google client's own retries are off for these requests.
- **An empty answer:** Gmail answers a reply-link lookup with **204 and no body** when the mailbox does not hold that message. This means "no such message", so it hides nothing. Only a real 204 or a complete empty list counts; a blank 200 does not. Lookups read up to 5 pages, one with more is not finished, and only a page that failed is asked for again.
- **The same messages at every step:** each answer about a thread is keyed by message id and must name exactly the messages of the first one, the message asked for included. A draft is shown only in the version that was checked.
- **No text may be missing:** a text part that Gmail sends by id is fetched (up to 10 MB). Content that is shorter than the size Gmail gives, or that is not base64url, and a payload without a type leave the thread unchecked.
- **Errors carry a status and fixed words**, never the request's address or Gmail's answer: both can repeat a Message-ID, an address or mail.
- **Why:** the Google client accepted the 204 and the REST scripts failed on it, and a failed lookup counted as private. So `gmail-draft.ts --reply-to` refused ordinary threads that `gmail read` showed. The REST scripts also had no retries. A REST caller must use `gmailHttpError(…)` and `gmailJson(…)`, and a test uses `scripts/testing/fake-gmail.ts`, which answers 204 where Gmail does.
- **`privateThreads`** keeps its old two answers for callers outside this plugin: a failed link or text lookup and an incomplete answer count as private, and any other failure throws.

## Two routes to Gmail: direct, or Google's MCP server (2026-12-28)

From 2027-02-01 Google's terms require agents on personal accounts to use Google's Gmail MCP server. `~/.claude/tools/gmail-routes.json` says per account (`GMAIL_OP_UUID` or `--account`) which route it takes, `direct` or `google-mcp`; an account it does not name stays direct, and a file that cannot be understood stops every program. An account on `google-mcp` can carry its project's daily limit (`requests_a_day`). Each such mailbox needs a Google Cloud project of its own. Never infer a route. How it works, what it cannot do, what was measured, and what to delete once the accounts are switched: [`docs/google-mcp-route.md`](./docs/google-mcp-route.md).

- **Closed labels:** an account can name labels that close every conversation they are in, on either route (`closed_labels`). Rules, cost and limits: [`docs/closed-labels.md`](./docs/closed-labels.md). A new request for something to show on the direct route needs `assertStillOpen` on its answer. Tests: `scripts/closed-labels.test.ts`.
- **The command line has one reader:** `readArguments` in `lib/arguments.ts`, for the CLI and every script here. A word that is not known ends the program before any request and stands in the sentence: an extra word, an unknown flag, a flag that the command does not use (`COMMANDS` in `cli.ts`), a flag without its value, and a second value for a flag that takes one. `--flag=value` is `--flag value`. Never look a flag up in `process.argv` by hand: what such code does not find, it ignores, and that lost recipients. Tests: `scripts/arguments.test.ts`.
- **Address headers have two readers, both in `lib/addresses.ts`:** `mailboxes` reads mail that arrived, groups included, for the drop rules and, in addition to its own search, for the private-address check. `entriesOf` reads the recipients that a person or agent gives. It knows only `address` and `Name <address>` with commas between them, and refuses everything else: a forgotten comma, a group or another colon outside of quotes, a line break that does not go on after white space, an empty place between two commas or at the end. Never add a case to it to let more through; `addresses.test.ts` builds over a thousand lists, and each must hold exactly its addresses or be refused before any request. `addressesAsked` also refuses an empty list, an address with letters outside ASCII, and a list that the written header would change, on both routes. Both take an address exactly as it stands (RFC 5322). Never write a third pattern for addresses. The search for private addresses in texts (`addressesIn`) is another thing: it may find too much, never too little. Tests: `scripts/addresses.test.ts`.
- **Drop list:** an account can name senders and recipients whose single messages are left out (`drop`), and every list says how many. It is judged by `notShown` in the answer that would be shown, so a new request for something to show must ask for `DROP_HEADERS` and pass through `assertStillOpen` or `stillOpen`, on both routes. Rules and limits: [`docs/drop-list.md`](./docs/drop-list.md). Tests: `scripts/drop-rules.test.ts`.
- **Folder limit:** an account with `folders` works only for a program that is started inside one of them, by the real path; anywhere else exit 1, before the sign-in. The check stands in `settingFor` (`route.ts`), through which every program asks for its route. Tests: `scripts/folder-limit.test.ts`.
- **A reader** (`sign_in`, `reads_visible`, `folders`) is an entry that sees only the conversations with its own visible addresses, which are closed for the account. `forReader` makes its list and `threadChecks` decides, by the same search for both sides. Whatever a reader is told must be the same whether other mail exists or not: no counts, and one sentence for every refusal. A new line, count or command has to look at `source.reads` first. Rules and limits: [`docs/reader.md`](./docs/reader.md). Tests: `scripts/reader.test.ts`.
- **A sign-in from the vault** (`sign_in_from`, `address`): the account takes its sign-in from a scope of the owner's `vault` command in every run and never has a file. `vaultSignIn` (`lib/vault-sign-in.ts`) is the only way to it: the vault is asked once a run, the address is compared every time, and nothing falls back. A new program signs in through `createGmailClient()` or `connect()`. Never put a value into an argument, a variable of this process, a message or a file, never try a failed one again, and never call the real vault in a test. Only `authorizeVault` stores one, with a person at a terminal. Limit, setting and tiers: [`docs/vault-sign-in.md`](./docs/vault-sign-in.md). Tests: `scripts/vault-sign-in.test.ts`.
- **One function starts other programs:** `startProgram` (`lib/start-program.ts`), with a named list of variables, so that no program gets the sign-in and none can be made to print it. Never call `Bun.spawn` elsewhere; a test looks for it. A new way to a sign-in calls `assertSafeStart()` first: it stops a run in which Bun or Google's client would print the requests, or would not check Google's certificate. Tests: `scripts/vault-sign-in.test.ts`.
- **No variable switches a setting off:** the standard files in `~/.claude/tools` always count, and `GMAIL_ROUTES_FILE` and `GMAIL_PRIVATE_ADDRESSES_FILE` only add a file (`settingFor`, `loadPrivateAddresses`). A new setting that closes something must be merged there too. A test that calls the library in its own process calls `withoutStandardSettings()` first, so that it never reads the owner's files. Tests: `scripts/settings-files.test.ts`.
- **Partial results:** a list that may not be complete ends with exit 8 and `"complete": false` in `--json`: on both routes when anything in the run could not be checked (`noteGaps` in `gmail.ts`), and on google-mcp also when Google left something out, and always for an account that does not say `"mailbox": "personal"`. Mail that a rule leaves out is no reason. A refused call (`ApprovalNeededError`) is exit 7, never an empty result. A new command that lists something must go through `printList` in `cli.ts`. The bot takes exit 8 as a failure, on purpose. Tests: `scripts/google-mcp-partial.test.ts`.
- **Approval:** `gmail approve` (`lib/approval.ts`) is the only code that gives `McpClient` an `ask`, and so the only run that can show or answer Google's approval question: at a terminal, from the keyboard, never in an agent's shell. Never pass `ask` anywhere else, never add a flag, variable or file that answers, and never run it for the owner. `lists_complete_until` is written by a person, after a live test. Tests: `scripts/approve.test.ts`.
- **One set of rules:** `McpMailbox` in `scripts/gmail-cli/lib/google-mcp.ts` is a `ThreadSource` for `threadVerdict`. Change a private-address rule in `private-addresses.ts` only.
- **New Gmail calls:** in the CLI library go through the client that `createGmailClient()` returns, in the scripts through `connect()` in `gmail-draft.ts`, and check with `threadSourceOf(client)` or its `source`. A call the MCP server cannot serve must end in a `RouteCannotError` with its own words, and its line in the CLI help and in the skill.
- **Messages with attachments** (owner, 2026-12-28: "New ones after every possible check; older ones stay hidden"): Google hides most of their headers and no search finds them, so a thread with one is shown only when every listed address has a cut-off and everything in the thread came after the latest one (`#unseen`). Never clear one by a search.
- **A clear thread is complete and unchanged:** ids and `messageCount` are compared before and after (`heldBy`, `#unchanged`), and a missing older message is judged by the answers of that very thread.
- **Only what was judged is shown:** `#content` reads a message or draft once, from one answer, and `#shown` gives a command nothing but the content of a cleared thread. Never add a request for content after a verdict, and never combine the content of one answer with an id of another.
- **Requests are dear** (5,000 a day by default, a search counts 10): the drafts are listed only when `messageCount` says that there can be one, the reply links of a run go into one search (`#searchTogether`), and `verdict-store.ts` keeps verdicts. A stored `clear` stands only for hidden headers and links; what is shown is always judged again from the same answer (`#recall`). `scripts/google-mcp-saving.test.ts` holds upper limits for the cost.
- **A change in a rule file needs a new `RULES_VERSION`** (`rules-version.ts`; the test prints it), so that no stored verdict outlives its rule.
- **Drafts are only ever made.** Never add a way to change one here: Google offers no conditional update.
- **Tests:** `scripts/google-mcp.test.ts`, `scripts/google-mcp-review.test.ts` and `scripts/google-mcp-third-review.test.ts` (a test per finding of the reviews), `scripts/google-mcp-saving.test.ts` (cost, stored verdicts, joint search) and `scripts/google-mcp-programs.test.ts` (the real programs), all on the fake in `scripts/testing/`.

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
