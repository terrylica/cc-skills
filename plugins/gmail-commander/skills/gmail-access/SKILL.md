---
name: gmail-access
description: "Access Gmail via CLI with 1Password OAuth: read, search and export email, and create drafts. Replies quote the sender verbatim as styled blockquotes and can carry file attachments, built and verified in one command. TRIGGERS - gmail, read email, search inbox, export emails, create draft, compose email, reply to email, draft a reply, quote their words, quoted reply, attach a file to a draft."
allowed-tools: Read, Bash, Grep, Glob, Write, AskUserQuestion
---

# Gmail Access

Read and search Gmail programmatically via Claude Code.

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

## MANDATORY PREFLIGHT (Execute Before Any Gmail Operation)

**CRITICAL**: You MUST complete this preflight checklist before running any Gmail commands. Do NOT skip steps.

### Step 1: Resolve the CLI entry point

```bash
GMAIL_CLI="$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail"
[ -x "$GMAIL_CLI" ] || echo "LAUNCHER_NOT_FOUND"
```

`scripts/gmail-cli/gmail` is a tracked launcher, so it exists in every install, including a fresh one after a plugin update. It runs the compiled `gmail-bin` when that is built and newer than the sources, and `bun cli.ts` otherwise; the output and exit codes are the same. No build is needed. Building (`cd "$(dirname "$GMAIL_CLI")" && bun run build`) only trims about 4 MB of memory per run. **If LAUNCHER_NOT_FOUND**, the install is incomplete: reinstall the plugin rather than building by hand.

### Step 2: Check GMAIL_OP_UUID Environment Variable

```bash
echo "GMAIL_OP_UUID: ${GMAIL_OP_UUID:-NOT_SET}"
```

**If NOT_SET**: You MUST run the Setup Flow below. Do NOT proceed to Gmail commands.

### Step 2.5: Verify Account Context (CRITICAL)

**ALWAYS verify you're accessing the correct email account for the current project.**

```bash
# Show current project context
echo "=== Gmail Account Context ==="
echo "Working directory: $(pwd)"
echo "GMAIL_OP_UUID: ${GMAIL_OP_UUID}"

# Check where GMAIL_OP_UUID is defined (plain env: shell startup files, this shell, or inline)
echo ""
echo "=== GMAIL_OP_UUID Source ==="
grep -l "GMAIL_OP_UUID" ~/.zshenv ~/.zshrc 2>/dev/null || echo "Not in shell startup files (set in this shell or passed inline)"

# Quick connectivity test — shows the account email from a real email
echo ""
echo "=== Account Verification ==="
$GMAIL_CLI list -n 1 2>&1 | head -5
```

**STOP and confirm with user** before proceeding:

- The `list -n 1` output shows the account's inbox — verify this matches the project's intended email
- If the wrong account is shown, re-run with the right UUID passed inline (`GMAIL_OP_UUID=<uuid> $GMAIL_CLI ...`); nothing selects the account from the working directory
- If mismatch, inform user and do NOT proceed

**Multi-account disambiguation (when `GMAIL_OP_UUID` is NOT_SET but tokens exist).** There is no `whoami` subcommand; map each cached token UUID to its mailbox by probing, then pick the one that fits the project:

🔴 **Do NOT identify a mailbox from `list -n 1 --json | jq '.[0].to'`.** That reads the **recipient of the newest message**, not the mailbox owner. When the newest item is an outgoing draft or a sent message, it reports the person you wrote TO. Measured 2026-08-18: the `<token-uuid-prefix>` token probed as an external correspondent's address while the mailbox is in fact `you@example.com` — a confident wrong answer in the one step whose entire job is to stop you acting on the wrong account.

Ask Gmail who it is instead. `users/me/profile` is authoritative:

```bash
# Which accounts are cached, which mailbox does each ACTUALLY own, and which alias is its DEFAULT?
bun "$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-accounts.ts"
# one account, machine-readable:
bun "$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-accounts.ts" --account <uuid> --json
```

It asks `users/me/profile` and `settings/sendAs` with each cached token and never prints a token. Do not read the token files yourself (`jq .access_token`, `cat`, `python3`): `gmail-send-guard` denies it, because they are bearer credentials for whole mailboxes. You need the send-as list before any `--from`: `verificationStatus` must be `accepted`, and if the alias marked `DEFAULT` is not the one you want, `--from` is mandatory, not optional. A message that reaches Gmail with no From line goes out under the DEFAULT alias.

A probe that returns `invalid_grant` means that account's refresh token is dead (see "Diagnosing `invalid_grant`"). Pick the working UUID whose mailbox matches the project and pass it inline as `GMAIL_OP_UUID=<uuid>` on each command. A child project often needs a DIFFERENT account than its parent — verify, never assume the parent's UUID.

### Step 3: Verify Token Health

```bash
# Check cached token exists and is not expired
TOKEN_FILE="$HOME/.claude/tools/gmail-tokens/${GMAIL_OP_UUID}.json"
APP_CREDS="$HOME/.claude/tools/gmail-tokens/${GMAIL_OP_UUID}.app-credentials.json"
echo "Token file: $([ -f "$TOKEN_FILE" ] && echo "EXISTS" || echo "MISSING")"
echo "App credentials: $([ -f "$APP_CREDS" ] && echo "CACHED" || echo "MISSING — will need 1Password on first run")"
```

