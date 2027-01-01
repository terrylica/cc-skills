# Google's MCP server as a second route

From 1 February 2027 Google's [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) requires AI agents to reach Gmail through Google's MCP server or its `gwscli`. This holds for personal and for Workspace accounts. The owner decided on 2026-12-28 that both kinds move to Google's MCP server inside this plugin, one account after the other, each with a test on made-up mail first. An account that has not moved yet is still on the direct route. The commands stay the same. The terms also know an exception for internal use, which a Workspace administrator has to certify; it is not used here, and nobody certifies it.

## Choosing the route

`~/.claude/tools/gmail-routes.json` maps an account, by the name of its sign-in (`GMAIL_OP_UUID` or `--account`), to `direct` or `google-mcp`:

```json
{ "my-personal-account": "google-mcp" }
```

An account the file does not name keeps the direct route. A file that cannot be read or holds another value stops every program (exit 1). The programs never infer a route. The file names an account by letters, digits and `_ . @ + -` only, and never twice with other capitals. Another way to write an account that uses `google-mcp`, such as `./home`, `/home` or `HOME`, is refused, because it would reach the same sign-in without its route. An account the file does not name works as if there were no file, whatever its name. `GMAIL_ROUTES_FILE` names a second file, for a deployment. An account that it names takes its route and daily limit from there; the closed labels of the standard file still count, and so does what the standard file says the mailbox is. `attribution-parse.ts --token-cmd` does not know whose token it has, so it asks for `--account` as soon as any account uses `google-mcp`.

An account on `google-mcp` can carry the limit that Google allows its Cloud project a day. Without it the limit is 5,000, Google's Standard Tier:

```json
{ "my-personal-account": { "route": "google-mcp", "requests_a_day": 50000 } }
```

The number is Google's limit, a whole number from 1,000 up; the programs stop 2 % below it. It changes nothing at Google: set it only after the project has the higher limit. **Condition: one Google Cloud project for each mailbox.** Google counts for each project, the programs count for each account, so two mailboxes in one project would share a limit that neither count sees. A version before this one refuses a file with such an entry, for all accounts, so update every machine first.

Every account on `google-mcp` says what kind of mailbox it is, `personal` or `workspace`, because Google can leave out mail of a Workspace account without a sign of it (see "Partial results"):

```json
{
  "my-personal-account": { "route": "google-mcp", "mailbox": "personal" },
  "my-work-account": { "route": "google-mcp", "mailbox": "workspace" }
}
```

An account that does not say it, the plain form `"google-mcp"` included, counts as one where that can happen: its lists end with exit 8 and a line that names the setting. The programs cannot find it out by themselves. Google's connection does not say which mailbox it is, and the proof in Google's sign-in, the `hd` claim of an ID token, needs the further right `openid`, which our sign-in does not ask for. Versions that do not know this setting refuse a file with such an entry, so update every machine first.

Either route can also carry `closed_labels`, the names of labels that close a conversation: [closed-labels.md](./closed-labels.md).

An account on `google-mcp` needs a sign-in from an OAuth client marked "Use this client for an AI-powered agent"; Google answers any other with HTTP 401. The [personal setup page](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true) creates one; the person opens it in their normal browser and presses the buttons, never an agent. The scopes stay `gmail.readonly` and `gmail.compose`.

## How it fits

| File in `scripts/gmail-cli/lib/` | Job |
| --- | --- |
| `route.ts` | reads the setting |
| `closed-labels.ts` | what the labels in an answer mean, for accounts with `closed_labels` |
| `google-mcp-client.ts` | one tool call, the day's count, the minute's limit |
| `mime.ts` | reads raw messages |
| `verdict-store.ts`, `rules-version.ts` | what earlier checks found, and for which version of the rules |
| `google-mcp.ts` | `McpMailbox`: a `ThreadSource` for the shared `threadVerdict`, the part of the Google client that the CLI uses, and the REST paths that the scripts use |

The private-address rules are not copied. `ThreadSource` has optional steps for such a connection: `unseen` for headers it hides, and `unchanged` as the last look before a thread counts as clear; `again` gives what the one fresh check after a change asks. The direct route has none of them. Exits 5, 6 and 7 mean the same on both routes.

## What the check does here

