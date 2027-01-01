# Environment variables

> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

Every variable that the CLI, the scripts and the bot read.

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
| `GMAIL_SENDER_RULES_FILE`      | every program that makes a draft | No       | A second file of [sender rules](./sender-rules.md) that counts beside `~/.claude/tools/mail-sender-rules.txt`; it has to exist |
| `DRAFT_CONFIRMATION_AGENT`     | `confirm-draft.ts`               | No       | Socket of the SSH agent with the owner's key, when it is not `SSH_AUTH_SOCK` |
| `GMAIL_ROUTES_FILE`            | every program                    | No       | A second routes file, for a deployment; it can choose the route and the daily limit, and what `~/.claude/tools/gmail-routes.json` closes stays closed |
| `TELEGRAM_BOT_TOKEN`           | `lib/bot-factory.ts`, formatting | Bot      | Telegram bot token                                                                                                 |
| `TELEGRAM_CHAT_ID`             | `lib/bot-factory.ts`, formatting | Bot      | The one authorized chat ID                                                                                         |
| `HAIKU_MODEL`                  | `lib/agent-router.ts`, commands  | Bot      | Claude model for triage and free-text routing                                                                      |
| `GMAIL_CLI_BIN`                | `lib/gmail-client.ts`            | No       | Path to the `gmail` launcher or `gmail-bin` (default: the marketplace path)                                        |
| `CLAUDE_BIN`                   | agent router, commands           | No       | Explicit `claude` executable for the Agent SDK                                                                     |
| `AGENT_TIMEOUT_MS`             | `lib/agent-router.ts`            | No       | Per-query timeout for free-text routing                                                                            |
| `AUDIT_DIR`                    | `bot.ts`, `lib/audit.ts`         | No       | NDJSON audit log directory                                                                                         |
| `BOT_STATE_FILE`               | `bot.ts`, `lib/state.ts`         | No       | Bot state file path                                                                                                |

In the deployment these are injected from its own secret store at deploy time. None of them belongs in a workstation env file on the bot's behalf.