**If token file is MISSING**: the account needs browser consent once. The CLI gives it only to an interactive terminal: from an agent's own shell it exits 1 without opening anything and prints the command to run instead, `gmail auth` in Orca's floating terminal (see [Auth Flow](#auth-flow-1password-is-one-time-only)). **If app credentials are MISSING**: 1Password will be called once to cache `client_id`/`client_secret`, then never again.

---

## Setup Flow (When GMAIL_OP_UUID is NOT_SET)

Follow these steps IN ORDER. Use AskUserQuestion at decision points.

### Setup Step 1: Check 1Password CLI

```bash
command -v op && echo "OP_CLI_INSTALLED" || echo "OP_CLI_MISSING"
```

**If OP_CLI_MISSING**: Stop and inform user:

> 1Password CLI is required for this setup flow. Install with `brew install 1password-cli` on macOS, or from 1Password's package repository on Linux (where `op` needs `OP_SERVICE_ACCOUNT_TOKEN`, because there is no desktop app to sign it in). Without 1Password, supply the OAuth client through `GMAIL_OAUTH_CLIENT_ID` + `GMAIL_OAUTH_CLIENT_SECRET` or `GMAIL_OAUTH_CLIENT_FILE` instead: [env-setup.md § Without 1Password](./references/env-setup.md#without-1password-for-example-on-linux).

### Setup Step 2: Discover Gmail OAuth Items in 1Password

```bash
# Try common vaults — "Claude Automation" for service accounts, "Employee" for interactive
for VAULT in "Claude Automation" "Employee" "Personal"; do
  ITEMS=$(op item list --vault "$VAULT" --format json 2>/dev/null | jq -r '.[] | select(.title | test("gmail|oauth|google"; "i")) | "\(.id)\t\(.title)"')
  [ -n "$ITEMS" ] && echo "=== Vault: $VAULT ===" && echo "$ITEMS"
done
```

**Parse the output** and proceed based on results:

### Setup Step 3: User Selects OAuth Credentials

**If items found**, use AskUserQuestion with discovered items:

```
AskUserQuestion({
  questions: [{
    question: "Which 1Password item contains your Gmail OAuth credentials?",
    header: "Gmail OAuth",
    options: [
      // POPULATE FROM op item list RESULTS - example:
      { label: "Gmail API - project-f (56peh...)", description: "OAuth client in Employee vault" },
      { label: "Gmail API - personal (abc12...)", description: "Personal OAuth client" },
    ],
    multiSelect: false
  }]
})
```

**If NO items found**, use AskUserQuestion to guide setup:

```
AskUserQuestion({
  questions: [{
    question: "No Gmail OAuth credentials found in 1Password. How would you like to proceed?",
    header: "Setup",
    options: [
      { label: "Create new OAuth credentials (Recommended)", description: "I'll guide you through Google Cloud Console setup" },
      { label: "I have credentials elsewhere", description: "Help me add them to 1Password" },
      { label: "Skip for now", description: "I'll set this up later" }
    ],
    multiSelect: false
  }]
})
```

- If "Create new OAuth credentials": Read and present [references/gmail-api-setup.md](./references/gmail-api-setup.md)
- If "I have credentials elsewhere": Guide user to add to 1Password with required fields
- If "Skip for now": Inform user the skill won't work until configured

### Setup Step 4: Confirm Where the UUID Goes

After user selects an item (with UUID), use AskUserQuestion:

```
AskUserQuestion({
  questions: [{
    question: "Where should GMAIL_OP_UUID be set?",
    header: "Configure",
    options: [
      { label: "This session only (Recommended)", description: "export GMAIL_OP_UUID in the current shell; nothing written to disk" },
      { label: "Per command", description: "Pass GMAIL_OP_UUID=<uuid> inline on every gmail call; safest when projects use different mailboxes" }
    ],
    multiSelect: false
  }]
})
```

**If "This session only"**: run `export GMAIL_OP_UUID=<selected-uuid>`.

**If "Per command"**: prefix each call, e.g. `GMAIL_OP_UUID=<selected-uuid> $GMAIL_CLI list -n 1`.

Never write it into an env file for a background bot or digest on this machine: those run in a private deployment with its own secret store, and the laptop launchd jobs they replaced were retired on 2026-09-24.

### Setup Step 5: Verify

```bash
echo "GMAIL_OP_UUID: ${GMAIL_OP_UUID:-NOT_SET}"
```

### Setup Step 6: Test Connection

```bash
GMAIL_OP_UUID="${GMAIL_OP_UUID}" "$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail" list -n 1
```

**If the CLI says the account needs browser consent**: run the `gmail auth` command it prints in Orca's floating terminal; an agent's own shell is not interactive, so the CLI never opens a consent page from it.

---

## Gmail Commands (Only After Preflight Passes)

```bash
GMAIL_CLI="$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail"

# List recent emails
$GMAIL_CLI list -n 10

# Search emails
$GMAIL_CLI search "from:someone@example.com" -n 20

# Search with date range
$GMAIL_CLI search "from:alice after:2026/01/27" -n 10

# Read specific email with full body
$GMAIL_CLI read <message_id>

# Read and download inline images (copy-pasted screenshots in compose)
$GMAIL_CLI read <message_id> --save-images

# Download inline images to a specific directory
$GMAIL_CLI read <message_id> --save-images --image-dir ./attachments/my-folder/

# Shorthand: --image-dir implies --save-images
$GMAIL_CLI read <message_id> --image-dir ./attachments/my-folder/

# JSON output with image metadata and saved paths
$GMAIL_CLI read <message_id> --save-images --json

# Download REAL file attachments (PDF, docx, csv, …) — distinct from inline images
$GMAIL_CLI read <message_id> --save-attachments

# Download attachments to a specific directory (implies --save-attachments)
$GMAIL_CLI read <message_id> --attachment-dir ./files/case-17402939/

# Export search results to JSON (full body + inlineImages + attachments metadata per message)
$GMAIL_CLI export -q "label:inbox" -o emails.json -n 100

# JSON output (for parsing)
$GMAIL_CLI list -n 10 --json

# Create a draft email
$GMAIL_CLI draft --to "user@example.com" --subject "Hello" --body "Message body"

# Create a draft reply (threads into existing conversation)
$GMAIL_CLI draft --to "user@example.com" --subject "Re: Hello" --body "Reply text" --reply-to <message_id>

# Draft with body loaded from a file (multi-paragraph bodies are awkward via --body)
$GMAIL_CLI draft --to "user@example.com" --subject "Report" --body-file ./email-body.txt

# Draft with file attachments (--attach is repeatable; MIME type guessed from extension)
$GMAIL_CLI draft --to "user@example.com" --subject "Q1 Report" \
  --body-file ./email-body.txt \
  --attach ./report.pdf \
  --attach ./screenshot.png

# Draft reply with both body-file and multiple attachments
$GMAIL_CLI draft --to "user@example.com" --subject "Re: Project" \
  --reply-to <message_id> \
  --body-file ./reply.txt \
  --attach ./diagram.pdf

# List drafts with their draft IDs
$GMAIL_CLI drafts -n 10

# Replace a draft in place (new draft first, then the old one is deleted — the draft ID CHANGES)
$GMAIL_CLI draft-update <draft_id> --to "user@example.com" --from "me@example.com" \
  --subject "Same subject" --body-file ./revised-body.txt
```

### Recipients of a draft

Write each recipient as `name@example.com` or `Name <name@example.com>`, with commas between them. An address goes out exactly as it is written, signs such as an apostrophe at its start included. When one cannot be read with certainty, both draft commands refuse with "cannot be read with certainty" and make nothing: ask for the right address, never guess it. They also refuse a group (`Team: ann@example.com, bob@example.com;`: list the addresses one by one), a `--to` or `--cc` that names nobody, a line break inside a list unless the next line begins with a space or tab, an empty place in a list, a comma at its end included, and an address with letters outside ASCII, which Google documents no way to pass on; a domain can be written in its ASCII form (`xn--...`).

## Drop list

An account can name senders and recipients whose single messages are left out, not their conversation: `"drop": { "from": ["news@example.com"], "to": ["team@example.org"] }` in `~/.claude/tools/gmail-routes.json`. A list then says how many it left out, and with `--json` it is `{"left_out": {"dropped": N, "unchecked": N, "why": "..."}, "results": [...]}` instead of a plain array. **Never report such a list as "nothing new"**: say that N messages were left out. A read of such a message ends with exit 5. Details and limits: [drop-list.md](../../docs/drop-list.md).

## Folder limit

An account can be limited to folders in `~/.claude/tools/gmail-routes.json`: `{ "my-work-account": { "route": "direct", "folders": ["~/projects/office"] } }`. Every program then works for it only when it is started inside one of them, links followed on both sides. Anywhere else it exits 1, says so without naming a folder, and asks Gmail nothing. Do not change the folder to get around it: tell the person that the account is not meant for this place. Folders are written in full or with `~/`, without `..`, and each has to exist: while one is missing, the account is not used at all. It is a rule about where a program is started, not a lock.

An entry with `sign_in`, `reads_visible` and `folders` is a reader: a program that reads only the conversations with these addresses, which are closed for everybody else. It is told nothing about other mail, so a list that shows less than expected is no fault; say that it covers only the reader's own mail. Setting and limits: [`docs/reader.md`](../../docs/reader.md).

An entry with `sign_in_from` and `address` takes the sign-in from the owner's `vault` command and has no sign-in file. When a run says "Not signed in", pass the sentence on to the owner and stop: do not repeat the command, do not look for another sign-in, and never run `gmail auth` for the owner. Exit 75 means that the vault was asked too often; every further try makes it worse. Do not loop over single commands for such an account, because each one asks the vault. Setting and limits: [`docs/vault-sign-in.md`](../../docs/vault-sign-in.md).

## Private addresses: mail only the owner reads

The owner can list addresses whose mail an agent must never see. A conversation that involves a listed address is skipped by every read path in this plugin: the `gmail` CLI (`list`, `search`, `read`, `export`, `drafts`, `--save-images`, `--save-attachments`, `draft --reply-to`), `gmail-draft.ts --reply-to`, the lingering-drafts check in `gmail-draft.ts`, `gmail-drafts-audit.ts`, `attribution-parse.ts --id`, and the Telegram bot (which reads through the CLI).

`$GMAIL_CLI check-list <file>` checks a file that is to become this list, before it is put in place: its form, and the lines that the `.required` file beside the standard list names. It needs no account and asks nothing, works when the list in place is missing or broken, and names lines by their number, never an address. Exit 0 means good.

**This is a rule in the tool, not a lock.** The OAuth token can still read every message. Only this plugin's own tools refuse, so never reach the mail another way (a raw API call, another client, the web UI through a browser) to get round it. When a tool refuses or leaves something out, tell the operator the count and stop; do not try to learn what it was.

**The file**: `~/.claude/tools/gmail-private-addresses.txt`, kept private on the machine and never committed anywhere. Each line holds one bare address (`owner@example.com`, not `Name <owner@example.com>`). Blank lines and lines starting with `#` are ignored, and case does not matter. `GMAIL_PRIVATE_ADDRESSES_FILE` names a second list that counts beside this one; no variable switches this one off.

```text
# Conversations that involve these addresses are for the owner only.
owner@example.com
```

| State of the file                                                                                  | What every tool does                                                           |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Does not exist                                                                                     | Behaves as before: no screening, no extra API calls                            |
| Exists and parses (even with no addresses)                                                         | Screens as below                                                               |
| Exists but cannot be read, or a line is not an address                                             | Refuses with **exit 6**, before any token is used, naming only the line number |
| A required-lines file stands beside it, and the list is missing, empty or lacks one of those lines | Refuses with **exit 6**, before any token is used, naming only the line number |

**The required lines.** Without a list there is no screening, so a list that gets lost or emptied would turn the rule off without anyone noticing. On a machine that must have a list, put a second file beside it with the list's full name plus `.required`: `~/.claude/tools/gmail-private-addresses.txt.required`. It names the lines the list has to hold, one per line; blank lines and `#` comments are ignored. While that file exists, every read is refused with **exit 6** when the list is missing, empty or lacks one of those lines. Lines are compared whole, so an address without its cut-off time does not stand in for the same address with one; only case and the amount of white space do not matter. A required-lines file that cannot be read or names no line refuses too. Machines without the file behave as before. To change a required line, add the new line to the list first, then change the required-lines file, then remove the old line from the list. The file guards only the list it stands beside: a second list named by `GMAIL_PRIVATE_ADDRESSES_FILE` needs its own. It cannot help when both files disappear together, and versions before this rule ignore it, so update the plugin on a machine first.

```text
# The list beside this file must hold these lines.
no-ai-domain example.com
owner@example.com before 2026-12-28T00:00:00Z
```

**The NO AI rule.** A line `no-ai-domain example.com` (case-insensitive, one domain per line) names a company domain. A message is then also private when an address at that domain, or a subdomain of it, appears in any screened address header (all of the headers below except `Subject`) **and** its subject says NO AI. The subject is decoded (RFC 2047), NFKC-normalised and stripped of zero-width characters. `NO` and `AI` may be joined by nothing, spaces (no-break and ideographic ones included), any dash, a minus sign or an underscore; full-width letters and Greek or Cyrillic look-alikes count; Chinese text, digits or punctuation may touch it, but a Latin, Greek or Cyrillic letter may not, so `noair`, `piano aid` and `Casino AI` stay ordinary. A subject that cannot be read counts as NO AI. A domain line alone turns screening on. **Versions before this rule reject the line and refuse every read with exit 6**, so update the plugin on a machine before adding the line there.

```text
# Mail with NO AI in the subject that involves this domain is for the owner only.
no-ai-domain example.com
```

**Cut-off times.** An address line may end with `before <ISO-8601 UTC time>`:

```text
# Mail to this address is for the owner only when Gmail received it before this moment.
owner@example.com before 2026-12-28T00:00:00Z
```

Use it when an address stops being owner-only from a known moment, but what arrived before must stay private. A message then counts as private for that address only when Gmail received it (its `internalDate`) before the time. A message whose `internalDate` cannot be read counts as earlier (fail closed). A cut-off address is judged by headers only, so the snippet and text checks ignore it, and a list with only cut-off addresses causes no text to be fetched. A bad time refuses every read with **exit 6**. Older versions of this plugin refuse the line form with exit 6 too, so update the plugin on a machine before adding such a line there.

**Visible addresses.** A line `visible-address owner@example.com` closes a conversation, whole and without a cut-off, wherever the address can be read: in the headers below, the subject, the snippet or the text. It matches plus-addressed and dotted forms like the other lines. On Google's connection, mail with a file from somebody who also stands in such a conversation stays closed as well. A line that begins with `NOT CHECKED:` says that the owner has not named the account's own addresses for this: pass it on.

```text
# Closed wherever the address can be seen.
visible-address owner@example.com
```

On the direct route it works like an ordinary line without a cut-off. On Google's MCP connection, which hides most headers of a message with a file, an ordinary line leaves every such conversation out, and this one does not. **The gap:** mail that reached the mailbox only through a hidden delivery header or Bcc, with a file, is shown there. Versions up to 36.7.0 refuse the line with exit 6, so update the plugin on a machine before adding it.

**The reply line.** In a thread that involves a `no-ai-domain` address, a message is also private when any of its text parts quotes one of `REPLY_LINES`. These are the lines the owner puts at the top of a reply in a NO AI conversation:

- `Please keep NO AI in the subject line`
- the Simplified Chinese form, `请保留邮件主题中的 NO AI`
- the Traditional Chinese form, `請保留郵件主旨中的 NO AI`

So an answer that quotes the owner's reply stays with the owner even under a new subject.

- **How it matches:** the match ignores all whitespace, quote markers at line starts, HTML tags and entities, and case. A mail client that breaks the line or puts `>` in front cannot defeat it.
- **When bodies are read:** the parts are fetched (`format=full`) and decoded in this process only, after the header, reply-link and snippet checks passed, and are never printed. This rule asks for no text in a thread that does not involve a no-ai domain.
- **Fail closed:** a body fetch that fails leaves the thread unchecked, and an unchecked thread is not shown.

**Fail closed and reply links.** With screening on, a message whose headers come back empty or malformed is private. Gmail starts a new thread when a reply changes its subject, so a thread that passes is also checked through its `In-Reply-To` and `References` headers: each Message-ID named there is looked up (`rfc822msgid:`, ids only), and a linked thread that is private by its headers makes this one private. This goes one level deep (References normally carries the whole chain); more than 50 ids make the thread private, and a lookup that fails leaves it unchecked. A lookup that finds nothing hides nothing: the mailbox does not hold that message, which is common. The links are checked before any snippet is fetched.

**A thread that could not be checked** is never shown and never called private. Every path uses the same check with the same retries: at most 8 requests at a time, and a short retry when Gmail is busy (it honours `Retry-After`). When a request still fails, Gmail leaves something out, or the thread changes during the check, a direct read or reply is refused with **exit 7** and the text `Not shown: message … could not be checked for private addresses`; lists leave the thread out and print a separate count for each cause. Try again only when the sentence says "Try again in a minute"; for the other causes (Google hides headers of mail with files, a missing approval, a mail it answers that was not found) it says that this does not help. If it keeps failing, tell the operator; do not read the message another way.

**Closed labels.** An account can also name Gmail labels that close mail (`closed_labels` in `~/.claude/tools/gmail-routes.json`; never change it without the owner). A conversation in which any message carries one is refused with **exit 5** or left out and counted: `2 conversations left out: only the owner reads them.` **Exit 7** with `Nothing of this account is shown: its closed labels could not be checked` means that a label was renamed or deleted, or cannot be read. Tell the owner; do not read the mail another way. Details: [closed-labels.md](../../docs/closed-labels.md).

**Delivery probe for tests.** `gmail exists --message-id <id> [--label <name>]...` prints `{"messageId", "found", "labels"}` for one RFC 822 Message-ID: how many messages carry it, and which of `INBOX`, `SPAM`, `TRASH`, `SENT` and the named user labels they have. It reads only ids and label ids, never a subject, sender, snippet or body, and it skips the screen on purpose, because the caller names one Message-ID and real ones are not guessable. A malformed id exits 2 before the token is used.

**What counts as private.** A message counts as private when a listed address appears in any of `From`, `To`, `Cc`, `Bcc`, `Reply-To`, `Sender`, `Return-Path`, `Delivered-To`, `X-Original-To`, `X-Gm-Original-To`, `X-Forwarded-To`, `X-Forwarded-For`, `X-Original-From`, `X-Original-Sender`, the `Resent-*` headers or `Subject`; for an address without a cut-off also in any other header that comes with the text, such as `List-Unsubscribe`. In `In-Reply-To`, `References` and other headers that hold message ids, an id in angle brackets does not count, whatever it looks like, and what stands beside it does. Display names count too, including RFC 2047-encoded ones, so `"owner@example.com via Team" <team@example.org>` matches. Matching ignores case. A listed address also matches its plus-addressed forms (`owner+news@example.com`), and at gmail.com dots in the local part are ignored. A listed address in a snippet or in the text counts as well (next paragraph). **A thread that holds one private message is skipped whole.**

**Order of the checks.** The decision is always about the whole thread and is the same on every path:

1. the headers of every message, fetched without text or snippets
2. the reply links
3. the snippets
4. the text of every message, plain or HTML

The first private result ends the check, so the text of a thread that its headers already hide is never fetched. In steps 3 and 4 a listed address counts wherever it stands: in a sentence, a quoted line, a forwarded copy or a signature. **One mention in one message hides the whole conversation.** The text is fetched only when the list holds an address without a cut-off time, or when the reply-line rule needs it, and then once for both. It is read in memory and never printed.

**Spellings.** An address is also found with marks around it (`*owner@example.com*`, `'owner@example.com'`), in a link parameter, written with `%40`, `&#64;` or any name of the HTML standard such as `&commat;`, with an HTML tag such as `<b>` inside it, split over two encoded words of a header, and with any character in it that Unicode says is to be ignored, such as a soft hyphen or a zero-width space. A paragraph, a line break or a table cell ends it. A letter, a digit or `_` directly before it makes it another address, so `coowner@example.com` does not match. Text files that Gmail sends separately, such as a calendar invitation or a CSV, are fetched and checked too, up to 10 MB each.

**What the text check does not find:** an address inside a PDF, an image or another attachment that is not text, and an address written in words (`owner at example dot com`).

| Path (an unchecked thread: exit 7, or a separate count)   | Private mail                                                                                                                                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`, `read --save-images/--save-attachments`           | Refused with **exit 5**; nothing is printed or downloaded, and the message is never fetched for display                                              |
| `draft --reply-to`, `gmail-draft.ts --reply-to`           | Refused with **exit 5** before the parent's headers are read; no draft is made                                                                                                      |
| `attribution-parse.ts --id`                               | Refused with **exit 5** before the message is fetched for display                                                                                                                                  |
| `list`, `search`, `drafts`                                | Left out; one stderr line gives the count (`2 messages left out: …`), never a subject or sender. `--json` stays a plain array                                                       |
| `export`                                                  | Left out of the file; the count goes to stderr                                                                                                                                      |
| `gmail-draft.ts` lingering check, `gmail-drafts-audit.ts` | Never compared with, listed, flagged or pruned; the count goes to stderr (the audit's JSON also has `withheld`). An unchecked thread stops the check (exit 4) or the audit (exit 2) |
| Bot `/inbox`, `/search`, `/digest`, `/drafts`             | Left out by the CLI                                                                                                                                                                 |
| Bot `/read`, read button, free-text `read_email`          | Answered with "This message is private: only the owner reads it.", or that it could not be checked                                                                                  |

The bot runs on its own host, so the list protects it only when the same file is on that host. The scheduled digest has its own implementation in the private deployment and does not use this code, so neither rule reaches it from here.

### `drafts --json` field names

The identifier field is **`draftId`**, not `id`. A `.id` selector silently yields `null` for every row rather than erroring, so a jq pipeline built on it looks like it worked and hands you nothing:

```bash
# WRONG — .id does not exist; prints "null" per draft and fails silently
$GMAIL_CLI drafts -n 10 --json | jq -r '.[] | "\(.id)\t\(.subject)"'

# RIGHT
$GMAIL_CLI drafts -n 10 --json | jq -r '.[] | "\(.draftId)\t\(.subject)"'
```

Full row shape: `date`, `draftId`, `from`, `messageId`, `snippet`, `subject`, `threadId`, `to`. Note the two distinct identifiers — **`draftId`** is what `draft-update` and `draft-delete` take; **`messageId`** is what `read` takes. Passing one where the other belongs fails or returns the wrong record.

**`draft-update` returns a NEW `draftId`** (it makes the new draft, then deletes the old one). Any ID you noted earlier is dead the moment you update — re-list before a second update, and never cache a draft ID across edits.

## Accounts on Google's MCP connection

Some accounts reach Gmail through Google's own MCP server, because Google's terms require that of AI agents from 2027-02-01, on personal and company accounts; the others move one after the other. `~/.claude/tools/gmail-routes.json` says which have moved; never change it without the owner. **The commands are the same**, but Google offers no way to do these, and the tools say so:

| Command | What to do instead |
| --- | --- |
| `gmail read --save-images`, `--save-attachments` (and their `-dir` forms) | ask the owner to open the file in Gmail |
| `gmail draft-delete`, `gmail-drafts-audit.ts --prune`, `gmail-draft.ts --prune-superseded` | ask the owner to delete the drafts that the output names |
| another sender (`--from`, or a reply to mail sent to an alias) | the draft is made from the mailbox's own address: **tell the owner to choose the sender in Gmail before sending**. Where drafts need a confirmation it is refused before a draft is made, and the account needs `drafts_from` in `gmail-routes.json` |
| `gmail exists`, `gmail list -l SPAM` | ask the owner to look in Gmail |

**Exit 8 means that a list may not be complete**, on either route: something could not be checked, or Google can have left something out. A line says why, and `--json` gives `{"complete": false, "why": "...", "results": [...]}` instead of an array. Never tell the operator "nothing found" or give a total then: say that it is not certain that this is all. When the line names the setting `"mailbox"`, the account does not say yet whether it is a personal one or one of a Workspace organisation: ask the owner, and never write it yourself. Exit 7 with "Google wants a person's approval" means that Google refused; trying again does not help. Tell the owner that they can answer Google's question with `gmail approve` in a terminal of their own. **Never run that command, answer it or type into its terminal yourself**, and never write `lists_complete_until` in the settings.

Pass on every `NOTE:` line and the `notes` of the JSON output: they say whether the reply link was confirmed and that attached files were not verified. A list line "an earlier check hid the conversation" means that it stays hidden; reading one of its messages checks again and says why. `draft-update` and `--replace` make a new draft and leave the old one: **tell the owner to delete the old draft in Gmail before sending** (`gmail-draft.ts` ends with exit 3 while it is there). **A conversation with an attachment, inline image or invitation is shown only when it is new**: every address on the owner's private-address list must have a cut-off or stand on a `visible-address` line, and every message in the conversation must have come after the latest one. A draft with a file is never shown, and it hides its conversation until it is sent or deleted. Otherwise it is left out as "could not be checked" (exit 7 on a direct read or reply); that does not say it is private, and trying again does not help: ask the owner to look in Gmail. Files are named, never opened. Google does not show what such a message answers, so it can be the answer to an older conversation that only the owner reads. An answer younger than an hour can be left out too; try that one later. "Stopped: this account has used ..." means the day's limit; do not retry before midnight Pacific time. For `attribution-parse.ts --id`, pass `--account <tokenbase>` instead of `--token-cmd`. Details: [google-mcp-route.md](../../docs/google-mcp-route.md).

## Replying to someone: the house style (verbatim quotes, styled, one command)

**Convention for every reply and every draft that quotes someone** (the person being answered, an earlier message, a document): quote their words **verbatim**, each passage in its own `>` block, and put your answer underneath, outside the block. Never paraphrase inside a quotation, never correct their spelling, and never merge two of their passages into one. When a reply answers several points, alternate: one quoted passage, then the answer to it.

```markdown
> the exact words being answered, copied as written

The answer to that passage.
```

The canonical builder (`scripts/gmail-draft.ts`) renders each `>` block as a `<blockquote>` in its own colour with a left bar (muted purple, italic; `QUOTE_BLOCK_STYLE`) in the HTML part, and keeps the `>` prefix in the plain-text part, so the reader sees at a glance whose words are whose. A block is a quotation only when **every** line in it starts with `>` (up to three spaces of indent); a stray `>` in prose stays prose. Do not hand-style quotes with HTML: the builder does it.

**Every verbatim quotation is italic, inline as well as in a block (since 2026-12-03).** A `>` block already is. When a sentence quotes someone's or a document's exact words, mark the quotation by wrapping it, quote marks included, in HTML's inline-quotation element `<q>…</q>`:

```markdown
The handbook says <q>"Every release needs two reviewers"</q>, so the merge waits for a second review.
```

The HTML part reads `The handbook says "<i>Every release needs two reviewers</i>", so …`: the words italic, the quote marks upright. The plain part reads `The handbook says "Every release needs two reviewers", so …`. The marker reaches neither part. Why an explicit marker rather than italicising every `"…"`: quote marks also mark scare quotes, named terms, string values, titles and inches, so a rule on quote marks alone would misfire, and a guess cannot be verified. `<q>` is HTML's own element for an inline quotation, ordinary prose never contains a literal `<q>…</q>` pair, and because the builder knows which spans were marked, the read-back can prove each one arrived in `<i>`. The rules, all refused before any network call with a message naming the spot:

- the quote marks go **inside** the marker and must match: `"…"`, `“…”`, `'…'`, `‘…’` or `«…»`; `<q>bare words</q>` is refused, so the plain part always shows it is a quotation;
- one quotation per pair, on one line of the body file, no nesting; a stray `<q>` or `</q>` is refused rather than shown to the reader;
- a `<q>` written inside a code span (`` `<q>` ``) is literal text, so writing about the element itself is safe;
- links, `**bold**` and `*italic*` inside a quotation still render, but emphasis or a named link must open and close on the same side of the marker: `*he said <q>"yes"</q> loudly*` shows its asterisks, because the text is split at the quotation; the GitHub and Google link steps leave a marked quotation verbatim, as they leave `>` lines;
- with `--html` the authored part is yours: the builder still strips the markers from the plain part and checks it, but does not check the authored html.

### Lists: what gets a bullet, and what never does (since 2026-12-25)

An ordinary paragraph is never a list, whatever word opens it: "Dr. Example,", "OK. We agree." and a lone "1. only one point" arrive as paragraphs, and so does a wrapped line that happens to begin that way. The builder asks for evidence:

| In the body file                                                                                                          | In the email                                                     |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| lines starting `-`, `*`, `+` or `•`, even one alone                                                                   | a bulleted list; "Q1" or "(a)" after the bullet stays as written |
| two or more numbers in sequence, `1. 2.` or `1) 2)`, starting at 1, opening the paragraph, or after a line ending in ":"  | a numbered list                                                  |
| numbers with gaps, `1. 3.`, or bracketed letters, `a) c)`, in one paragraph that they open, or after a line ending in ":" | a list that keeps the numbers or letters written                 |
| two or more letters or Roman numerals in sequence, `a. b.` or `i. ii.`, placed the same way                               | a list that shows the letters and no bullet                      |
| anything else                                                                                                             | a paragraph                                                      |

Three things to know when writing. A sentence wrapped so that one line begins "1." and a later one "2." cannot be told from a list, so write each paragraph as one line. Numbers with a blank line between them and a gap, `1.` then `3.`, stay paragraphs that show their numbers. A capital letter and a full stop can be an initial: a paragraph whose first line is "A. Example," is a salutation, "J. Example" above "K. Sample" is not a list, and an "A." "B." list after a lead-in line needs that line to end in ":". Two such lines whose initials happen to run A., B. do read as a lettered list, so write those names in full. For a list of one, write `-`; a `-` opening a line always makes a bullet, a dash before a signature included. Put a blank line between a list and the paragraph after it, or that paragraph joins the last item. Before upload the builder compares the finished HTML with the body and refuses (exit 1, nothing uploaded, the message says what to change) when the list items differ in number, words or order, or a paragraph opening with a greeting or title did not arrive as a paragraph. In an authored `--html` part only a greeting of the body shown as a list item is refused. The rule: `scripts/body-lists.ts`. The CLI's own `gmail draft` makes no lists at all; it keeps your line breaks.

### The command

```bash
bun "$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts" \
  --account <token-uuid> \
  --body ./reply.md \
  --from 'Jane Doe <alias@example.com>' \
  --reply-to <messageId> \
  --to 'Alex Roe <alex@example.com>' \
  --attach ./signed-agreement.pdf \
  --github-repo acme/handbook --github-reader jdoe \
  --google-authuser alex.roe@example.org \
  --replace <superseded draftId>