- `get_message` RAW gives the whole message, so its headers and text go through the shared rules. A listed address without a cut-off is looked for in every header that comes with the text, also in one such as List-Unsubscribe that no rule names. Every snippet that Google sends for a message in a run, the one of the last look too, is checked beside the text; what is shown is the plugin's.
- **Only what was judged is shown.** A message or draft is read once in a run, from one answer that holds its content and its ids together, and is frozen. The check judges these objects, and when it ends in `clear` every command prints, exports and answers from them alone. After the verdict nothing is asked for again. A draft whose own message id or thread is not the one that the Drafts folder names leaves the thread unchecked.
- **Complete, and the same at the end.** Google leaves drafts out of a thread and counts them in `messageCount`. So a count that equals the messages returned says that there is no draft and that Google held no message back. Only when the count is higher are the drafts listed, and then `messageCount` must be exactly the number of messages and drafts. Any `omittedContent` anywhere in an answer that is used leaves the thread unchecked.
- **One last look** (`#lastLook`), the same for a full check and for a stored verdict. After the last other request for a conversation, everything its verdict rests on is seen once more: the conversation itself and all that its links lead to. Each must hold the same message ids and the same number as when it passed. **What a conversation holds comes from `get_thread` only.** A search can lag behind, so it only names conversations to look at and says whether a Message-ID is known; its message lists and counts decide nothing. A difference leads to one fresh check that knows nothing of the first, and a second difference leaves the thread unchecked. A change after the last look is not seen, and nothing of it is shown.
- A reply link to a message of the judged thread itself needs no search: that mail is judged there, in the open. Any other Message-ID is searched for, at most 50 for a thread: together with those of the other conversations of the run (see "One search for many links"), or alone. This includes the id of a message whose headers Google hides. A link with braces, parentheses or quotes in it cannot be searched for reliably, so it leaves the thread unchecked. One that Google does not find counts as not in the mailbox only when every message of the judged thread that answers it is at least `SEARCH_SAFE_DELAY_MS` old (one hour) by its `internalDate`, and the search finds the thread by the youngest of them. A search names messages of the whole conversation, so a hit alone does not say which one is indexed; the age does, because the measured delay was 1.3 seconds. An answer in another thread or a draft proves nothing. A conversation whose messages are all older than an hour is shown. Otherwise the thread is unchecked.

### One search for many links

`rfc822msgid:a OR rfc822msgid:b ...` asks for up to 20 Message-IDs at once. The search waits until no other answer is awaited, so that it serves as many conversations as possible, and the last looks wait for it, so that conversations which rest on the same one share its look. For this all conversations of a list are checked at the same time; the client still sends at most 8 requests at once.

- Each conversation adds its youngest answer as a **control**, under the same condition of age as above. The controls stand last, so a search that Google cuts off is noticed. A conversation that was not found, or that could have been found through another one's Message-ID, is looked up alone, as before.
- The search does not say which Message-ID led where. So a verdict rests on every conversation it finds, also on one that asks itself. Each is read, unless a stored verdict says what it held when it passed, and the last look must then find exactly that. If one is private, each Message-ID is searched for alone, so that no other conversation is hidden for it.
- A Message-ID with other signs than letters, digits and `. _ + = $ % / -` goes alone. A conversation that hides one of its own Message-IDs gets a search of its own.
- **Limit:** a Message-ID in the middle that Google ignored, while it reads those around it, would not be noticed. In the live run Google read every position.

### Verdicts of earlier runs

