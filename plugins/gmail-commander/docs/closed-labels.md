# Closed labels: a label that closes a conversation

The owner of a mailbox can name Gmail labels that close mail. A conversation in which any message carries such a label, received, sent, draft or old, is shown on no path of this plugin. The owner sets and removes the label in Gmail; nothing here changes when they do.

## Setting

In `~/.claude/tools/gmail-routes.json`, beside the route of the account:

```json
{ "my-work-account": { "route": "direct", "closed_labels": ["Owner only", "Projects/Quiet"] } }
```

- `route` is `direct` or `google-mcp`. On `google-mcp` the entry can hold `requests_a_day` too.
- Names are compared exactly, capitals included, and nested labels are written as Gmail writes them, `Parent/Child`. A label below a closed one closes too.
- **The standard file always counts.** `GMAIL_ROUTES_FILE` can name a second file, but no variable switches a label of `~/.claude/tools/gmail-routes.json` off: the labels of both files close, and an account that only the standard file names keeps its whole setting. The private-address list works the same way. A settings file counts as not made only when there is nothing by its name: a link to nothing, or a folder that cannot be looked into, stops every program. What a variable still can do: with another `HOME` the programs look for all settings elsewhere, and for the sign-in too, which is not there.
- An account without `closed_labels` behaves as before, with the same requests.
- **Update every machine first.** Versions 36.6.0 and 36.7.0 refuse a file with this form, for all its accounts. Versions before 36.6.0 do not read the file at all, so they would show the mail.
- Another way to write such an account, such as `./name` or other capitals, is refused, because it would reach the sign-in without its labels. `attribution-parse.ts --token-cmd` asks for `--account` as soon as any account has closed labels.

## What happens

| Case | Result |
| --- | --- |
| `read`, `--reply-to`, attachments, `attribution-parse.ts --id` | exit 5: "is in a conversation that only the owner reads" |
| `list`, `search`, `export`, `drafts` | left out, and one line says how many conversations: "2 conversations left out: only the owner reads them." The number holds those that an address closes too, and the line does not say which rule it was |
| draft checks (`gmail-draft.ts`, `gmail-drafts-audit.ts`) | never compared, named or pruned; counted |
| a name is not among the labels of the mailbox (renamed, deleted, misspelt) | nothing of the account is shown: exit 7, and the sentence gives the number of the entry, not the name. The draft checks keep their own codes for a check that could not run, 4 and 2 |
| labels that cannot be read | the same |

It counts beside all rules of the private-address list, and without a list too. Closed labels alone never hide a conversation because it has a file. A conversation that answers a closed one is closed as well, by the reply links that the list uses. `gmail exists` skips this rule as it skips the list: it gives a count and labels for one Message-ID that the caller already knows.

## How it is judged

`threadVerdict` decides, as for every rule (`ClosedLabels` in `scripts/gmail-cli/lib/closed-labels.ts`). A `ThreadSource` with `closed` judges the labels of every answer about a conversation, and brings the rule itself, so a caller cannot forget it.

- **Direct route:** each of the up to three answers about a conversation (`metadata`, `minimal`, `full`) carries the labels of all its messages. The messages that are then fetched to be shown are judged by their own labels once more.
- **google-mcp:** when a conversation is read, and in the last look at the very end. For a stored `clear`, that last look is also the answer that is shown, so a stored verdict never stands for labels. A `hidden` for a label is never stored, because the owner can take the label off. Google's list of drafts names no labels, so the last look asks for each draft of the conversation by itself.
- **The names are a snapshot**, because a label can be made, moved or renamed while a run goes on. So a label id on a message that the names do not hold leaves that conversation unchecked (exit 7, or counted in a list). Gmail's own labels, such as INBOX, are known by their form. And once something is to be shown, the names are read again as the last request: when a label that was seen on open mail is closed by then, or a closed name is gone, the run ends with exit 7 and shows nothing. The draft checks read them again after each screening.
- **A message without `labelIds`:** Gmail leaves the field out for a message that has no label, such as one that is read and archived. That looks the same as an answer that lost its labels. So a missing field means "no label" only after another message of the same run came with labels. When none did, a sent message is asked for, because it always carries SENT. If that shows no label either, nothing of the account is shown. An empty list counts as a missing one. A message that came with labels anywhere before in the same run, in a search or a lookup too, is unchecked when it comes without them. A draft always carries DRAFT, so on google-mcp a draft without the field stops the run at once.

## Cost

| Route | Requests more |
| --- | --- |
| direct | 3 a run that shows something (`labels.list` at the start, after the check and after the messages were fetched), 1 when nothing is shown, and 2 once a run when no message shows a label. An account without a private-address list was not checked before, so it now also pays for the check: 2 for each conversation, one more for each reply link, and 1 for a direct read |
| google-mcp | 2 a run that shows something (`list_labels` at the start and at the very end), 1 when nothing is shown, 1 for each draft in a conversation that is looked at, and 11 once a run when no message shows a label. An account without a list pays for the check here too |

## Limits

- On `google-mcp` a mail in Spam is not found by the search for what a mail answers. So a reply to a closed mail that lies in Spam, in another conversation, is shown on a personal account. Mail in the Trash is found. See the limits in [google-mcp-route.md](./google-mcp-route.md).
- A label that is set on a message after the last answer about a conversation works at the next read. On the direct route the messages are fetched after that answer; each is judged by its own labels, but a label set at that very moment on another message of the conversation alone is not seen. Downloads carry no labels.
- A tool outside this plugin that builds its own `restThreadSource(get)` has no closed labels unless it passes them, because a source does not know its account.
- This is a rule in the tool, not a lock: the sign-in can still read everything.
- Not proved on a real mailbox yet: that Gmail leaves `labelIds` out only for a message without labels, on both routes; that `get_draft` gives the labels of a draft; that a nested name comes as `Parent/Child` from `list_labels`; how fast a label set in Gmail shows in `get_thread`.