```

`--attach` is repeatable and optional; `--to` and `--cc` are repeatable (a `--to` or `--cc` that holds only white space is refused, and a draft with copies alone says that it has no recipient in To); `--to` and `--subject` are inherited from `--reply-to` when omitted (`--cc` is not: pass the copies yourself); `--replace` deletes the draft this one supersedes, only after the new one has passed verification. Every display name in From, To and Cc that holds an RFC 5322 special (a period, a comma) is written in quotes, `"Dr. Jane Doe Inc." <alias@example.com>`: sent through smtp.gmail.com without quotes, such a message left with no DKIM signature and gmail.com rejected it with `550 5.7.30` (measured 2026-11-28). Before it prints its one JSON line the builder proves, against what Gmail actually stored: the Subject round-trips, the HTML part exists (byte-identical when `--html` is used) with no forced mid-sentence line breaks, every `<blockquote>` is italic and every marked inline quotation sits in `<i>` (or `<em>`) with no `<q>` marker in either stored part, every attachment's SHA-256 equals the file sent, and the thread holds exactly one draft (exit 1 naming the others when it does not; delete the superseded ones before sending). The output lists each attachment with its byte count and SHA-256.

### GitHub issue links: numbered, linked, and only to people who can open them (since 2026-11-25)

Most issues we link to are in **private** repositories, and GitHub shows a plain 404 page, not "request access", to anyone without access. So, wherever rich text is allowed (every `gmail-draft.ts` draft without `--html`):

- **Write issue numbers, let the builder link them.** A bare `https://github.com/OWNER/REPO/issues/N` (or `/pull/N`) becomes a link reading `#N` when OWNER/REPO is `--github-repo`, else `OWNER/REPO#N`; `OWNER/REPO#N` in prose becomes a link; a bare `#N` becomes a link only with `--github-repo OWNER/REPO`. The plain part reads `#N (URL)`. Quotations, code spans, existing named links and tokens such as `abc#12`, `#12a` or `#fff` are left alone.
- **Always pass `--github-reader <login>` for each person who will open the links** (recipients and anyone they forward to). For every private repository linked, the builder checks each reader with `gh`, before any Gmail call: `can-comment` (read access or more, which is enough to comment and review), `invited-pending` (reported; they must accept first), `invitation-expired` (refused: GitHub invitations last 7 days, and the refusal prints the delete-and-re-invite commands), `no-access` or `unknown`.
- **Never send an issue link to someone who cannot open it.** A private link with no `--github-reader`, or a reader who has no access or cannot be verified, is refused (exit 1, the invite command printed). Invite them (`gh api -X PUT repos/OWNER/REPO/collaborators/LOGIN -f permission=pull`) and re-run; `--github-access-ok '<reason>'` proceeds knowingly. When `gh` is missing or signed out the result is `unknown` and the draft is made with a warning.
- **The email says the links need access.** Unless a paragraph already mentions access or an invitation together with GitHub, links or issues, a standard paragraph (`GITHUB_ACCESS_NOTE`) is added before the provenance footer and sign-off; `--no-github-access-note` suppresses it. With `--html`, references are not rewritten and a missing remark is refused.

