# Google's MCP server as a second route

From 1 February 2027 Google's [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) requires AI agents to reach Gmail through Google's MCP server or its `gwscli`. A tool that a Workspace administrator certifies for the internal-use exception is exempt. The owner decided on 2026-12-28: personal Gmail accounts use Google's MCP server inside this plugin, Workspace accounts stay on the direct route, and the commands stay the same.

## Choosing the route

`~/.claude/tools/gmail-routes.json` maps an account, by the name of its sign-in (`GMAIL_OP_UUID` or `--account`), to `direct` or `google-mcp`:

```json
{ "my-personal-account": "google-mcp" }
```

An account the file does not name keeps the direct route. A file that cannot be read or holds another value stops every program (exit 1). The programs never infer a route. The file names an account by letters, digits and `_ . @ + -` only, and never twice with other capitals. Another way to write an account that uses `google-mcp`, such as `./home`, `/home` or `HOME`, is refused, because it would reach the same sign-in without its route. An account the file does not name works as if there were no file, whatever its name. `GMAIL_ROUTES_FILE` names another file; a deployment that calls the CLI needs one too. `attribution-parse.ts --token-cmd` does not know whose token it has, so it asks for `--account` as soon as any account uses `google-mcp`.

An account on `google-mcp` needs a sign-in from an OAuth client marked "Use this client for an AI-powered agent"; Google answers any other with HTTP 401. The [personal setup page](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true) creates one. The scopes stay `gmail.readonly` and `gmail.compose`.

## How it fits

| File in `scripts/gmail-cli/lib/` | Job |
| --- | --- |
| `route.ts` | reads the setting |
| `google-mcp-client.ts` | one tool call, the day's count, the minute's limit |
| `mime.ts` | reads raw messages |
| `google-mcp.ts` | `McpMailbox`: a `ThreadSource` for the shared `threadVerdict`, the part of the Google client that the CLI uses, and the REST paths that the scripts use |

The private-address rules are not copied. `ThreadSource` has two optional steps for such a connection: `unseen` for headers it hides, and `unchanged` as the last look before a thread counts as clear. The direct route has neither. Exits 5, 6 and 7 mean the same on both routes.

## What the check does here

- `get_message` RAW gives the whole message, so its headers and text go through the shared rules. What is shown is the copy that was checked.
- **Complete, and the same at the end.** Drafts are listed before the thread is read, and the thread and the drafts are asked for once more at the end. The ids must be the same both times and `messageCount` must be exactly their number. So a message Google holds back shows, and so does one that arrives, or a draft that comes or goes, during the check. Any `omittedContent` anywhere in an answer leaves the thread unchecked.
- For the reply links to messages of the same run, one search per conversation looks for other copies of those messages, because a copy can have gone to a private address. A link with braces, parentheses or quotes in it cannot be searched for reliably, so it leaves the thread unchecked. One that Google does not find counts as not in the mailbox only when every message of the judged thread that answers it is at least `SEARCH_SAFE_DELAY_MS` old (one hour) by its `internalDate`, and the search finds the thread by it. A search names messages of the whole conversation, so a hit alone does not say which one is indexed; the age does, because the measured delay was 1.3 seconds. An answer in another thread or a draft proves nothing. A conversation whose messages are all older than an hour is shown. Otherwise the thread is unchecked.

### Messages with attachments: hidden until proved

Google refuses RAW for a message with attachments, inline images or an invitation, so most of its headers are hidden. One rule decides about them. It applies whenever a list is in force, also one that holds only addresses with a cut-off time or only a `no-ai-domain`, and whenever the message came. Such a message is cleared only when all of this holds:

1. The live check has proved that Google's **phrase search** finds an address in **every** header place the rules look at (`PLACES` in `google-mcp.ts`: From, To, Cc, Bcc, Reply-To, Sender, Return-Path, Delivered-To, the X-Original, X-Forwarded and Resent headers, and List-Id), in every written form that counts as the listed address: as written, as `owner+tag@`, and with dots at gmail.com. Where a tagged form is not proved, finding the address's whole domain can take its place, except at gmail.com.
2. The same phrase search finds this very message by an address that stands only in its headers.
3. It then finds no listed address in the thread, and, where the domain takes the place of a form, nothing at that domain.
4. It starts its thread, and its subject does not begin with "Re:" or the like. What a message answers is hidden as well, and no search tells it.

A hit always means private. `SEARCH_FINDS` holds what is proved. **It is empty today, so every conversation with an attachment, inline image or invitation is left out as "could not be checked" while a private-address list is in force.** The same goes for a draft with files, for which no search is proved at all.

**A gap that stays, once the search is proved:** a message with attachments that answers a private conversation under a new subject without "Re:", names no listed address anywhere and starts a thread of its own, looks like a new message. Google offers nothing that would show it.

File content is never fetched, so an address that stands only inside a file is found only if Google's phrase search finds it there.

### What the owner notices

