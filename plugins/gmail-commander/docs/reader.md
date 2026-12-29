# A reader: an entry that sees only the mail of named addresses

A `visible-address` line on the private-address list closes every conversation in which the address can be read. A reader is the counterpart: a program, such as a bot, that may read exactly these conversations and no other mail of the account.

## Setting

An entry of its own in the standard `~/.claude/tools/gmail-routes.json`:

```json
{
  "my-work-account": { "route": "direct", "closed_labels": ["Owner only"] },
  "work-reader": { "sign_in": "my-work-account", "reads_visible": ["desk@example.com", "privacy@example.com"], "folders": ["~/a/bot"] }
}
```

The program names the entry like an account: `GMAIL_OP_UUID=work-reader`, or `--account work-reader`.

- All three words are needed, and no other is allowed. Without `folders` the file is refused.
- `sign_in` names the account whose sign-in is used, by the name of its sign-in file. The account may have an entry or not. The name of another reader is refused.
- `reads_visible` names addresses that stand on a `visible-address` line of the **standard** private-address list. A name without such a line stops the reader before anything is asked (exit 1). The message says which entry of the setting it is, never the address.
- The settings of the account count for its reader too: route, kind of mailbox, closed labels, drop list and the limit of requests. Requests are counted together. Only the folders do not: the reader has its own, and the account's folders in the standard file do not bind it.
- Only the standard file can hold a reader. A file that `GMAIL_ROUTES_FILE` names may not mention it at all. What that file closes for the account it closes for the reader too, folders included, but the route and the kind of mailbox stay those of the standard file.
- Older versions refuse a file with such an entry, for all its accounts, so update every machine first.

## What it sees

A conversation is its mail when one of its addresses can be read in it: in a header, in the subject, in a snippet, in the text, or in the conversation that it answers. That is the same search that closes the conversation for everybody else (`threadChecks` in `private-addresses.ts`), so with the same address on the list a conversation is open to one side and closed to the other.

Every other rule comes first and counts as ever: another address on the list, one with a cut-off time, the NO AI rule, the reply line, closed labels. So does a second line for the same address, an ordinary one or one in a list that `GMAIL_PRIVATE_ADDRESSES_FILE` names.

## What it is told about other mail: nothing

| Case | Result |
| --- | --- |
| `list`, `search`, `export`, `drafts`, the draft checks | other mail is missing, without a count. Every list says the same sentence, whether something was left out or not: "Only conversations with the addresses of this reader are shown, ..." |
| `read`, attachments, `--reply-to`, `attribution-parse.ts --id` | exit 5 with one sentence, whatever the reason, also for an id that does not exist |
| `draft-delete`, `--replace` | only for a draft in one of its conversations, else exit 5. An id that does not exist gets the same answer |
| `gmail-drafts-audit.ts --keep` | a draft outside its mail is named as missing, like one that does not exist |
| `exists`, `approve` | refused: the first would tell about other mail, the second is for the account itself |

The drop list of the account is the one exception, and it tells nothing about other mail: how many messages it left out is counted only inside the reader's own conversations, and a direct read of such a message says that the drop list left it out.

A list looks at the newest messages up to `-n` and shows those of them that are its mail. So `-n 50` can show three, and older mail of its own can lie further back: ask for more with a larger `-n`, or search for the address.

## Limits

- **Hidden headers on Google's connection.** Google hides most headers of mail with files. Mail with a file is the reader's when its sender also stands beside one of its addresses in another conversation, and beside no address of somebody else ([how](./google-mcp-route.md), `own_addresses`). When that is not so and none of the addresses can be read in the conversation, nobody knows whether it is the reader's mail: it is left out, a direct read ends with exit 7, and the list ends with exit 8 because it is not complete. No number is given, but the exit code does say that something matched which could not be judged.
- **This is a rule in the tool, not a lock,** like all of them here. The sign-in can read the whole mailbox.

## What a run costs

On Google's connection every request counts against the limit of the account, 5,000 a day by default, and the account and its readers share it. Measured on the made-up mailbox, for a list of ten:

| Mail | Requests in one run |
| --- | --- |
| Ten ordinary messages | 40 the first time, 20 when nothing changed |
| Ten messages with files | 50 to 64, in **every** run |
| The same, when a sender's other mail lies in a long conversation | 131 to 139, in **every** run |

Mail with files is judged in full each time, because one new message elsewhere can change whose mail it is. So once a day costs little, but a run every five minutes is 288 runs a day: at 50 to 64 requests that is 14,400 to 18,400, three times the limit, and then the owner's own work with the account stops too. Let a reader run a few times a day at most, never every few minutes.

## The stored verdicts

On Google's connection a reader has a file of its own in `gmail-mcp-verdicts/`, by its own name, and the key inside covers its addresses. Neither side can use a verdict of the other, even when a file is put in the other's place. "Not its mail" is kept only for exactly the messages that the conversation held, like a clear verdict, because the next message can change it.

Code: `readsOf`, `signInOf` and `settingOfReader` in `scripts/gmail-cli/lib/route.ts`; `forReader` and `threadChecks` in `private-addresses.ts`; `#others` in `google-mcp.ts`. Tests: `scripts/reader.test.ts`, and the readers in `scripts/visible-address.test.ts`.