The JSON line carries `githubAccess` (`repos` → `{visibility, readers: {login: status}, notes}`, `privateRepos`, `accessOk`) and `accessNote` (`present`, `appended`, `suppressed` or `not-needed`).

### Google file links: open them in the reader's work account (since 2026-11-25)

**House style: when a recipient reads mail in a personal Google account but opens the organisation's files in a work account, always pass `--google-authuser <work address>`.** Without it, a Docs or Drive link opens in whichever account the browser picks, usually the personal one, and the reader requests access from the wrong account. Google's own web apps honour `authuser=<email>`, which opens the link in that signed-in account.

- Every link to `docs`, `drive`, `sheets`, `slides`, `forms`, `sites`, `script`, `calendar` or `meet.google.com` (bare, `<…>`, or a named-link target) gets `authuser=<work address>`, replacing any existing `authuser`; the rest of the query and the fragment are kept, and `@` stays readable (`?authuser=jane.doe@example.com`). The plain part reads `text (URL)` with the new URL.
- Never touched: `mail.google.com` (a mail link pins its own mailbox), other hosts, `>` quotations, code spans and fences. With `--html` nothing is rewritten and a warning says so; put `authuser=` into both parts yourself.
- The flag takes one address; repeating it with a different one is refused. The JSON line carries `googleAuthuser: {email, links}` (`null` without the flag).

### No earlier version may linger (every run, since 2026-11-21)

Every run reads the whole Drafts folder after the new draft is verified and compares it with what Gmail stored:

| Finding      | Means                                                                                                                                      | What happens                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `superseded` | Same sender, a shared recipient, the same subject once Braille Tally cells, `Re:`/`Fwd:`, case and spacing are ignored: an earlier version | Deleted with `--prune-superseded`; otherwise **exit 3**, each one named on stderr and in the JSON |
| `related`    | Same sender and a shared recipient, a different subject                                                                                    | Listed on stderr and in the JSON (exit unchanged): you decide whether it is still in play         |

Exit 4 means the draft is made but the folder could not be read; check it by hand. Why this exists: a new message (not a reply) starts its own thread, so the one-draft-per-thread check cannot see an earlier copy of it. On 2026-11-21 a batch of new emails was re-ranked and redrafted, and an outdated cover draft stayed next to its replacement until a manual sweep found it.

**The rule, every time you draft:** when a draft replaces one you know of, pass `--replace <id>`; when you redraft a batch, pass `--prune-superseded`; read every `related` line and delete what was merged, withdrawn or replaced. When a batch changes shape (items merged, withdrawn, re-ranked), sweep it against the list of drafts still in play:

```bash
bun "$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-drafts-audit.ts" \
  --account <token-uuid> --keep-file ./manifest.json [--keep <draftId>,<draftId>] [--prune]
```

It flags every draft a newer one repeats and, with a keep list, every draft from the same sender to the same people that is not kept; drafts to anyone else are never touched. Without `--prune` it only reports (exit 3 when something lingers); with it, it deletes and then proves the drafts are gone (exit 0). `--keep-file` takes any file and keeps every draft id written in it, so a batch manifest works as it is. A draft the operator may have edited by hand is still a draft: if you are not sure an older version holds no edits of theirs, read it and compare before pruning.

Two things the converter will not do, and what to do instead:

- **A multi-line sign-off.** Single newlines inside a block are joined into one paragraph and the builder never emits `<br>`, so `Best regards,` / name / title on three lines arrive as one line. Either give each line its own paragraph, or pass `--html` with an authored HTML part: render the body with the builder's own `loadDraftParts`, change only the sign-off to use `<br>`, and pass that file. The builder refuses an authored part that drops or reorders any word of the `--body` text, so the two parts cannot diverge.
- **Quoting the right person.** Copy the passages from the sender's own text, above the `On … wrote:` line; see the attribution doctrine below.

### The other path, and why replies do not use it