| Rule | Effect, on an account that uses this route and while a private-address list is in force |
| --- | --- |
| answers with attachments | stay hidden even when the search is proved, because what they answer cannot be seen. Only a new message that starts its conversation can then be shown |
| attachments unproved | agents cannot show or answer a conversation with an attachment, inline image or invitation: exit 7, or a count in a list |
| drafts with files | `gmail drafts` leaves them out, and a conversation that holds one is not shown until the draft is sent or deleted |
| search delay | an answer younger than an hour whose older message is not in the mailbox is left out until the hour is over |
| drafts of an answer | when the draft names an older message that is not in the mailbox, its conversation is left out until the draft is sent or deleted |
| nothing may change during the check | a conversation in which mail or a draft arrives at that moment is left out; the next try shows it |
| domain instead of a tagged form, once proved | mail with attachments from or to anyone at a listed address's domain is left out |

## What this route cannot do

| Wanted | What happens |
| --- | --- |
| Download attachments or images | a message, before anything is read |
| Choose the sender, list aliases | the draft is made from the mailbox's own address, and the output says that the owner must choose the sender in Gmail |
| Delete a draft (`draft-delete`, `--prune`, `--prune-superseded`) | a message that names the drafts; the owner deletes them in Gmail |
| `gmail exists`, listing Spam, the mailbox's own address | a message |
| Change a draft (`draft-update`, `gmail-draft.ts --replace`) | a new draft is made and the old one is named, but not read or changed; the owner deletes it in Gmail. `gmail-draft.ts` ends with exit 3 while it is there |
| Confirm a reply draft's link to the message it answers | not proved; the output says after each reply whether it could be read back |
| Verify a draft's attachments | the output says that they were sent but not verified |

Google offers no way to change a draft only if nobody else has just changed it, so a draft is never changed in place. Google puts the answered message below the new text by itself, writes the reply headers itself, and drops display names from recipients. Nothing of a stored draft that involves a private address is printed. A search finds conversations and lists up to five messages of each.

## Limits

Google allows 5,000 requests a day per Cloud project and counts a search or a draft listing as 10. Every program adds to one count per account in `~/.claude/tools/gmail-mcp-usage/` before it asks, and stops at 4,900 with a sentence of its own. Looking at a thread again at the end costs one request, and the drafts ten, shared by the threads that end at the same time: a ten-message thread counts 42. When an older message is not in the mailbox, each message that answers it costs a search of 10 more. Two accounts that share a Cloud project share Google's limit but not this count. Within a run, requests wait for Google's per-minute limit.

## The live check

It must pass before any account is switched. It works on made-up mail that it stores itself, also in a mailbox that holds other mail, and moves that to Trash at the end:

```bash
cd plugins/gmail-commander/scripts/testing
bun test-mailbox-sign-in.ts --client <downloaded.json> --mailbox <address> -- bun google-mcp-live-check.ts --mailbox <address>
```

It stores one message with an attachment for each header place and each written form, and prints a table of what the phrase search finds. It also measures how long new mail stays unknown to the search and compares that with `SEARCH_SAFE_DELAY_MS`, and it says whether a search names only the messages it found, and whether `internalDate` is there. It ends with exit 0 only when everything is proved, with exit 1 and a list when something is not. The line `SEARCH_FINDS as proved` is what may be copied into `google-mcp.ts`, in a pull request of its own with the output as evidence. It moves only the exact messages it stored to Trash. It makes, lists and reads no draft, because Google does not name the message behind a new one. So two things rest on the live run of 28 December and are not measured again: that a stored reply draft's link could not be confirmed, and that drafts are in `messageCount`. If the second were wrong, conversations with a draft would stay hidden.

### Result of 28 December 2026

Run at `38e0ddd6` with 57 stored messages and 207 counted requests; exit 1, because not everything is proved. Everything was cleaned up, and all five verdicts of the route were as expected.

| Header | Phrase search: as written, `owner+tag@`, by domain | Phrase search: dots at gmail.com |
| --- | --- | --- |
| From, To, Cc, Bcc | found | found |
| Reply-To, X-Original-Sender, List-Id | found | not found |
| Delivered-To | not found; the operators find it as written and as `owner+tag@` | not found, not by the operators either |
| Sender, Return-Path, X-Original-To, X-Gm-Original-To, X-Forwarded-To, X-Forwarded-For, X-Original-From, Resent-From, Resent-To, Resent-Cc, Resent-Sender | not found | not found |

- Search delay: 0.8 seconds by subject, 0.5 seconds more until a phrase found the addresses.
- A search for one of a conversation's two messages names not only that one (`namesHitsOnly` is false).
- A search for a Message-ID that stands in References finds nothing, as a phrase or with `header:`. So no search tells what a message answers.
- `internalDate` is there. RAW of a message with an attachment is refused without a reason.

`SEARCH_FINDS` stays empty: eleven header places are not found in any form, and Delivered-To not by a phrase.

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
