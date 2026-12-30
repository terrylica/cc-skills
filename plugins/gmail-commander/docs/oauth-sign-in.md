# The sign-in of the interactive CLI: token files, client, consent

> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

For an account with a sign-in file. An account with `sign_in_from` has none: [`vault-sign-in.md`](./vault-sign-in.md).

Two-layer token system for the CLI on a workstation:

```
Browser Auth (one-time, interactive)
  → Google issues: access_token (1h TTL) + refresh_token (7d TTL in Testing mode)
  → Saved to: ~/.claude/tools/gmail-tokens/<GMAIL_OP_UUID>.json

Silent refresh (automatic, no browser)
  → The CLI refreshes an expired access_token itself on the next call
  → An optional operator-local hourly refresher can keep the cached token warm
```

## Credential Cache (TCC Anti-Pattern Fix)

The CLI uses a **two-file** strategy so repeated calls never prompt:

| File                          | Contents                                 | Changes?                       |
| ----------------------------- | ---------------------------------------- | ------------------------------ |
| `<uuid>.json`                 | access_token, refresh_token, expiry_date | On every refresh               |
| `<uuid>.app-credentials.json` | client_id, client_secret                 | Never (static OAuth app creds) |

`client_id`/`client_secret` are fetched from 1Password **once** on first run and cached locally. Subsequent runs read only local files → no `op` subprocess → no TCC prompt.

**Without 1Password** (a Linux host has no 1Password desktop app): set `GMAIL_OAUTH_CLIENT_ID` + `GMAIL_OAUTH_CLIENT_SECRET`, or `GMAIL_OAUTH_CLIENT_FILE`, from whatever secret store the machine has. They are read before the cache and never written to disk, and `GMAIL_OP_UUID` then only names the token cache. The consent page opens with `xdg-open` in a Linux graphical session; over SSH the CLI prints the URL and the `ssh -L` port forward instead. Source: `scripts/gmail-cli/lib/credential-source.ts`; doc: [env-setup.md](../skills/gmail-access/references/env-setup.md#without-1password-for-example-on-linux).

**Consent only for a person at a terminal (2026-12-05).** With no saved token, `getAuthClient` opens a consent page only when stdin is a TTY or `GMAIL_ALLOW_BROWSER_CONSENT=1` is set; otherwise it exits 1, before any 1Password read, naming the account and the `gmail auth` command to run in Orca's floating terminal. A cache or 1Password item without a non-empty `client_id` and `client_secret` is never cached, returned or turned into a consent URL. Why: an agent looping over every token base hit two bases with a `{}` cache and opened two `Missing required parameter: client_id` pages in the owner's Chrome. The bot's subprocess calls are non-interactive and so never consent; the deployment mints its own tokens (`GmailAuth`).

To force a fresh 1Password lookup (e.g., after rotating OAuth app credentials):

```bash
rm ~/.claude/tools/gmail-tokens/<uuid>.app-credentials.json
```

## Diagnosing `invalid_grant`

When the refresh token expires, the CLI reports `invalid_grant`. Fix for the CLI: move the token file aside and re-consent via browser — see [gmail-access SKILL.md](../skills/gmail-access/SKILL.md#diagnosing-invalid_grant). The deployment holds its own refresh token; renewing that one is a runbook task in the private repository.