| Path                                     | `>` quotes in the HTML part                                   | Inline `<q>"…"</q>` quotations | File attachments                    | `--cc` | Read-back verification                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------- | ------------------------------ | ----------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/gmail-draft.ts`                 | Styled `<blockquote>`                                         | Italic, marker stripped        | `--attach`, repeatable (2026-10-30) | Yes    | Built in (subject, HTML, forced breaks, italic quotations, attachment hashes, one draft per thread, no earlier version lingering) |
| `gmail draft` / `draft-update` (the CLI) | **Unstyled**: `>` is escaped and each line kept as plain text | Italic, marker stripped        | `--attach`, repeatable              | **No** | None; read it back yourself                                                                                                       |

The CLI is fine for a quick plain note to yourself. Every reply that quotes someone goes through `gmail-draft.ts`. Do not attach a file through Gmail's web compose afterwards: on save Gmail regenerates the plain part from the HTML and the `>` marks are lost (measured 2026-10-30, before `--attach` existed).

After creating a draft, confirm it independently with `read <messageId> --json --attachment-dir <dir>`: every word equal to your source file, zero markdown markers and zero `<q>` markers, every `>` line present, and each downloaded attachment's hash equal to the original.

## 🔴 ATTRIBUTION DOCTRINE — run this before you ever write "they said X"

**Reading an email and knowing who wrote which line are two different problems.** The second one is harder, its answer is not in the text you get back by default, and when it goes wrong it does not throw — it produces a fluent, confident summary in which your own sentences are attributed to your correspondent, or half of what they wrote is silently missing. Every failure recorded in this section was of that shape: a wrong query returning an empty result, read as an empty world.

**This applies by default.** If a message is a reply — it has quoted history — and you intend to quote, summarise, attribute, decide, or act on what the sender said, you run the protocol below. It does not apply to listing, searching, triage, or counting.

### The model: authorship ⊃ colour ⊃ marker

Three signals, nested, in descending order of trust. Using the wrong one as your primary is how both halves of the 2026-08-25 incident happened.

| Signal                                    | Coverage                                                 | Where it lives                       | Trust                                             |
| ----------------------------------------- | -------------------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| **Quote depth**                           | **Complete** — captures top matter AND inline insertions | `text/plain`: lines NOT prefixed `>` | Primary. But see the caveats — some clients lie   |
| **Colour**                                | Proper subset — insertions inside a quoted region only   | `text/html` ONLY                     | Disambiguates exactly where depth gets unreliable |
| **Typed marker** (`>>>PT`, `@@@`, `[JS]`) | Proper subset of colour — flags where a block STARTS     | either part                          | Weakest. **Never sufficient alone**               |

### The protocol

```bash
bun scripts/attribution-parse.ts --id <messageId> --token-cmd '<cmd printing an access token>'
```

It prints which signals are actually present, what it attributes to the sender and why, and — the important part — what it **cannot** attribute. It reports `CONFLICT` when signals disagree and `UNKNOWN` when a line at quoted depth carries neither colour nor marker, because in that case the line genuinely could belong to either party. **`UNKNOWN` is a correct answer.** A tool that always decides is a tool that is sometimes confidently wrong.

🔴 **It can also be confidently wrong when the quoted history carries no `>` at all.** Measured 2026-10-30: a top-posted reply whose client put the earlier message under an `On <date>, <name> wrote:` line **without `>` prefixes** came back with every one of its 100 lines "Attributed to the sender" at quote depth 0, including the whole of OUR earlier letter quoted below that line, with no `UNKNOWN` and no `CONFLICT`. Before quoting or attributing, find the `On … wrote:` (or `-----Original Message-----`, `From: … Sent: …`) boundary yourself and treat everything below it as not the sender's, whatever the parser says. Open defect: the parser should detect that boundary.

### Four rules that outlive any particular client

1. **Verify the convention per message. Never infer it from another message.** The same correspondent used three different conventions in six days: css-coloured on 20 Aug, `>>>PT` markers with no colour at all on 21 Aug, legacy `<font color>` on 25 Aug. A message that _says_ "see my comments in blue" may contain no colour whatsoever — measured, twice.
2. **An empty result from a detector means your detector might be wrong.** This is the single most expensive habit in this file. Zero colour spans, zero markers, zero matching rows — before concluding the sender did not do the thing, prove your query can find the thing when it is there. Same shape as the `.[0].to` mailbox probe and the `.id` draft field elsewhere in this skill.
3. **Read to the end of the paragraph.** An audit of 22 authored segments found the residual misses were **not** caused by parsing at all — every one sat inside a segment already extracted, and was lost to first-sentence reading. Her structure is consistent and it is the opposite of a summary: **the decision is in sentence one, the condition is in sentence two, and the condition is the part that binds you.** "Let's go with that for now" _…and hope they increase it later_. "I am prepared to walk away" _…if we can find a local replacement and if we have time_.
4. **Prefer "I cannot tell" to a confident attribution.** You will be forgiven for asking. You will not be forgiven for putting words in someone's mouth in a document they read.

### Three measured exemplars, from one correspondent in six days

| Date   | What she said her convention was | What the source actually contained                                                           | What broke                                                                                                                                                                                                                                          |
| ------ | -------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 20 Aug | "comments below in blue"         | Exactly **one** css `rgb(0,0,255)` span; the rest marked `>>>>` / `>>>`                      | Colour was nearly useless; one comment was a truncated fragment (`>>> should be`) that needed a follow-up question to resolve                                                                                                                       |
| 21 Aug | "Pls see below with >>>PT"       | **No colour at all.** Markers only                                                           | A colour-first parser would have found nothing and reported she wrote nothing                                                                                                                                                                       |
| 25 Aug | "Pls see below in blue >>>PT"    | **25 legacy `<font color="#0000ff">` tags, zero css `color:`.** 22 authored runs, 13 markers | A css-only detector returned zero and was read as "no colour used". Then the over-correction — "colour is the complete signal" — would have discarded her **top matter**, which is black and held the single most important decision in the message |

**The lesson from the third row is the one to keep.** Finding the bug is not the same as fixing the model. The first reading trusted markers and missed 9 of 22 segments; the corrected reading trusted colour and would have missed the migration date. Only the nested model survives both.

### Red flags — stop and verify by hand

- The sender describes a convention that your parser cannot find (says "in blue", no colour detected).
- Coloured-run count and marker count differ — the difference is unmarked continuation text, and continuations are where the conditions live.
- Colour appears in `text/html` but the matching text is absent from `text/plain`, or vice versa. **Parse both parts and take the union; never prefer one.** Clients generate them independently, so offsets from one do not map onto the other.
- More than two apparent authors in a two-party thread — usually one author split across colour spellings (`blue` / `#00F` / `rgb(0,0,255)`), which is why colour must be normalised to a canonical triple before any equality test.
- Any CJK full-width punctuation (`＞＞`, `：`, `【PT】`). `^>` does not match `＞`, so a full-width-quoted thread parses as 100% new text by the last replier.

### Before the archive, not after

Colour lives only in `text/html`. **An archive that stores `text/plain` alone cannot answer "who said what" later** — the evidence is simply not in it, and you will find yourself back at the API to answer a question your own records should have settled. Store both parts. `read --json` returns plain text only; fetch `format=full` for the html:

```bash
curl -s --noproxy '*' -H "Authorization: Bearer $TOK" \
  "https://gmail.googleapis.com/gmail/v1/users/me/messages/<id>?format=full" \
  | jq -r '[ .. | objects | select(.mimeType? == "text/html") | .body.data ]
           | map(select(. != null)) | .[0] // empty' \
  | tr '_-' '/+' | base64 -d > msg.html
```

**And never strip quoted history when a sender replies inline** — their answers live _inside_ the quotes, so stripping deletes the reply and keeps the signature.

### The full catalogue

Normalisation that must precede every rule (quoted-printable, `format=flowed`, CRLF, colour canonicalisation, entity decoding, NFKC, Word conditional comments), per-client priors, typed-marker regexes, and the client artifacts that masquerade as authorship signals: **[references/attribution-parsing.md](./references/attribution-parsing.md)**.

## Inline Image Extraction

Emails often contain **copy-pasted screenshots** (inline images embedded in the HTML body, not file attachments). These appear as `[image: image.png]` placeholders in plain text but contain real image data accessible via the Gmail API.

### Key Behavior

| Flag                 | Effect                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `--save-images`      | Download all inline images to disk (default: `~/.claude/tools/gmail-images/<message_id>/`) |
| `--image-dir <path>` | Custom output directory (implies `--save-images`)                                          |
| No flag              | Shows image metadata (count, filenames, sizes) but does NOT download                       |

### Output Sections (when images are present)

```
--- Inline Images (3) ---
  image.png   image/png   245.3 KB
  image.png   image/png   512.1 KB
  photo.jpg   image/jpeg  89.7 KB

--- Saved to Disk ---
  ./attachments/01_image.png  (251,234 B)
  ./attachments/02_image.png  (524,001 B)
  ./attachments/03_photo.jpg  (91,852 B)

--- Markdown References ---
![01_image.png](./attachments/01_image.png)
![02_image.png](./attachments/02_image.png)
![03_photo.jpg](./attachments/03_photo.jpg)
```

### Important: Inline Images vs File Attachments

These are **two disjoint channels**, surfaced and downloaded separately:

| Channel              | MIME parts                                                             | Metadata field   | Download flag                             |
| -------------------- | ---------------------------------------------------------------------- | ---------------- | ----------------------------------------- |
| **Inline images**    | `image/*` with `attachmentId` (copy-pasted screenshots)                | `inlineImages[]` | `--save-images` / `--image-dir`           |
| **File attachments** | non-image parts with a `filename` + `attachmentId` (PDF, docx, csv, …) | `attachments[]`  | `--save-attachments` / `--attachment-dir` |

A plain `gmail read <id>` (no flags) shows **both** as metadata blocks (filename, MIME, size) without downloading — so you can see a PDF exists before pulling it. `export` and `read --json` both carry `attachments[]` (and `inlineImages[]`) in their JSON.

**`has:attachment` matches real file attachments but NOT inline images.** Gmail search has no operator for inline images. To discover emails with inline images, you must read the email and check the MIME tree.

**Strategy for finding emails with inline images:**

```bash
# Search by sender/date, then read each to check for images
$GMAIL_CLI search "from:sender@example.com after:2026/02/01" -n 10 --json | \
  jq -r '.[].id' | while read id; do
    COUNT=$($GMAIL_CLI read "$id" --json | jq '.inlineImages | length')
    [ "$COUNT" -gt 0 ] && echo "$id has $COUNT inline image(s)"
  done
```

### Gmail Threading and Image Deduplication

When downloading images from a **thread** (multiple reply emails), later replies include all prior inline images. The last email in a thread is typically the superset.

**Recommendation**: For threaded conversations, download images from the **latest reply only** to avoid duplicates. Compare by file size if unsure.

### Filename Collision Handling

Copy-pasted screenshots often all share the generic filename `image.png`. The CLI prefixes a zero-padded index: `01_image.png`, `02_image.png`, etc. These machine-generated names should be renamed to descriptive names for correspondence archival.

### Post-Download: Annotation Transcription Protocol

When inline images contain **handwritten annotations** (circles, arrows, written text overlaid on screenshots), perform a systematic two-level analysis:

1. **Scene description**: What does the screenshot show? (e.g., "Career portal main page showing position listings")
2. **Annotation inventory**: Exhaustively catalog every non-original markup element:
   - **Hand-drawn shapes**: circles, ovals, arrows, underlines, crosses — note what they encompass
   - **Handwritten text**: transcribe verbatim in quotes, note legibility and location on the image
   - **Typed test inputs**: text entered into form fields visible in the screenshot
   - **Highlights or color markings**: note color and what is highlighted

**Format annotations as blockquote captions** beneath each image in markdown:

```markdown
![Scene description — annotation summary](path/to/image.png)

> **Annotation transcription**: [Detailed description of visual markup.]
> Handwritten text reads: _"exact transcription here"_
> [Interpretation of what the annotator is requesting.]
```

**Do NOT defer annotation transcription to a second pass.** Capture all annotations on the first image examination to avoid redundant re-reads.

## File Attachment Extraction

Real file attachments (PDF, docx, csv, …) are surfaced in `attachments[]` and downloaded with `--save-attachments` / `--attachment-dir`. Same fetch path as inline images, different metadata field.

```bash
# See what a message carries (no download) — both metadata blocks print
$GMAIL_CLI read <id>          # → "--- Attachments (1) ---  foo.pdf  application/pdf  192.5 KB"

# Download to a chosen dir; files are index-prefixed + sanitized
$GMAIL_CLI read <id> --attachment-dir ./files/

# Discover which messages in a corpus actually carry attachments
$GMAIL_CLI search "from:sender@example.com has:attachment" -n 20 --json | \
  jq -r '.[].id' | while IFS= read -r id; do
    N=$($GMAIL_CLI read "$id" --json | jq '.attachments | length')
    [ "$N" -gt 0 ] && echo "$id → $N attachment(s)"
  done
```

**Why this matters for archival**: in client/legal/operational mail the attached PDF (a protocol, a vendor form, a signed consent) is often the most important payload. A body-only export silently loses it. Always check `attachments[]` when archiving a correspondence thread.

## Bulk Retrieval & Thread Archival

The canonical pattern for archiving a whole correspondence (verified on a 27-message, 15-thread client corpus):

1. **Scope with high-signal queries, not generic keywords.** A bare keyword (`"Acme"`) returns mostly newsletter noise. Prefer:
   - **domain**: `vendor-domain.com` (matches from/to/cc on the org)
   - **participant**: `from:someone@example.com OR to:…`
   - **project code**: any internal tag the sender uses (e.g. `1233V`)
2. **Collect message IDs** from `search --json` (snippet-only) and curate the in-scope set out of the noise.
3. **Fetch full bodies** with a `read --json` loop (one file per message).
4. **Group by `threadId`** client-side — Gmail's list/search APIs return individual messages, _not_ threads; you reconstruct threads yourself.
5. **Sort within a thread by parsed `Date`** and **strip quoted history** (drop `>`-prefixed lines and everything after `On … wrote:`) to expose each message's new content.
6. **Pull attachments** for any message whose `attachments[]` is non-empty.

