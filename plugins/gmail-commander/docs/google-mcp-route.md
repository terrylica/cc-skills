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

- `get_message` RAW gives the whole message, so its headers and text go through the shared rules.
- **Only what was judged is shown.** A message or draft is read once in a run, from one answer that holds its content and its ids together, and is frozen. The check judges these objects, and when it ends in `clear` every command prints, exports and answers from them alone. After the verdict nothing is asked for again. A draft whose own message id or thread is not the one that the Drafts folder names leaves the thread unchecked.
- **Complete, and the same at the end.** Drafts are listed before the thread is read, and the thread and the drafts are asked for once more at the end. The ids must be the same both times and `messageCount` must be exactly their number. So a message that Google holds back is noticed, and so is one that arrives, or a draft that comes or goes, during the check. Any `omittedContent` anywhere in an answer leaves the thread unchecked.
- A reply link to a message of the judged thread itself needs no search: that mail is judged there, in the open. Any other Message-ID is searched for by itself, once in a run and at most 50 for a thread. This includes the id of a message whose headers Google hides. A link with braces, parentheses or quotes in it cannot be searched for reliably, so it leaves the thread unchecked. One that Google does not find counts as not in the mailbox only when every message of the judged thread that answers it is at least `SEARCH_SAFE_DELAY_MS` old (one hour) by its `internalDate`, and the search finds the thread by the youngest of them. A search names messages of the whole conversation, so a hit alone does not say which one is indexed; the age does, because the measured delay was 1.3 seconds. An answer in another thread or a draft proves nothing. A conversation whose messages are all older than an hour is shown. Otherwise the thread is unchecked.

### Messages with attachments: new ones are shown, older ones stay hidden

Google refuses RAW for a message with attachments, inline images or an invitation, so most of its headers are hidden, and its search does not find an address in most of them (measured, see below). The owner decided on 2026-12-28: "New ones after every possible check; older ones stay hidden". So a thread that holds such a message is shown only when all of this holds. Otherwise it "could not be checked".

1. Every address on the private-address list has a cut-off time. A list that holds only `no-ai-domain` lines passes too, and then no date is asked for, on purpose: without an address there is nothing to compare it with.
2. Every received or sent message of the thread came later than the latest cut-off, by its `internalDate` and in whole seconds: the second of the cut-off itself is not later. A date that is missing or cannot be read hides the thread. Then no listed address can apply to these messages. A draft without a file is not asked for a date, which Google's schema does not give: it is read whole, so the shared rules judge it directly, and a listed address in it counts as from before its cut-off.
3. All that is visible passes the shared rules: sender, recipients, subject, text and the reply links of the other messages. A conversation that such a link leads to must pass the same rule.
4. No message whose headers are hidden says NO AI in its subject, and no message of the thread holds the reply line, while a `no-ai-domain` is listed. A hidden header could name the company, so this counts even when no company address is visible.

A draft that holds a file, or held one at any time in the run, always "could not be checked", whatever the list: Google names neither its files nor its time.

Limits that stay:

- **What such a message answers is not known.** One that answers a private conversation from before the cut-off is shown, "Re:" included. The owner accepted this gap.
- **The company's address in a hidden header alone** is not seen. It matters only for NO AI and the reply line, and point 4 hides the thread then.
- **A second copy of a mail that the thread itself holds** is not looked for. It would matter only when that copy, in another conversation, is private because it was delivered to a private address. The same mail stands in the open here.
- **A second old copy of a reply that the search does not know**, more than an hour after it arrived, is not noticed. The measured delay is 1.3 seconds, and the age is the evidence.
- **File content is never fetched**, so NO AI, the reply line or an address that stands only inside a file, or in a message attached as a file, is not seen. The output names the files at most.

### What the owner notices

