# Google's MCP server as a second route

From 1 February 2027 Google's [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) requires AI agents to reach Gmail through Google's MCP server or its `gwscli`. A tool that a Workspace administrator certifies for the internal-use exception is exempt. The owner decided on 2026-12-28: personal Gmail accounts use Google's MCP server inside this plugin, Workspace accounts stay on the direct route, and the commands stay the same.

## Choosing the route

`~/.claude/tools/gmail-routes.json` maps an account, by the name of its sign-in (`GMAIL_OP_UUID` or `--account`), to `direct` or `google-mcp`:

```json
{ "my-personal-account": "google-mcp" }
```

An account the file does not name keeps the direct route. A file that cannot be read or holds another value stops every program (exit 1). The programs never infer a route. `GMAIL_ROUTES_FILE` names another file; a deployment that calls the CLI needs one too. `attribution-parse.ts --token-cmd` does not know whose token it has, so it asks for `--account` as soon as any account uses `google-mcp`.

An account on `google-mcp` needs a sign-in from an OAuth client marked "Use this client for an AI-powered agent"; Google answers any other with HTTP 401. The [personal setup page](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true) creates one. The scopes stay `gmail.readonly` and `gmail.compose`.

## How it fits

| File in `scripts/gmail-cli/lib/` | Job |
| --- | --- |
| `route.ts` | reads the setting |
| `google-mcp-client.ts` | one tool call, the day's count, the minute's limit |
| `mime.ts` | reads raw messages |
| `google-mcp.ts` | `McpMailbox`: a `ThreadSource` for the shared `threadVerdict`, the part of the Google client that the CLI uses, and the REST paths that the scripts use |

The private-address rules are not copied. `ThreadSource` has one optional step, `unseen`, for a connection that hides headers. Exits 5, 6 and 7 mean the same on both routes.

## What the check does here

- `get_message` RAW gives the whole message, so its headers and text go through the shared rules. What is shown is the copy that was checked.
- `messageCount` must match what Google returned, drafts included. Otherwise the thread could not be checked.
- A reply link to a message of the same run needs no search. One that Google does not find counts as not in the mailbox, unless Google reports omitted content.

Google refuses RAW for a message with attachments, inline images or an invitation. Sender, recipients, subject and text are then still checked by the shared rules, and Google's search answers for the rest:

1. The message must be found by its sender's domain in the days around it.
2. No listed address may be found in those days in `from`, `to`, `cc`, `bcc`, `deliveredto`, `list` or as a phrase. A hit in the thread means private. An address with a cut-off is left out only when the message is known to have arrived after it.
3. `owner+tag@` and dots at gmail.com count as the same address in the shared rules. Whether the search finds them is not proved yet (`SEARCH_FINDS` in `google-mcp.ts`). Until then a thread is unchecked when anything in it was delivered to the listed address's domain, **and every thread with attachments is unchecked when the list holds a gmail.com address**.
4. The reply links of such a message are hidden. When it starts its thread and its subject begins with "Re:" or the like, the thread is unchecked.

**A gap that stays:** a message with attachments that answers a private conversation under a new subject without "Re:", and names no listed address anywhere, looks like a new message. Google offers nothing that would show it.

**Headers without a search operator:** an address that stands only in `Reply-To`, `Sender`, `Return-Path` or a forwarding header such as `X-Forwarded-To` of such a message is found only if the phrase search covers headers. The live check asks that.

File content is never fetched, so an address that stands only inside a file is found only if Google's phrase search finds it there.

## What this route cannot do

| Wanted | What happens |
| --- | --- |
| Download attachments or images | a message, before anything is read |
| Choose the sender, list aliases | the draft is made from the mailbox's own address, and the output says that the owner must choose the sender in Gmail |
| Delete a draft (`draft-delete`, `--prune`, `--prune-superseded`) | a message that names the drafts; the owner deletes them in Gmail |
| `gmail exists`, listing Spam, the mailbox's own address | a message |
| Verify a draft's attachments | the output says that they were sent but not verified |

`draft-update` and `gmail-draft.ts --replace` change the draft in place. Google puts the answered message below the new text by itself, writes the reply headers itself, and drops display names from recipients. An update keeps the old Cc when the new content names none, and the output then says so. The output says whether the reply link could be read back. A search finds conversations and lists up to five messages of each.

## Limits

Google allows 5,000 requests a day per Cloud project and counts a search or a draft listing as 10. Every program adds to one count per account in `~/.claude/tools/gmail-mcp-usage/` and stops at 4,900 with a sentence of its own. Two accounts that share a Cloud project share Google's limit but not this count. Within a run, requests wait for Google's per-minute limit.

## The live check

It must pass before any account is switched. It works on made-up mail that it stores itself, also in a mailbox that holds other mail, and moves that to Trash at the end:

```bash
cd plugins/gmail-commander/scripts/testing
bun test-mailbox-sign-in.ts --client <downloaded.json> --mailbox <address> -- bun google-mcp-live-check.ts --mailbox <address>
```

It answers what offline tests cannot: which search operators find an address in a stored message with an attachment, and in which written form; whether `deliveredto` and `list` match by domain; whether the phrase finds an address in a header without an operator; how long a new message stays unknown to the search; whether drafts are in `messageCount`; whether `internalDate` is there; and whether a stored reply draft names the message it answers. Its last lines say which `SEARCH_FINDS` value may be set to true. Changing one is a pull request of its own, with the output as evidence.

## What to remove once the personal accounts are switched

Workspace accounts keep the direct route, so its code stays. What goes is everything that only served personal accounts on it:

| What | Replaced by |
| --- | --- |
| **Sign-ins:** each personal account's old token and `*.app-credentials.json` in the token folder, and its old OAuth client in Google Cloud | a sign-in from a client marked for an AI-powered agent |
| **Settings:** personal token commands passed to `attribution-parse.ts --token-cmd` | `--account` |
| **Settings:** any hourly refresher, digest or bot deployment that reads a personal account through `restThreadSource` or the REST API | the CLI with a routes file, or `openMcpMailbox` |
| **Functions:** `attribution-parse.ts --token-cmd` with its own `fetch`, once no caller is left | `connect()` in `gmail-draft.ts` |
| **Functions:** `anyGoogleMcp()` in `route.ts`, which exists only for `--token-cmd` | nothing |
| **Functions:** `privateThreads()` in `private-addresses.ts`, once the outside digest uses `screenThreads` | `screenThreads()` |
| **Documents:** the consumer-account and "Testing" mode parts of `skills/gmail-access/references/gmail-api-setup.md`, and the personal examples in `skills/gmail-access/references/env-setup.md` and `skills/gmail-access/SKILL.md` | the section "Choosing the route" above |
| **Trial:** the folder `trials/google-mcp/`, which was never committed | this route and its live check |
| **Live check:** `scripts/testing/google-mcp-live-check.ts`, `own-mail-gate.ts` and `test-mailbox-sign-in.ts` with their test, once `SEARCH_FINDS` is settled | nothing |

If the internal-use exception is ever not granted for the Workspace accounts, they move too, and then the whole direct route goes: `clientThreadSource`, `restThreadSource`, `vendor/googleapis-gmail.js`, the REST part of `gmail-draft.ts`, `gmail-images.ts` and the `exists` probe.