```bash
# Robust batch fetch. NOTE: in zsh `for id in $VAR` does NOT word-split —
# always loop with `while IFS= read -r` over newline-delimited IDs.
printf '%s\n' $IDS | while IFS= read -r id; do
  [ -n "$id" ] && $GMAIL_CLI read "$id" --json > "raw/$id.json"
done
```

### `export` is the one-call shortcut (fixed)

`gmail export -q "<query>" -o out.json -n N` writes one JSON array with full body + `inlineImages[]` + `attachments[]` per message — the batch-fetch shortcut when a single query captures your set. (Historical note: before the fix, `export` printed `"Exported N emails to <path>"` but **wrote no file** — `outputPath` was an unused parameter. If you see that symptom, the binary is stale; rebuild it.) `export` does **not** download attachment bytes — it only carries the metadata; use `read --save-attachments` per message for the files.

## Every word on the command line has to be known

Since 2026-12-29 the CLI, the draft builder and the other scripts stop before any request, and name the word, when they get an extra word, an unknown flag, a flag that the command does not use (`list -q`, `search -l`), a flag without its value (an empty one included, as from an unset shell variable), or a second value for a flag that takes one. Before, such words were ignored: in `--to ann@example.com, bob@example.com` without quotes Bob was lost. So put a value with a space in it in quotes: `--to "ann@example.com, bob@example.com"`. `--flag=value` means the same as `--flag value`; use it for a value that begins with two dashes. Only `gmail search` and `gmail approve` take several words without quotes, as one search.

## Creating Draft Emails

The `draft` command creates emails in your Gmail Drafts folder for review before sending.

**Required options:**

- `--to` - The recipients: one value in quotes, with a comma between two addresses. Give it once
- `--subject` - Email subject line
- `--body` OR `--body-file` - Email body text (one of the two)

**Optional:**

- `--body-file` - Read body from a file instead of `--body`. Useful for multi-paragraph bodies that are awkward to pass on the shell. Mutually exclusive with `--body`; if both are passed, `--body` wins with a stderr warning.
- `--attach` - File path to attach. **Repeatable** for multiple attachments. MIME type is guessed from extension (PDF, PNG, JPEG, DOCX, XLSX, ZIP, MD, JSON, etc. → mapped; unknown → `application/octet-stream`). Total message size ≤ 25 MB (Gmail limit; the CLI surfaces a 413 with a helpful hint if you exceed it).
- `--from` - Sender email alias (auto-detected when replying, see Sender Alignment below)
- `--reply-to` - Message ID to reply to (creates threaded reply with proper headers)
- `--json` - Output draft details as JSON

### MANDATORY Sender Alignment (NON-NEGOTIABLE)

The user has multiple Send As aliases configured in Gmail. The From address MUST match correctly or the recipient sees a reply from the wrong identity.

**Rule 1 - Replies (--reply-to is set): pass `--from` ANYWAY.**

The CLI attempts to auto-detect the sender by reading the original email's To/Cc/Delivered-To headers and matching against the user's Send As aliases, and prints what it chose:

```
From: you@example.com (auto-detected from original email)
```

**Do not trust that line to be the identity you want.** Auto-detection resolves to the _underlying account_ rather than the alias even when the original was addressed to the alias. Measured 2026-08-25: a message addressed to `Jane Doe <alias@example.com>` produced `From: you@example.com`, silently, with no warning — and `alias@example.com` is an `accepted` send-as alias on that very account. The draft looked successful.

This matters because the alias IS the identity, not a cosmetic label. Where a correspondence policy says which name to sign as, the account and the alias are different signatories, and getting it wrong sends the whole message as the wrong person. Note also that the _default_ alias on this account is `you@company.example`, which policy forbids for non-work mail — so an omitted or mis-detected `--from` can reach for an identity that is not merely wrong but prohibited.

**So: always pass `--from` explicitly, on replies as well as new mail, and read the confirmation line back before trusting it.** Pass it **with the display name**, `--from "Jane Doe <alias@example.com>"`: a bare `--from "alias@example.com"` is stored as a bare From with no name (measured 2026-10-30, `drafts --json` showed the bare address), so the recipient's client may show only the address. The send-as display name is not filled in for you. If a draft was already created without it, `draft-update <draftId> --from …` recreates it correctly — it does not patch in place, so re-supply every other flag too.

**There is no `--cc` flag.** A reply draft therefore carries only `To`, even when the thread it replies into copied other people. Threading is preserved (`In-Reply-To`/`References` are set), but the copies are not. On a thread with a client and several vendors copied, this silently drops all of them from a reply sent on that client's behalf. Either restore the copies in the Gmail compose window before sending, or state plainly in your handoff that the CC list needs restoring — never let a draft go out assumed to be a reply-all.

**Rule 2 - New emails (no --reply-to):** When drafting a brand new email (not a reply), you MUST use AskUserQuestion to confirm which sender alias to use BEFORE creating the draft. Never assume the default.

```
AskUserQuestion({
  questions: [{
    question: "Which email address should this be sent from?",
    header: "Send As",
    options: [
      // Populate from known aliases or let user specify
      { label: "you@example.com", description: "Personal Gmail" },
      { label: "you@company.example", description: "Work email" },
    ],
    multiSelect: false
  }]
})
```

Then pass the selected address via `--from`:

```bash
$GMAIL_CLI draft --to "recipient@example.com" --from "you@example.com" --subject "Hello" --body "Message"
```

**Rule 3 - Always verify in output:** After draft creation, confirm the From address is shown in the output. If it's missing or wrong, delete the draft and recreate.

### Sender rules (exit 9)

No tool of this plugin sends; the owner does. Pass `--from` always, with the name. When the owner's rules want a confirmation, the first run ends with exit 9 and prints a card: put it to the owner with AskUserQuestion, unchanged, in full and with its answers in their order (any change, and the answer does not count), and after the yes run the same command again. When the refusal says WRONG SENDER, first run it again with the allowed `--from` that it names; put that card to the owner only when the owner asked for this very sender. When the owner picks another sender on the card, use exactly that one. A line `Text: CHANGED` after the draft means that the text is not the one the card stood for: tell the owner. Any other exit 9 is final: no other mailbox, sender or tool. After the draft the tool prints From, To and Reply-To as Gmail stored them; name all three in full when you ask the owner to press Send. Rules: [`docs/sender-rules.md`](../../docs/sender-rules.md).

### MANDATORY Post-Draft Step (NON-NEGOTIABLE)

After EVERY draft creation, you MUST present the user with a direct Gmail link to review the draft. This is critical because drafts should always be visually confirmed before sending.

**Always output this after creating a draft:**

```
Draft created! Review it here:
  https://mail.google.com/mail/u/0/#drafts
From: <sender_address>
```

**Never skip this step.** The user must be able to click through to Gmail and visually verify the draft content, sender, recipients, and threading before sending.

### Example: Reply to an email (auto-detected sender)

```bash
# 1. Find the message to reply to
$GMAIL_CLI search "from:someone@example.com subject:meeting" -n 5 --json

# 2. Create draft reply - From is auto-detected from original email's To header
$GMAIL_CLI draft \
  --to "someone@example.com" \
  --subject "Re: Meeting tomorrow" \
  --body "Thanks for the update. I'll be there at 2pm." \
  --reply-to "19c1e6a97124aed8"

# 3. ALWAYS present the review link + From address to user
```

### Example: New email (must ask user for sender)

```bash
# 1. Ask user which alias to send from (AskUserQuestion)
# 2. Create draft with explicit --from
$GMAIL_CLI draft \
  --to "someone@example.com" \
  --from "you@example.com" \
  --subject "Hello" \
  --body "Message body"

# 3. ALWAYS present the review link + From address to user
```