| Rule | Effect, on an account that uses this route and while a private-address list is in force |
| --- | --- |
| an address without a cut-off is listed | agents cannot show or answer any conversation with an attachment, inline image or invitation: exit 7, or a count in a list |
| one message from before the latest cut-off | a conversation with an attachment stays hidden for good, also when the attachment is new |
| NO AI or the reply line beside hidden headers | the conversation is left out although no company address is visible |
| drafts with files | `gmail drafts` leaves them out, and a conversation that holds one is hidden |
| drafts of an answer | when the draft names an older message that is not in the mailbox, its conversation is left out until the draft is sent or deleted |
| search delay | an answer younger than an hour whose older message is not in the mailbox is left out until the hour is over |
| nothing may change during the check | a conversation in which mail or a draft arrives at that moment is left out; the next try shows it |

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

Google offers no way to change a draft only if nobody else has just changed it, so a draft is never changed in place. Google puts the answered message below the new text by itself, writes the reply headers itself, and drops display names from recipients. Every new draft is read back, and the output says in fixed words whether its recipients, subject and whole text are as asked; what Google puts below the text of a reply is not checked, and the output says so. Nothing that was read back is repeated, no address, subject or id, because somebody can change the draft at the same moment. A search finds conversations and lists up to five messages of each.

## Limits

Google allows 5,000 requests a day per Cloud project and counts a search or a draft listing as 10. Every program adds to one count per account in `~/.claude/tools/gmail-mcp-usage/` before it asks, and stops at 4,900 with a sentence of its own. Looking at a thread again at the end costs one request, and the drafts ten, shared by the threads that end at the same time. Measured against the fake server, with 0.2 to 0.5 seconds for each answer:

| Conversations | Counted requests | Time |
| --- | --- | --- |
| one of ten messages | 32 | 2.4 s |
| one of ten messages, the first not in the mailbox | 52 | 2.8 s |
| a list of ten, three messages each | 120 | 4 s |
| a list of ten, ten messages each | about 180 | 7 s |
| a list of ten, three messages each, the first missing in all | 220 | 62 s, because it waits for the minute's limit |

Two accounts that share a Cloud project share Google's limit but not this count. Within a run, requests wait for Google's per-minute limit.

## What was measured

A live check with made-up mail on a test mailbox, run on 2026-12-28 at `38e0ddd6` with 57 stored messages, one with an attachment for each header and each written form. Its program is in that commit under `scripts/testing/`; it has done its work and is not kept.

| Header | Phrase search: as written, `owner+tag@`, by domain | Phrase search: dots at gmail.com |
| --- | --- | --- |
| From, To, Cc, Bcc | found | found |
| Reply-To, X-Original-Sender, List-Id | found | not found |
| Delivered-To | not found; the operators find it as written and as `owner+tag@` | not found, not by the operators either |
| Sender, Return-Path, X-Original-To, X-Gm-Original-To, X-Forwarded-To, X-Forwarded-For, X-Original-From, Resent-From, Resent-To, Resent-Cc, Resent-Sender | not found | not found |

- So the search cannot answer for the headers that Google hides, and the route does not ask it to. It is used for reply links alone.
- New mail was found after 0.8 seconds by subject and 0.5 seconds later by an address in its headers. The route waits an hour.
- A search for one of a conversation's two messages names not only that one.
- A search for a Message-ID that stands in References finds nothing, as a phrase or with `header:`.
- `internalDate` is there on messages. Google's schema gives drafts none, and no list of files either.
- RAW of a message with an attachment is refused without a reason.
- From an earlier run on the same day: drafts are in `messageCount`, and a stored reply draft's link to the message it answers could not be confirmed. If the first were wrong, conversations with a draft would stay hidden.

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
| **Trial:** the folder `trials/google-mcp/`, which was never committed | this route |

If the internal-use exception is ever not granted for the Workspace accounts, they move too, and then the whole direct route goes: `clientThreadSource`, `restThreadSource`, `vendor/googleapis-gmail.js`, the REST part of `gmail-draft.ts`, `gmail-images.ts` and the `exists` probe.