`~/.claude/tools/gmail-mcp-verdicts/` holds one file for each account, named by a hash of the account's name. It keeps what a full check found, for at most 30 days from that check, by the clock at the moment of use; an entry from a day still to come does not count either. It holds Gmail's opaque ids, the words `hidden`, `unseen` and `gone`, and days, never an address, subject, text or Message-ID. The mode is 0600 and the folder has its own `.gitignore`. It also has a `CACHEDIR.TAG` ([the standard signature](https://bford.info/cachedir/)), written whenever the folder is made or used without a valid one, so that backup programs which know it leave the folder out: `restic backup --exclude-caches`. A program that does not know the tag needs the folder on its own list of exclusions. The whole file counts only for exactly the same private-address list and the same version of the rules; a file that is missing, damaged or for something else counts as empty. Then the next run costs as much as a first one, and nothing else happens.

**A stored `clear`** saves the full check of a conversation without a draft when all of this holds now:

1. It holds exactly the messages of that check and no draft, by the `get_thread` of the last look. Google never changes a received message under its id, and an edited draft gets a new one, so the ids are enough. `historyId` is not used: it changes whenever a mail is read or labelled.
2. The conversations its reply links lead to are the same, by the last look described above.
3. Its reply links are searched for again, all of a run in one search, because the mail they name can arrive late. For that, the message that holds them is read again. When it has such links, all its messages must be an hour old by the clock of now, as in a full check.
4. Everything that is shown comes from that same answer and passes every rule that needs no request. **The stored verdict stands only for the headers this answer does not show, and for the links.** A message that is read by its id is read whole.

Anything else means a full check; after a change during the check it is the one fresh check. A `clear` that did not find a mail it answers (`gone`) counts only until the end of its day (UTC), because that mail can lie in Spam. Asking in full in every run would cost 5 to 30 requests more for a list (70 instead of 40 for ten such conversations) and would find nothing that point 3 does not find. **A stored `hidden`** is used for lists only, to leave a private conversation out without asking, and `unseen` does the same for one with a file below mail from before a cut-off, which makes the list incomplete. Both last. One that holds a draft, or leads to one, is checked each time, because the draft can be the reason and goes away. The list says "an earlier check hid the conversation" for `hidden`, and for `unseen` the same sentence about files as on the first run; reading one of its messages checks in full and says why. A failure is never stored.

**An entry counts 30 days from the check that wrote it, never from its last use.** Using a stored verdict does not write it anew; only a new full check does.

**When a sign-in is removed for good, its store file is deleted the same day.** The file name is the start of a hash of the account's name: `rm ~/.claude/tools/gmail-mcp-verdicts/$(printf %s '<account>' | shasum -a 256 | cut -c1-32).json`. To delete the whole folder is safe too; the next runs only cost more requests.

`RULES_VERSION` is a hash over the files that hold the rules. A test fails when one of them changed and the version did not, so a stored verdict never outlives the rule that made it.

Limits: a fault in a rule stays in the stored verdicts until the rule file changes. Whoever can write the file can write "clear" into it, as they could edit the private-address list itself. A conversation whose private mail was deleted stays out of lists until the 30 days are over.

### Messages with attachments: new ones are shown, older ones stay hidden

Google refuses RAW for a message with attachments, inline images or an invitation, so most of its headers are hidden, and its search does not find an address in most of them (measured, see below). The owner decided on 2026-12-28: "New ones after every possible check; older ones stay hidden". So a thread that holds such a message is shown only when all of this holds. Otherwise it "could not be checked".

1. Every address on the private-address list has a cut-off time, or stands on a `visible-address` line (below). A list that holds only `no-ai-domain` lines passes too, and then no date is asked for, on purpose: without an address there is nothing to compare it with.
2. Every received or sent message of the thread came later than the latest cut-off, by its `internalDate` and in whole seconds: the second of the cut-off itself is not later. A date that is missing or cannot be read hides the thread. Then no listed address can apply to these messages. A draft without a file is not asked for a date, which Google's schema does not give: it is read whole, so the shared rules judge it directly, and a listed address in it counts as from before its cut-off.
3. All that is visible passes the shared rules: sender, recipients, subject, text and the reply links of the other messages. A conversation that such a link leads to must pass the same rule.
4. No message whose headers are hidden says NO AI in its subject, and no message of the thread holds the reply line, while a `no-ai-domain` is listed. A hidden header could name the company, so this counts even when no company address is visible.

A draft that holds a file, or held one at any time in the run, always "could not be checked" while the list holds an ordinary address, with or without a cut-off, or a `no-ai-domain`: Google names neither its files nor its time.

**An address that counts only where it can be seen.** A line `visible-address owner@example.com` closes a conversation, whole and without a cut-off, when the address stands in anything that the tool can read of it: any header it gets, subject, text or snippet. It does not hide a conversation only because Google hides headers there, so points 1 and 2 and the rule for drafts with files leave it out. The other lines keep their rules: one ordinary address without a cut-off still hides every conversation with a file, and the latest cut-off still counts. On the direct route, where no header is hidden, the line works like an ordinary address without a cut-off.

**Mail with a file under a new subject.** Such mail starts a conversation of its own, and Google hides what it answers, so the visible address cannot close it through its links. Its sender does: when the same person also stands (From, To, Cc or Bcc) in a conversation in which a visible address can be read, the mail stays closed. Sender and address have to stand in one message; others in the same conversation do not count. One search asks for all such senders of a run together. When it finds nothing, that holds for all of them. A hit counts for a sender when a message that Google names shows both; the others are searched for again in smaller groups, and in the end alone, because Google names only five messages of a conversation and no text. So the verdict of a mail never depends on what else is listed. A stored verdict names the messages with hidden headers that it rests on, in the conversation and in those that it answers, by Google's ids only, and their senders are asked about again in every run. The check needs the owner's own addresses, because the owner stands in every conversation:

```json
{ "my-personal-account": { "route": "google-mcp", "mailbox": "personal", "own_addresses": ["me@example.com", "my.alias@example.com"] } }
```

**`drafts_from`** (`"drafts_from": "me@example.com"`) names the address from which Google's connection makes the drafts of this account, the default sender of the mailbox. Google does not say it, and a draft with the wrong sender could not be deleted again. So where the [sender rules](./sender-rules.md) want a confirmation, a draft is refused before it is made when the setting is missing or names another address than `--from`. Older versions refuse a setting that they do not know: update the plugin first.

For mail that one of these addresses sent, its recipients count instead of the sender. Name every alias: one that is missing counts as a stranger, and its mail with files is closed. Without the setting the check is not done, nothing is closed for it, and every run that would have needed it says so on stderr. Only the standard file counts for an account that it names, because an address that is wrongly called the owner's own would open mail. Limits: a sender who never wrote or received a mail together with the address is not known; the search asks for the address as it is written on the list, so a conversation that shows only a plus form of it (`desk+office@example.com`) may not be found, and [Google's search help](https://support.google.com/mail/answer/7190) names no way to ask for all of them (read 2026-12-29): put such a form on a line of its own; and Google's search compares words, so a text that holds the words of the address can close too much. **Measured on 2026-12-29** on a real mailbox, by counts only: a search with two groups in brackets, `OR` between the terms, finds exactly the union of the single searches (45 of 45).

What it costs, in requests that count toward the day (a search counts 10), first run and repeated, for ten mails with files from ten senders: 60 and 30 when none of them is known to the address, as without a hit one search is enough; 70 and 29 when one of them is. When the hit lies in a long conversation the others are asked for in groups: 140 on the first run. A reader checks mail with files in full each time.

**The gap of such a line:** mail that reached the mailbox only through a hidden delivery header or Bcc, with a file, is shown. The same holds for an address that stands only in a hidden Reply-To. Nothing in the output says so. Where that must not happen, use the ordinary line.

Limits that stay:

- **A mail that is answered and lies in Spam is not found.** Google's search has no way to look there: `includeTrash` covers the Trash, and our searches always set it, but emails "that are spam, confidential, encrypted, or suspicious are still filtered out", usually without a word in `omittedContent`. `get_message` takes only Gmail's own id, which nobody knows here, not a Message-ID. So on a personal account such a parent counts as "not in this mailbox", and a reply to it in another conversation is shown when nothing in the reply itself gives it away. The owner accepted this gap. The search is made again in every run, so the reply closes as soon as the parent leaves Spam.
- **An address in angle brackets inside a comment** of a References or In-Reply-To header, for example `(Desk <desk@example.com>)`, is read as a message id and does not close mail, on both routes.
- **What such a message answers is not known.** One that answers a private conversation from before the cut-off is shown, "Re:" included. The owner accepted this gap.
- **The company's address in a hidden header alone** is not seen. It matters only for NO AI and the reply line, and point 4 hides the thread then.
- **A second copy of a mail that the thread itself holds** is not looked for. It would matter only when that copy, in another conversation, is private because it was delivered to a private address. The same mail stands in the open here.
- **A second old copy of a reply that the search does not know**, more than an hour after it arrived, is not noticed. The measured delay is 1.3 seconds, and the age is the evidence.
- **File content is never fetched**, so NO AI, the reply line or an address that stands only inside a file, or in a message attached as a file, is not seen. The output names the files at most.

### What the owner notices

A list counts what could not be checked by cause, each with its own sentence. Only a passing fault says "Try again in a minute". Headers that Google hides beside files last. A missing approval lasts until somebody gives it. A mail that is answered and was not found proves nothing for an answer younger than an hour, for a draft, and on an account that is not marked as personal.

| Rule | Effect, on an account that uses this route and while a private-address list is in force |
| --- | --- |
| an address without a cut-off is listed | agents cannot show or answer any conversation with an attachment, inline image or invitation: exit 7, or a count in a list |
| one message from before the latest cut-off | a conversation with an attachment stays hidden for good, also when the attachment is new |
| NO AI or the reply line beside hidden headers | the conversation is left out although no company address is visible |
| drafts with files | `gmail drafts` leaves them out, and a conversation that holds one is hidden |
| drafts of an answer | when the draft names an older message that is not in the mailbox, its conversation is left out until the draft is sent or deleted |
| search delay | an answer younger than an hour whose older message is not in the mailbox is left out until the hour is over |
| nothing may change during the check | a conversation in which mail or a draft arrives at that moment is checked anew once; when it changes again, it is left out and the next try shows it |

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

## Partial results

Google can want a person's approval before an agent reads something. For a Workspace account the default for mail "owned or shared by accounts outside the organization" is "Require user approval"; for a personal account "read requests run without confirmation" ([guide](https://developers.google.com/workspace/guides/mcp-elicitation), read 2026-12-28).

**Which address we call:** `/mcp/v1`, and every request of the usual commands says that this client cannot show an approval form (`clientCapabilities: {}`). Only `gmail approve` can.

| What happens | `/mcp/v1` (ours) | `/mcp/v1self` |
| --- | --- | --- |
| a call needs an approval, and the client cannot ask for it | JSON-RPC error `-32021`, "MissingRequiredClientCapability" | the same |
| the same, and the client can ask | an answer with `resultType: "input_required"` | the same |
| an administrator blocks the call | `isError` with the reason `AdminPolicyBlock`; the structured part can be missing, then only a sentence is there | the same |
| a search is shortened for want of an approval | the guide promises "full result sets" with the approval form, and does not say what a client without it gets | documented: search and list "return only the subset of results accessible without approval" |
| **a sign that a list was shortened for this reason** | **none is documented** | **none is documented** |
| Google's own filters left something out (spam, confidential, encrypted, suspicious, data-loss rules) | `omittedContent`, a lower bound: "a missing omittedContent does not mean that nothing was filtered" | the same field |

So the programs do this:

- **A refused call** ends with exit 7 and says that Google wants an approval, or that an administrator forbids it. It is never an empty result. When it concerns one conversation of a list, that one is left out and the list is not called complete.
- **A list that may not be complete** ends with **exit 8**: `list`, `search`, `drafts` and `export`. A line says why. With `--json` the answer is `{"complete": false, "why": "...", "results": [...]}` instead of a plain array, so a program that expects the array stops instead of reading "nothing". The file of `export` keeps its form. There is no command that counts; the count that `drafts` prints follows the same rule.
- **Whatever a run could not check** makes a list incomplete in the same way, on both routes: a conversation whose messages do not match Google's count, a link or a message that could not be read, an answer in which Google left something out anywhere, or a mail with a file whose hidden headers cannot be judged, also when a stored verdict says so. Mail that a rule leaves out (a private address, NO AI, a closed label) is counted and is no reason: exit 0.
- **An answer that is incomplete as a whole** ends with exit 7 and says that this does not tell whether there is mail.
- **A conversation that a list finds without a message of it** makes the list incomplete too.
- **The recipients of a draft** go to Google letter for letter as they were asked for. A list that cannot be read with certainty, or that holds a group, is refused before the draft is made, on both routes, and the stored recipients are compared with the letters that were asked for.
- **An error is an error wherever it stands**, also inside the content of an answer that calls itself complete, or beside an empty one. When an answer contradicts itself, any sign of an error wins; what mail says is never taken for one. Of Google's words only the known status words are printed, any other as "unknown".
- **A Workspace account, and one that does not say what it is,** ends this way, because nothing proves that a list is complete (the one exception: `lists_complete_until`, below).
- **On such an account a search that finds nothing proves nothing.** With a private-address list or closed labels, a mail that answers one which is not found stays unchecked (exit 7), and the joint search is not used, so a run costs more requests.
- **Any account** ends this way when Google sends `omittedContent`. Before, there was only a line on stderr.
- A plain array and exit 0 mean that Google named nothing it left out, on an account that says it is a personal one. Mail that Google's security filters remove before a search is never named.

The draft checks (`gmail-draft.ts`, `gmail-drafts-audit.ts`) look at the mailbox's own drafts. A refused call stops them with their own codes. They do not say that the list of drafts may be short on an account that is not a personal one.

### Asking the owner: `gmail approve`

The owner can answer Google's question in a run of its own. All other commands say in every request that nobody can be asked, so they never show the question and never answer it.

```bash
GMAIL_OP_UUID=my-work-account gmail approve            # asks about the newest mail
GMAIL_OP_UUID=my-work-account gmail approve from:them@example.org   # or about the mail that a search finds
```

- **Only a person at a terminal can answer.** The run needs a terminal for input and output, and does not start in the shell of an agent (`CLAUDECODE` or `AI_AGENT` set). It reads no flag, variable, pipe or file. Under each question stand four letters that change every time and belong to the answer, so what was typed or piped in blindly does not count. What stays possible is an agent that drives a whole terminal, reads its screen and types; no program can tell that from a person.
- **How an agent asks for it:** it tells the owner to run the command in a terminal that they opened. Through Orca's floating terminal, `orca-float run --no-log` keeps Google's text, which can name mail, out of the agent's output.
- **It shows Google's text, question and every choice** in Google's order and words. Under each label stands the value that is sent, with plain words of ours for the values we know, so that a label which says something else is noticed. Only control and direction characters are written out (`\u{1b}`), because they could change the screen. A form with anything but one list of choices is not answered.
- **It makes the calls that the usual commands make**: `list_labels`, `search_threads`, `get_thread`, `get_message`, `list_drafts` and `get_draft`, the last ones for up to five items until Google asks. It shows no mail and makes no draft, so a question that Google might ask about `create_draft` does not come up.
- **Confirmed means tried.** After a lasting choice the same call is made as a usual command makes it. Only when Google lets it through does the end say "confirmed by Google". However the run ends, by Ctrl-C or a fault at a later question too, it names the lasting choices that were sent, which of them Google confirmed, and the page where they can be taken back. Google's guide names no field for an end date; if an answer has one beside its content, it is printed, else the end says that saved permissions "expire automatically after 90 days".

"Allow once" counts for that one call, so only a lasting choice helps the usual commands, and whether to allow one is the owner's decision. Google keeps the choices; the user can take them back in the settings of Workspace Studio. An administrator can switch lasting choices off, or allow "External data access" for all under "User review for external agents", which needs no run.

### When a list of a Workspace account may count as complete

Google's guide does not say whether a search is complete for a client that cannot ask, once the owner made a lasting choice. So such lists keep ending with exit 8 until a test with real mail has shown it. Then a person can write down until when that counts:

```json
{ "my-work-account": { "route": "google-mcp", "mailbox": "workspace", "lists_complete_until": "2027-03-29" } }
```

It counts up to and with that day (UTC), and not at all while the end of that day is more than 90 full days away, because Google keeps no permission longer. So the furthest day that counts is 89 days ahead. After it the lists end with exit 8 again, and the line names the setting. An `omittedContent` or a refused call still ends with exit 8. **No check rests on it**: a mail that answers one which is not found stays unchecked. For an account that the standard routes file names, only that file can say it. An agent never writes it.

Not proved on a real mailbox: what a search of a client without the form returns on a Workspace account (an error, or a shorter list), and whether `messageCount` counts messages that were held back for this reason.

## Limits

Google allows a Cloud project 5,000 requests a day on the Standard Tier and counts a search or a draft listing as 10. Every program adds to one count per account in `~/.claude/tools/gmail-mcp-usage/` before it asks, and stops 2 % below the limit, at 4,900 when nothing is set, with a sentence of its own. On 2026-12-28 Google's own page showed the limit in force and the same count as ours. Google charges the Scaled Tier for each request from 2027-04-01 on ([quota page](https://developers.google.com/workspace/gmail/api/reference/quota)). The limit of 15,000 cost units a minute for each user is the same on both; within a run, requests wait for it.

Counted requests, measured against the fake server and held by `scripts/google-mcp-saving.test.ts` as upper limits. "Before" is version 36.6.0 with answers that take no time.

| Case | Before | First time | Repeated |
| --- | --- | --- | --- |
| search, 5 conversations of 3, 3 of them answer a mail that is not in the mailbox | 145 | 45 | 28 |
| 10 single mails, 5 of them such answers | 200 | 50 | 35 |
| 10 conversations of 3, all such answers | 320 | 70 | 40 |
| 10 conversations of 4, no link that leaves them | 130 | 70 | 20 |
| 5 conversations of 12, one such answer | 140 | 90 | 26 |
| 15 conversations with files, 7 of them below old mail | 118 | 78 | 18 |
| read one message, such an answer | 46 | 16 | 14 |
| read one message, no such link | 26 | 6 | 3 |
| 5 conversations of 3, one with a draft | 66 | 57 | 41 |

The first time stays dear because every message is read raw once. None of these cases has to wait for the minute's limit; before, the first list of ten did.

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
- A second mailbox, 2026-12-28, with two reading programs that printed numbers only: a list search gave `messageCount` for 20 of 20 conversations, the same as `get_thread`, and named all messages of those with up to five, each with its `internalDate`. A conversation with one message and one draft had a `messageCount` of 2 and returned one message.
- In the same mailbox, two Message-IDs in one search: `a OR b` and `(a OR b)` with `rfc822msgid:` before each found both. `{a b}` and `rfc822msgid:(a OR b)` found none, although Google's page names braces as another way to write OR. With 20 terms and `OR`, a mail was found in each of the 20 positions, and 16 made-up Message-IDs beside it found nothing.
- Not measured: whether the count of a search includes drafts. Nothing depends on it, because no number of a search is used.
- From an earlier run on the same day: drafts are in `messageCount`, and a stored reply draft's link to the message it answers could not be confirmed. If the first were wrong, conversations with a draft would stay hidden.

## What to remove once the accounts have moved

The direct route goes as a whole when the last account has moved, not by itself on 1 February 2027. Until then its code stays for the accounts that have not moved. Two things can keep parts of it longer:

- **Programs without AI** may go on using the ordinary interface: "for deterministic, non-AI automations only, use standard Google Workspace APIs" ([Google](https://knowledge.workspace.google.com/admin/apps/control-which-apps-access-google-workspace-data), read 2026-12-29). Google does not say whether this holds for a program whose results an AI agent reads; until that is clear, treat it as not one of them. So a function below goes only when no such program uses it either.
- **An old sign-in** is ended only after the owner's yes, for each account by itself. Never delete or revoke one because this list names it.

| What | Replaced by |
| --- | --- |
| **Sign-ins,** after the owner's yes: the moved account's old token and `*.app-credentials.json` in the token folder, and its old OAuth client in Google Cloud | a sign-in from a client marked for an AI-powered agent |
| **Settings:** token commands passed to `attribution-parse.ts --token-cmd` | `--account` |
| **Settings:** any hourly refresher, digest or bot deployment that reads a moved account for an AI agent through `restThreadSource` or the REST API | the CLI with a routes file, or `openMcpMailbox` |
| **Functions:** `attribution-parse.ts --token-cmd` with its own `fetch`, once no caller is left | `connect()` in `gmail-draft.ts` |
| **Functions:** `anySpecialAccount()` in `route.ts`, which exists only for `--token-cmd` | nothing |
| **Functions:** `privateThreads()` in `private-addresses.ts`, once the outside digest uses `screenThreads` | `screenThreads()` |
| **Documents:** the consumer-account and "Testing" mode parts of `skills/gmail-access/references/gmail-api-setup.md`, and the examples for the direct route in `skills/gmail-access/references/env-setup.md` and `skills/gmail-access/SKILL.md` | the section "Choosing the route" above |
| **Trial:** the folder `trials/google-mcp/`, which was never committed | this route |

With the last account the rest of the direct route goes: `clientThreadSource`, `restThreadSource`, `vendor/googleapis-gmail.js`, the REST part of `gmail-draft.ts`, `gmail-images.ts` and the `exists` probe.