**A sign-in that only reads mail** makes no draft: the command ends with "This sign-in only reads mail, so it cannot make, change or delete a draft." Tell the owner; do not look for another account or sign-in. See [Read-only sign-in](#read-only-sign-in).

## Gmail Search Syntax

| Query                      | Description                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `from:sender@example.com`  | From specific sender                                                                 |
| `to:recipient@example.com` | To specific recipient                                                                |
| `subject:keyword`          | Subject contains keyword                                                             |
| `after:2026/01/01`         | After date                                                                           |
| `before:2026/02/01`        | Before date                                                                          |
| `label:inbox`              | Has label                                                                            |
| `is:unread`                | Unread emails                                                                        |
| `has:attachment`           | Has file attachment (**does NOT match inline images** — see Inline Image Extraction) |

Reference: <https://support.google.com/mail/answer/7190>

## Environment Variables

| Variable         | Required | Description                                                                                                                                                                                       |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GMAIL_OP_UUID`  | Yes      | 1Password item UUID for OAuth credentials                                                                                                                                                         |
| `GMAIL_OP_VAULT` | No       | 1Password vault (default: `Employee`)                                                                                                                                                             |
| `HTTPS_PROXY`    | No       | Honored by the underlying `gaxios` library, BUT the CLI auto-injects `*.googleapis.com` into `NO_PROXY` at startup so corporate proxies don't break Gmail traffic. See "Proxy Auto-Bypass" below. |

## Proxy Auto-Bypass for Google API Hosts

If `HTTPS_PROXY` (or `HTTP_PROXY`) is set in the environment, the CLI automatically injects the following hosts into `NO_PROXY` at module load — **before any auth or API call is made**:

- `.googleapis.com` (covers `gmail.googleapis.com`, `oauth2.googleapis.com`, etc.)
- `.google.com`
- `accounts.google.com`
- `oauth2.googleapis.com`

**Why this exists**: many corporate networks (Cloudflare WARP, mitmproxy local interceptors, ITP-style local proxies) can't tunnel CONNECT to Google API hosts. When the proxy fails, the response surface returns HTTP 502 with an empty error body — the googleapis library throws a gaxios error whose `.message` is empty, which used to render as a useless empty `Error:` in stderr.

By force-bypassing the proxy for Google hosts, end-users with a corporate proxy can run the CLI without manually setting `NO_PROXY` or unsetting `HTTPS_PROXY` per-command.

**Idempotent**: the injection only adds entries that aren't already present in `NO_PROXY`. If you've manually configured `NO_PROXY=.googleapis.com`, the CLI leaves it alone.

**Diagnosing remaining proxy issues** (rare): if you still see HTTP 5xx errors, the CLI's new error formatter prints the full URL + response body + a hint. Check that `HTTPS_PROXY` was set BEFORE the CLI started (env-var detection is one-shot at module load).

## Error Messages

The CLI's top-level error handler renders unknown errors as structured messages with HTTP status, request URL, response body snippet, and a category-specific hint. Example for a 404 on a bogus draft ID:

```
Error: HTTP 404 Not Found DELETE https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-doesnotexist123
  body: {"error":{"code":404,"message":"Requested entity was not found.",...}}
  hint: message / draft ID not found. List existing drafts with `gmail drafts` first.
```

Hint categories:

| Status      | Hint                                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401         | Token expired/revoked. Delete `~/.claude/tools/gmail-tokens/$GMAIL_OP_UUID.json` to force re-auth.                                                       |
| 403         | OAuth scope insufficient (drafts/attachments need `gmail.compose`) or Send As alias not configured.                                                      |
| 404         | Message / draft ID not found. List existing drafts with `gmail drafts` first.                                                                            |
| 413         | Attachment(s) exceed Gmail's 25 MB per-message limit. Split or use Drive links.                                                                          |
| 502/503/504 | Gateway error — usually a proxy that can't tunnel to Google. The auto-bypass should prevent this; check that HTTPS_PROXY was set BEFORE the CLI started. |

Network-layer errors (`ECONNREFUSED`, `ENOTFOUND`, etc.) are surfaced with their error code instead of the empty `Error:` of the prior implementation.

## Token Architecture

### Storage Layout

```
~/.claude/tools/gmail-tokens/
├── <uuid>.json                    # OAuth token (access + refresh), refreshed hourly
└── <uuid>.app-credentials.json    # client_id + client_secret (static, cached from 1Password)
```

- Central location (not in plugin, not in project)
- Organized by 1Password UUID (supports multi-account)
- Created with chmod 600

### Auth Flow (1Password is one-time only)

1. **First run**: 1Password is called to fetch `client_id`/`client_secret` → cached to `<uuid>.app-credentials.json`
2. **First run**: Browser opens for Google OAuth consent → tokens saved to `<uuid>.json`. Only in an interactive terminal (stdin is a TTY) or with `GMAIL_ALLOW_BROWSER_CONSENT=1`; anything else exits 1 with the command to run, and does not read 1Password first. An agent runs it in Orca's floating terminal, where the operator signs in:

   ```bash
   "$(cc-plugin-root orca-tools)/skills/floating-terminal/scripts/orca-float" run --title "Gmail consent" -- env GMAIL_OP_UUID=<uuid> "$GMAIL_CLI" auth
   ```

   A cached `<uuid>.app-credentials.json` without a non-empty `client_id` and `client_secret` (such as `{}`) is ignored with a stderr line naming it, and a 1Password item missing either field is an error naming the item and the missing labels: nothing is cached and no consent URL is built (2026-12-05, after an empty cache opened two `Error 400: invalid_request` consent pages from an agent loop).

3. **All subsequent runs**: Reads cached files only — **no 1Password call, no browser**
4. **Hourly refresher** (launchd): Keeps access_token alive by calling Google's token endpoint with the cached refresh_token

To force a fresh 1Password lookup (e.g., after rotating OAuth app credentials):

```bash
rm ~/.claude/tools/gmail-tokens/<uuid>.app-credentials.json
```

### Read-only sign-in

For a program that only reads mail, such as one on a server. The owner runs `gmail auth --read-only` at a terminal, under an account name of its own: it asks Google for `gmail.readonly` alone and stores nothing that may do more. `gmail auth --show-permissions [--json]` prints the permission names that Google gives for the stored sign-in, opens no consent and prints no token; an agent may run it. Never withdraw a sign-in at Google to tidy up, because that ends every sign-in of the same Google Cloud project for the mailbox, on other computers too. Details and sources: [`docs/oauth-sign-in.md`](../../docs/oauth-sign-in.md#a-sign-in-that-only-reads-mail).

### Diagnosing `invalid_grant`

A refresh token in a Google OAuth app whose **publishing status is "Testing"** expires after **7 days — period.** The hourly refresher renews the _access_ token but does NOT extend the _refresh_ token's 7-day clock, so a Testing-mode account dies roughly weekly and can only be revived by a browser re-consent. (An app in **"In production"** status issues long-lived refresh tokens that don't expire on that clock.)

**Recovery (re-consent)**: Delete the expired token file and re-authorize via browser:

```bash
# 1. Back up and remove the expired token
mv ~/.claude/tools/gmail-tokens/<uuid>.json ~/.claude/tools/gmail-tokens/<uuid>.json.expired

# 2. Re-consent in a terminal the operator can see (Orca's floating terminal from an agent)
#    (sign in with the SPECIFIC account that <uuid> maps to — see accounts.json labels)
"$(cc-plugin-root orca-tools)/skills/floating-terminal/scripts/orca-float" run --title "Gmail consent" -- env GMAIL_OP_UUID=<uuid> "$GMAIL_CLI" auth

# 3. Verify the hourly refresher picks up the new token
~/.claude/automation/gmail-token-refresher/gmail-oauth-token-refresher 2>&1

# 4. Clean up backup
rm ~/.claude/tools/gmail-tokens/<uuid>.json.expired
```

**Durable fix (stop the weekly death — "keep everything re-auth")**: publish the OAuth app to Production so refresh tokens stop expiring on the 7-day clock. The person does this in their normal browser; an agent never drives these Google pages.

1. If an account survives indefinitely while another dies weekly, they use **different OAuth apps** (check `accounts.json` `vault` per uuid). Only the dying one is stuck in Testing.
2. Google Cloud Console → the project owning that OAuth client (the `client_id` prefix is the project number; the CLI prints the full `client_id` in the consent URL during re-auth).
3. **APIs & Services → OAuth consent screen → Publishing status → Publish app → confirm "In production".** (External + Production with Gmail scopes may warn "unverified" for _new_ users, but already-consented accounts get long-lived refresh tokens; full Google verification is only needed for public/>100-user apps.)
4. Re-consent once more after publishing; the hourly refresher then keeps the access token fresh indefinitely with no weekly re-auth.

### Multi-Account Token Status

```bash
# Check all accounts at once: mailbox, access-token expiry, scopes, send-as aliases
bun "$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-accounts.ts"
```

## References

- [env-setup.md](./references/env-setup.md) - Where `GMAIL_OP_UUID` comes from, per consumer, and multi-account use
- [gmail-api-setup.md](./references/gmail-api-setup.md) - Google Cloud OAuth setup guide

## Post-Change Checklist

- [ ] YAML frontmatter valid (no colons in description)
- [ ] Trigger keywords current
- [ ] Path patterns use $HOME not hardcoded paths
- [ ] References exist and are linked

## Evolution Log

- **2026-12-03 — inline quotations were upright; every verbatim quotation is now italic.**
  - _Trigger_: a real reply quoted one sentence of a document inside its own sentence, in straight quote marks. The `>` blocks in the same reply arrived italic and purple; the inline quotation arrived upright, indistinguishable from the writer's own words.
  - _Fix_: the convention now covers every verbatim quotation. An inline one is marked `<q>"exact words"</q>` (the quote marks inside the marker); both builders render the words in `<i>` with the marks upright and strip the marker from both parts. Ordinary quote marks are never touched. A stray marker, or one without its quote marks, is refused before any network call; code spans are exempt. Logic shared by both paths in `scripts/gmail-cli/lib/inline-quotes.ts`; `gmail draft-update` now refuses a bad body before deleting the old draft. The GitHub and Google link steps leave a marked quotation verbatim.
  - _Verification_: `findQuotationProblems` runs on the parts as built and again on the draft as Gmail stored it: every marked quotation in `<i>` or `<em>`, every `<blockquote>` italic, no `<q>` or `&lt;q&gt;` in either part beyond those written inside code spans. Unit tests in `gmail-draft.test.ts` and `gmail-cli/lib/inline-quotes.test.ts`, each shown to fail when the renderer, the splitter or the verifier was broken on purpose; and a live sample draft whose stored HTML was read back.
- **2026-10-30 — the quoting convention, sender display names and the attribution parser each failed in a real reply.**
  - _Trigger_: a reply that quoted several passages and had to carry a file attachment.
  - _Defect 1_: this file said every draft goes through `scripts/gmail-draft.ts`, which styles `>` quotes. The CLI `gmail draft` / `draft-update` does not: it escapes `>` and keeps each line as plain text, has no `--cc`, and is the only path with `--attach` (`gmail-draft.ts` has no attachment flag). _Fix_: the table under "Quoting someone in a draft" says which path does what, and how to verify a CLI draft.
  - _Defect 2_: `--from "alias@example.com"` stored a bare From; `--from "Name <alias@example.com>"` stored the name. _Fix_: Rule 1 now says to pass the display name.
  - _Defect 3_: `attribution-parse.ts` credited 100 of 100 lines to the sender, including our own quoted letter, because the history sat under an `On … wrote:` line with no `>` prefixes. It reported no `UNKNOWN` or `CONFLICT`. _Fix_: the protocol now says to find that boundary by hand. The parser itself is not yet fixed.
  - _Also seen_: an automatic plugin update deleted `scripts/gmail-cli/node_modules` mid-session, so `bun cli.ts …` and anything wrapping it failed until `bun install --frozen-lockfile` ran again. The compiled `gmail` binary (Preflight Step 1) does not depend on `node_modules` at run time.
  - _Defect 4, fixed in code the same day_: the canonical builder could not attach a file, which is what forced the web-compose workaround. `gmail-draft.ts` gained `--attach` (repeatable): the message becomes multipart/mixed around the usual alternative body, bad input is refused before any network call, and Layer 1 downloads every stored attachment and compares its SHA-256. Proven by unit tests that fail when the code is broken on purpose and by a live draft whose attachment hash matched.
  - _Evidence_: two drafts in one thread, one with a bare From and one with a named From (five verbatim `>` passages, PDF attachment hash identical to the source file). Real draft IDs are kept in the private session log, not in the published skill.
- **2026-10-08 — a raw send went out under the account's default identity; token reads now go through one script.**
  - _Trigger_: an agent wrote a script that read a cached token file and POSTed to the Gmail send endpoint with no From line. Gmail used each account's default send-as alias, which was the wrong identity on both accounts. The messages reached only the operator's own test address.
  - _Fix_: `hooks/gmail-send-guard.ts` denies direct sends and raw reads of `~/.claude/tools/gmail-tokens/` (see `docs/gmail-send-guard.md`). The identity probe and the multi-account status check, which read `.access_token` and `expiry_date` straight from the token files, are replaced by `scripts/gmail-accounts.ts`, which reports the mailbox, the expiry and every send-as alias with its DEFAULT marked, and never prints a token.

- **2026-09-26 — setup could still configure the retired laptop bot and digest.**
  - _Trigger_: the Telegram bot and scheduled digest moved to a private Restate deployment, and the laptop launchd jobs they replaced were retired on 2026-09-24. Setup Step 4 still offered "The launchd daemons" as a place to write `GMAIL_OP_UUID`, and the Step 2.5 preflight still grepped that daemon env file.
  - _Fix_: Step 4 now offers "This session only" and "Per command", and says never to write the UUID into an env file for a background job on this machine. The preflight greps only shell startup files. The build step runs `bun install --frozen-lockfile` against the newly committed `scripts/gmail-cli/bun.lock`.

- **2026-09-25 — the mailbox probe required a helper script that nothing defines, so it could not run in a fresh session.**
  - _Trigger_: a repository's correspondence fetcher needed `GMAIL_OP_UUID`, nobody had recorded which cached token it was, and the Step 2.5 probe stopped at `${GMAIL_TOKEN_SCRIPT:?…}`. That variable is set by no shell file, no plugin and no project. The thread that fetcher archives then went unrefreshed for three weeks, and a newer message in it was missed.
  - _Fix_: the probe now reads `.access_token` straight from the cached `<uuid>.json` when no helper is set. The hourly refresher keeps that value fresh, so no minting is needed. Measured: two cached tokens resolved to their mailboxes in one pass, each with ~59 minutes of validity left.
  - _Lesson for consumers_: when a repository depends on one specific mailbox, record in that repository which mailbox it is, by `users/me/profile` address rather than by UUID alone. The UUID prefix is a convenience; the profile address is the proof.

- **2026-08-25 — reply auto-detection resolved the ACCOUNT, not the alias, and reported success.**
  - _Trigger_: a reply drafted into a vendor thread on a client's behalf. The original was addressed to `Jane Doe <alias@example.com>`; the CLI printed `From: you@example.com (auto-detected from original email)` and created the draft. The alias is `verificationStatus=accepted` on that same account, so there was no failure to detect — it detected, and chose the underlying account.
  - _Why it was nearly missed_: this file previously said, of replies, "No manual intervention needed", and told you to fall back to `--from` only "if auto-detection fails". Nothing failed. The success path produced the wrong signatory, and the printed confirmation line made it look verified.
  - _Why it matters more than a cosmetic header_: where a correspondence policy dictates which name to sign as, the account and the alias are **different people**. This account's _default_ alias is a work identity that policy forbids for this client's mail, so an omitted `--from` does not merely pick something unexpected — it can pick something prohibited. The 2026-08-18 entry below had already recorded that hazard for new mail; the reply path was left carved out as safe, and it is not.
  - _Fix_: Rule 1 now says pass `--from` **explicitly on replies too**, and read the confirmation line back rather than trusting that it was printed. `draft-update <draftId>` repairs an existing draft, but it deletes and recreates — re-supply every flag.
  - _Also documented, same session_: there is **no `--cc` flag**. A reply draft carries only `To`, so replying into a thread that copied a client and several vendors silently drops all of them. Threading headers are preserved, which makes it look like a reply-all when it is not. Restore the copies in Gmail before sending, or say so explicitly in the handoff.
  - _Evidence_: draft `r2992600088433000620` created with `--reply-to` and no `--from` → `you@example.com`; recreated as `r6764046697684220651` with an explicit `--from` → `alias@example.com`, same thread `19f8ccd3370cdf57`.

- **2026-08-25 — we could not say who wrote which line, and the bug was in the detector, not the mail.**
  - _Trigger_: an operator asked whether the colour-coded inline replies in a client's message had actually been parsed. They had not. A scan for css `color:` had returned zero, and the zero was read as "the sender used no colour". The message contained **25 legacy `<font color="#0000ff">` tags**. Same confident-absence shape as the `.[0].to` probe and the `.id` field above — a wrong query whose empty result reads as an empty world.
  - _Defect 2, found while fixing defect 1_: the correction was also wrong. Having found the colour, the model became "colour is the complete signal" — which discards the sender's **top matter**, because it is black. On that message the top matter held the migration date, the reasoning for it, and a phone-call request. The stated rule would have thrown away the most important content in the mail, and the analysis silently violated its own rule to keep it.
  - _Defect 3, structural_: the archive stored `text/plain` only. Colour is an html property, so **the evidence separating the sender's words from ours was never in the repository** — answering the question required going back to the API, which is the dependency the archive existed to remove.
  - _Fix_: an **ATTRIBUTION DOCTRINE** section above (nested model: authorship ⊃ colour ⊃ marker, quote depth primary), a reusable `scripts/attribution-parse.ts` that reports `CONFLICT`/`UNKNOWN` rather than guessing, `scripts/attribution-parse.test.ts` pinning each failure mode, and `references/attribution-parsing.md` — a surveyed catalogue of 108 conventions across colour, markers, quote structure and client artifacts.
  - _Measured while building the tool, and it is the sharpest lesson_: an audit of all 22 authored segments found the residual misses were **not** caused by marker-vs-colour parsing at all. Every one sat inside a segment already extracted, and was lost to **first-sentence reading** — the decision is in sentence one, the condition is in sentence two, and the condition is the part that binds you.
  - _Also measured_: real email is **CRLF**, and a trailing `\r` is a line terminator to the regex engine, so a `(.*)$` pattern fails on **every** line and yields empty text for the whole message while still reporting "quote depth: yes". Caught only by running the parser against a real message with known ground truth.
  - _Evidence_: three messages from one correspondent in six days used three different conventions — one css span, then markers with no colour, then legacy font tags. 22 coloured runs against 13 markers on the last. 20/20 unit tests green.

- **2026-08-18 — the account-verification probe reported the WRONG mailbox, and `GMAIL_OP_UUID` means two different things.**
  - _Trigger_: drafting client correspondence that must go out as a specific send-as alias. Step 2.5 exists precisely to stop you acting on the wrong account, and it gave a confident wrong answer.
  - _Defect 1_: the disambiguation snippet read `list -n 1 --json | jq '.[0].to'` — the **recipient of the newest message**, not the mailbox owner. The newest item was an outgoing draft, so the `<token-id>` token reported an external correspondent's address when the mailbox is `you@example.com`. Anyone trusting it would have concluded they were authenticated as the counterparty.
  - _Fix 1_: replaced with `users/me/profile` → `.emailAddress`, which is authoritative, plus a `settings/sendAs` probe so aliases and the DEFAULT alias are known before `--from` is chosen. That default matters: on this account it is `you@company.example`, which correspondence policy forbids for client mail — so an omitted `--from` sends as the forbidden identity.
  - _Defect 2, NOT yet fixed_: `GMAIL_OP_UUID` is overloaded. A project's env may set it to the 1Password item **title** (e.g. `"<account>-gmail"`), while `gmail-access-token.sh` and the token cache key off the item **UUID** (`<token-id>.json`). Passing the title fails with `no token file`. Whether the compiled `gmail` CLI resolves titles via 1Password was **not** tested, because a wrong guess triggers a fresh OAuth browser consent. **Verify before "fixing" either side.**
  - _Evidence_: `users/me/profile` → `you@example.com`; `settings/sendAs` → `alias@example.com` `verificationStatus=accepted`, `you@company.example` `isDefault=true`. Draft `r6501695713107519416` created with an explicit `--from` and read back with the alias correct and no real-name token in the header.

- **2026-08-18 — the body guard does NOT cover `scripts/gmail-draft.ts`, and markdown reached a real draft through that hole.**
  - _Trigger_: an ad-hoc Gmail drafts-API write was correctly BLOCKED by `gmail-draft-guard.sh`, which redirected to `scripts/gmail-draft.ts`. That script accepts a markdown `--body` file and **is not covered by `pretooluse-gmail-body-guard.ts`**, which matches on `gmail draft` / `draft-update`. A client draft was authored through it with markdown and passed.
  - _Symptom_: the stored `text/plain` carried **11 literal `**bold**` runs and 2 literal `##` headings**, and the `text/html` part contained no `<b>`/`<strong>` — the CLI HTML-ESCAPES the body, it does not render markdown. The recipient would have seen raw asterisks and hashes. Caught only because the operator opened the draft in Gmail and looked at it.
  - _Fix_: rewrite via `draft-update` in plain prose. **Authoring rule applies to EVERY path into a draft, not just the guarded one**: one unbroken line per paragraph, no markdown, breaks only for list items and the sign-off.
  - _Open_: the guard should match `gmail-draft.ts` too, or that script should reject markdown itself. Until then, treat the guard's silence as no evidence — verify the stored body: `read <id> --json | jq -r '.body' | grep -cE '\*\*|^#{1,6} '` should return 0.
  - _Evidence_: draft `r4023096633097304797` (markdown, via `gmail-draft.ts`) vs its replacement `r6980772236558441151` (clean, via `draft-update`); the same-session proposal draft `r6501695713107519416` authored plain-prose scored 0/0.

- **2026-07-22 — a PreToolUse body guard now ENFORCES single-line paragraphs + plain prose.**
  - _Trigger_: despite the 2026-07-10 fix, vendor-outreach drafts were authored from markdown files **hard-wrapped at ~100 columns** and containing raw markdown. Because `toHtmlBody()` turns every authored newline into a `<br>`, each wrap became a literal break → the recipient saw a column of short, mid-sentence lines; and because the CLI HTML-escapes the body without rendering markdown, `**bold**`/backticks/`[text](url)`/headings/tables showed literally.
  - _Fix_: a PreToolUse guard (`itp-hooks` → `pretooluse-gmail-body-guard.ts`, detector SSoT `hooks/lib/gmail-body-detector.ts`) **denies** a `gmail draft`/`draft-update` whose inline `--body` or `--body-file` content contains mid-sentence prose line breaks (HARD-WRAP) or high-signal raw markdown (RAW MARKDOWN). Escape hatch `GMAIL-BODY-OK`. Spoke: `plugins/itp-hooks/docs/gmail-body-guard.md`.
  - _Authoring rule (unchanged, now enforced)_: write each **paragraph as ONE unbroken line** — long lines reflow in the reader's window; keep only intended breaks (list items, the `Best,`/name sign-off) on their own line. Do NOT pre-wrap the body at 72/80/100 columns, and send **plain prose** — do NOT paste raw markdown expecting it to render.
- **2026-07-10 — drafts hard-wrapped at recipient → switched to HTML (multipart/alternative).**
  - _Trigger_: sent drafts (a client vendor thread) showed short, fixed-width lines / looked chopped in Gmail. Original cause: `text/plain` with no wrapping guidance, so clients hard-wrap long paragraphs.
  - _First attempt (WRONG for Gmail) — `format=flowed`_: emitted RFC 3676 `format=flowed` with 72-col soft breaks. **Gmail does NOT reliably reflow format=flowed**, and the 72-col breaks are shown literally in Gmail's compose/draft view — so the drafts still looked wrapped/"truncated". Do not use format=flowed for Gmail-destined mail.
  - _Correct fix — HTML `multipart/alternative`_: `buildRawMessage` now sends `multipart/alternative` with a **text/plain** part (the body UNWRAPPED — long lines, no 72-col chopping) and a **text/html** part (`toHtmlBody()` + `escapeHtml()`). The HTML wraps the body in a `<div>` and turns ONLY the author's own newlines into `<br>` — running text carries no inserted breaks, so the browser reflows long paragraphs to the reader's window and never shows fixed short lines. List items / `Best,`\nname sign-offs keep their breaks via `<br>`. With attachments, the alternative body nests inside `multipart/mixed`.
  - _Evidence_: recreated draft (msg 19f4e01…) `read --json` plain part now has a 329-char single paragraph line (unwrapped — proving the new path ran); the HTML part reflows in Gmail. Rebuilt binary (`bun run build`), tsgo clean. NOTE: the `gmail` binary is compiled — a TS edit needs `bun run build`; drafts made before a fix must be recreated.
- **2026-05-31 — export silent failure + no attachment retrieval (client archival task).**
  - _Trigger_: archiving a 27-message vendor correspondence. `gmail export -o <path>` printed `"Exported N emails to <path>"` but wrote nothing (`exportEmails` returned the array, never wrote `outputPath`). Separately, the CLI surfaced no file attachments (only `inlineImages`), so 11 messages' attached PDFs (a vendor certification form, protocols) were silently dropped.
  - _Fix_: (1) `exportEmails` now `writeFile`s the JSON. (2) Added `extractAttachments` + `attachments[]` metadata in `formatMessage`, `saveAttachments()` in gmail-images.ts, `--save-attachments`/`--attachment-dir` flags, and an Attachments metadata block in `printEmails`. Documented the inline-image-vs-attachment split, the bulk thread-archival pipeline, the multi-account UUID→mailbox probe, and the zsh `while read` batch-loop gotcha.
  - _Evidence_: `export -q vendor-domain.com -o /tmp/x.json` now writes 3 emails with full bodies; `read <id> --attachment-dir` pulled a vendor certification form PDF (197,168 B, valid PDF 1.7, 3 pages). Rebuilt binary, `tsc --noEmit` clean.

## Post-Execution Reflection

After this skill completes, reflect before closing the task:

0. **Locate yourself.** — Find this SKILL.md's canonical path before editing.
1. **What failed?** — Fix the instruction that caused it.
2. **What worked better than expected?** — Promote to recommended practice.
3. **What drifted?** — Fix any script, reference, or dependency that no longer matches reality.
4. **Log it.** — Evolution-log entry with trigger, fix, and evidence.

Do NOT defer. The next invocation inherits whatever you leave behind.
