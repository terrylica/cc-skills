---
name: setup
description: Gmail Commander setup wizard - Gmail OAuth via a 1Password item, build the Gmail CLI from its lockfile, verify access. The Telegram bot and digest are deployed elsewhere and are not installed here.
allowed-tools: Bash, Read, Write, AskUserQuestion, Edit
disable-model-invocation: false
---

# Gmail Commander Setup

Set up interactive Gmail access on this machine: find the OAuth credentials in 1Password, build the Gmail CLI, and prove it can read the intended mailbox.

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

## Scope — what this wizard does NOT do

The interactive Telegram bot and the scheduled digest run unattended in a **private Restate deployment on an always-on Mac mini**, not on a workstation. This wizard installs no launchd jobs, launcher scripts or daemon env files, and it must not: the laptop jobs were retired on 2026-09-24, and a second bot poller on the same token breaks the deployed one. Provisioning the deployment (bot token, chat ID, Gmail refresh token, model settings) is done through its own repository's runbook. What the deployment needs from this plugin is listed in the [plugin CLAUDE.md](../../CLAUDE.md#the-contract-the-deployment-depends-on).

## Prerequisites Check

```bash
command -v op && echo "OK 1Password CLI" || echo "MISSING: 1Password CLI (macOS: brew install 1password-cli; Linux: 1Password's package repository)"
command -v proto && echo "OK proto" || echo "MISSING: proto (https://moonrepo.dev/docs/proto/install)"
command -v bun && echo "OK bun" || echo "MISSING: proto install bun"
```

On Linux there is no 1Password desktop app, so `op` works only with `OP_SERVICE_ACCOUNT_TOKEN`. Without 1Password at all, skip Phase 1's item discovery and supply the OAuth client through `GMAIL_OAUTH_CLIENT_ID` + `GMAIL_OAUTH_CLIENT_SECRET` or `GMAIL_OAUTH_CLIENT_FILE`, with `GMAIL_OP_UUID` set to any stable name for the account: [env-setup.md § Without 1Password](../gmail-access/references/env-setup.md#without-1password-for-example-on-linux).

## Phase 1: Gmail OAuth Setup

### Step 1: Check if already configured

```bash
echo "GMAIL_OP_UUID: ${GMAIL_OP_UUID:-NOT_SET}"
```

If already set, use AskUserQuestion to ask if user wants to reconfigure.

### Step 2: Discover 1Password items

```bash
op item list --vault Employee --format json | jq -r '.[] | select(.title | test("gmail|oauth"; "i")) | "\(.id)\t\(.title)"'
```

### Step 3: Present options

Use AskUserQuestion with discovered items or guide new credential creation.

### Step 4: Supply the UUID

Use the item **UUID**, not its title — the token cache is keyed by UUID. Pass it per command (`GMAIL_OP_UUID=<selected-uuid> gmail list -n 1`) or `export GMAIL_OP_UUID=<selected-uuid>` in the current shell. Per-command is safest when different projects use different mailboxes. See [env-setup.md](../gmail-access/references/env-setup.md).

## Phase 2 (optional): Build the compiled binary

Nothing needs building. The entry point `scripts/gmail-cli/gmail` is a tracked launcher that runs `bun cli.ts` when no compiled binary is present, so the CLI works straight after every install and update. Building `gmail-bin` beside it only lowers memory: 13 to 14 MB footprint against 16 to 18 MB for `bun cli.ts` (measured with `footprint`, 2026-12-07). Each plugin update installs a new version directory without it, and the launcher ignores a binary older than the sources, so it never runs stale code:

```bash
cd "$(cc-plugin-root gmail-commander)/scripts/gmail-cli" && bun run build   # writes gmail-bin
```

## Phase 3: Verification

```bash
GMAIL_CLI="$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail"
"$GMAIL_CLI" list -n 1 2>&1 | head -5
```

The first run needs Google OAuth consent, which the CLI gives only to an interactive terminal. From an agent's shell it exits 1 and prints the command to run in Orca's floating terminal instead:

```bash
"$(cc-plugin-root orca-tools)/skills/floating-terminal/scripts/orca-float" run --title "Gmail consent" -- env GMAIL_OP_UUID="$GMAIL_OP_UUID" "$GMAIL_CLI" auth
```

Sign in with the account that the chosen 1Password item belongs to, then confirm with the user that the reported address is the intended mailbox.

## Success Criteria

1. `GMAIL_OP_UUID` resolves to a 1Password item UUID (in the shell or on the command line), or, without 1Password, names the account while `GMAIL_OAUTH_CLIENT_*` supplies the client
2. `scripts/gmail-cli/gmail` runs: it is the tracked launcher, present in every install. It runs the compiled `gmail-bin` when that is built and current, otherwise `bun cli.ts` (`@googleapis/gmail` is vendored in `vendor/`, so neither needs an install). Building is optional and saves about 4 MB per run
3. `gmail list -n 1` returns a message from the intended mailbox
4. No `gmail-commander` background job exists locally: on macOS `launchctl list | grep -F gmail-commander` prints nothing; on Linux `systemctl --user list-units --all | grep -F gmail-commander` prints nothing

## No OAuth Credentials?

Direct user to: [gmail-api-setup.md](../gmail-access/references/gmail-api-setup.md)

---

## Post-Execution Reflection

After this skill completes, reflect before closing the task:

0. **Locate yourself.** — Find this SKILL.md's canonical path (Glob for this skill's name) before editing. All corrections target THIS file and its sibling references/ — never other documentation.
1. **What failed?** — Fix the instruction that caused it. If it could recur, add it as an anti-pattern.
2. **What worked better than expected?** — Promote it to recommended practice. Document why.
3. **What drifted?** — Any script, reference, or external dependency that no longer matches reality gets fixed now.
4. **Log it.** — Every change gets an evolution-log entry with trigger, fix, and evidence.

Do NOT defer. The next invocation inherits whatever you leave behind.
