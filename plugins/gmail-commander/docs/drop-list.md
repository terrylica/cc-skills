# Drop list: single messages that are left out

The owner of a mailbox can name senders and recipients whose single messages the tools leave out. The rest of the conversation is shown. A list always says how many messages it left out, so that it never looks like an empty mailbox.

## Setting

In `~/.claude/tools/gmail-routes.json`, on either route, with `from`, `to` or both:

```json
{ "my-work-account": { "route": "direct", "drop": { "from": ["news@example.com"], "to": ["team@example.org"] } } }
```

- Each entry is one bare address. An address without `+` also stands for its plus forms, as on the private-address list. Every sign that RFC 5322 allows belongs to the address, wherever it stands: an apostrophe (`o'neil@example.com`, `'t.hooft@example.com`) or a `#` at the start. Anything else stops every program.
- `from` is compared with the address in From, `to` with those in To, Cc and Bcc. A display name that mentions an address does not count.
- The rules of a second file named by `GMAIL_ROUTES_FILE` are added; none is taken away.
- Older versions refuse a file with this setting, for all its accounts, so update every machine first.

## What happens

| Case | Result |
| --- | --- |
| `list`, `search`, `drafts` | the message is left out, and a line on stdout says "2 messages left out: from or to an address on this account's drop list." |
| the same with `--json` | `{"left_out": {"dropped": 2, "unchecked": 0, "why": "..."}, "results": [...]}` instead of a plain array, and the line on stderr. When nothing was left out, the array stays as it was |
| `export` | the file holds the rest, and the line stands on stderr |
| `read`, `--reply-to`, `attribution-parse.ts --id` | exit 5, with a sentence that names the drop list |
| `draft-delete`, `draft-update`, `--replace` with the id of such a draft | exit 5 before anything is made or deleted (direct route; Google's connection deletes no draft) |
| draft checks (`gmail-draft.ts`, `gmail-drafts-audit.ts`) | such a draft is never compared, named or pruned; the audit counts it in `dropped`. One that could not be checked stops the check, with exit 4 and 2 |
| the Telegram bot | shows the rest; when nothing else was found it shows the line as an error, never "No emails found" |

The exit code of a list does not change for `dropped`, because this is no doubt about the list: what is missing is missing on purpose and counted.

## Limits

- **A delivery header is not looked at.** Mail that reached the mailbox only through Delivered-To or a similar header, without the address in To, Cc or Bcc, is shown. Google's MCP server hides such headers for mail with files, so the rule leaves them out on both routes instead of working differently on each. From, To, Cc and Bcc come with every message on both routes.
- When an answer comes without any header, or an entry of a header is not clearly one address (`ann@example.net Bob <bob@example.net>`) and names one of the list, the message could not be checked: it is left out, counted in `unchecked`, the list ends with exit 8 because it may not be complete, and a direct read ends with exit 7.
- This is no privacy rule. Another message of the conversation can quote the one that was left out. To close a whole conversation, use the private-address list or a [closed label](./closed-labels.md).
- The search itself still finds such messages, so a list with `-n 10` can show fewer than ten.

Code: `scripts/gmail-cli/lib/drop-rules.ts`, judged by `notShown` in `private-addresses.ts`. It needs no further request; on the direct route an account with drop rules asks for Bcc and, where they were not asked for, From, To and Cc in the same requests. Tests: `scripts/drop-rules.test.ts`.
