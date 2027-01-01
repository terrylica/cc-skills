# Sender rules: nothing sends, and every sender is the owner's choice

> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

A private file can say three things, each by itself:

- **`no-sending`**: no agent, tool, script or schedule that an agent starts sends mail, from any mailbox, to anybody. Only the owner presses Send. There is no flag, word or marker that allows it.
- **`confirm-drafts`**: every draft needs the owner's confirmation of its sender, for every recipient. Nothing is taken from a default.
- **A `rule`**: mail to the people whom it covers leaves only from the domains that it names.

## Why

Mail to one organisation went out from a mailbox's default sender, which belongs to another one. Written rules had not stopped it. Two facts make a check in code necessary: a draft without a From takes the default sender, and Gmail replaces a From that is none of the mailbox's own addresses by the default one without a word (measured 2026-11-21).

## The file

`~/.claude/tools/mail-sender-rules.txt`, private, never in a repository. Start from [`mail-sender-rules.template.txt`](./mail-sender-rules.template.txt); while a placeholder is left in it, every draft is refused.

```text
no-sending
confirm-drafts

rule club
sender-domain club.example
recipient-domain club.example
recipient-domain club.example.test-google-a.com
recipient-address ann@example.net
never-sender me@example.org
```

| Line                          | Meaning                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule <name>`                 | begins a rule; small letters, digits and dashes. The lines below belong to it. The name is shown in refusals, so choose one that may be seen |
| `sender-domain <domain>`      | may send; exactly this domain, no subdomain. At least one                                                                                    |
| `recipient-domain <domain>`   | covered, with every subdomain. Google's test form is a line of its own                                                                       |
| `recipient-address <address>` | one bare address; its plus forms count too, and at Gmail its dots do not                                                                     |
| `never-sender <address or domain>` | never writes to the people of this rule, also not when the owner has confirmed it |
| `no-sending` | for everything: nothing sends. Stands anywhere in the file |
| `confirm-drafts` | for everything: no draft without the owner's confirmation |
| `confirm-key <type> <key>` | only confirmations that this public key signed count; without a comment behind it |

Blank lines and lines that begin with `#` are ignored, capitals do not matter. A line that is not understood refuses every draft.

**The companion.** `mail-sender-rules.txt.required` beside it names lines that the file has to hold, as for the private-address list. While it is there, a file that is lost, empty or lacks one of the lines refuses every draft to anybody. Without both files there is no rule, so that the public plugin changes nothing for others. The guard's `--require` refuses mail in that case too.

**Before you put a file in place:** `gmail check-sender-rules <file>`. It needs no sign-in, asks nobody, and names faults by line number only.

`GMAIL_SENDER_RULES_FILE` names a second file that counts beside the first, for a deployment. It has to exist then. No variable switches the first off.

## What counts

- **Recipients:** To, Cc and Bcc, also in groups, display names, encoded names, any case, and several in one line. Recipients that cannot be read with certainty are refused, because nobody knows then whom a rule covers.
- **The sender:** From, Sender and Reply-To, all of them. One address from elsewhere is enough to refuse.
- **The conversation:** an answer in a conversation in which a covered address takes part counts like a mail to it, whoever it goes to.
- **Not decided here:** whether a mail to somebody else is _about_ the organisation. No program can tell that from free text. It is a written rule for agents and nothing more.

## Two checks

**1. In the mail tool, at the last step before Google.** `gmail draft`, `gmail draft-update`, `gmail-draft.ts` and the bot (it starts the CLI) all pass through it; exit code 9. One decision, `judgeSenders` in [`lib/sender-rules.ts`](../scripts/gmail-cli/lib/sender-rules.ts).

- Direct route: `guardedGmail` reads the conversation, judges, and asks Gmail whether the mailbox owns the sender. Then it makes the draft and reads the stored From back. If that is not good, it deletes the draft it has just made and says so. All other ways to write or send a message are closed.
- Google's connection takes no sender and does not say which one it will use. So a covered recipient or conversation is always refused there, an allowed `--from` included.
- With `confirm-drafts` it then compares the stored draft with the confirmation: name and address of the sender, To, Cc, Bcc, Reply-To and subject. A difference is a failure with exit 9, and the draft is deleted again. Google's connection can delete nothing: there the failure says that nobody may send the draft.
- After each draft the tool prints From, To, Cc, Reply-To and subject as Gmail stored them, and has them in `envelope` in its JSON. Name all three in full in every card or message that asks the owner to press Send.
- `--dry-run` does everything except writing.
- `gmail check-sender --from … --to …` answers without a sign-in.

**2. In the agent program, before a command or tool runs.** [`hooks/mail-sender-guard.ts`](../hooks/mail-sender-guard.ts) reads one tool call and refuses it. It is registered for Claude Code in `hooks/hooks.json`. Other programs start the same file:

| Program                                                                                                                                                                  | Where it is registered                                                            | `--program` | How it refuses       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ----------- | -------------------- |
| Claude Code                                                                                                                                                              | this plugin, `PreToolUse`                                                         | `claude`    | exit 2               |
| [Codex](https://developers.openai.com/codex/hooks)                                                                                                                       | `~/.codex/hooks.json`, `PreToolUse`; the owner has to trust it once with `/hooks` | `codex`     | exit 2               |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)                                                                              | `~/.gemini/settings.json`, `BeforeTool`                                           | `gemini`    | exit 2               |
| [ZCode](https://zcode.z.ai/en/docs/hooks)                                                                                                                                | `~/.zcode/cli/config.json`, `hooks.events.PreToolUse`                             | `zcode`     | exit 2               |
| [Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-configuration) and [Copilot in VS Code](https://code.visualstudio.com/docs/copilot/customization/hooks) | `~/.copilot/hooks/*.json`, `preToolUse`                                           | `copilot`   | `permissionDecision` |
| [Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks)                                                                                           | `hooks: pre_tool_call` in its `config.yaml`                                       | `hermes`    | `decision: block`    |
| [Pi](https://github.com/badlogic/pi-mono), [OpenCode](https://opencode.ai/docs/build/plugins/migrate-v1)                                                                 | an extension that starts the file                                                 | `plain`     | exit 2               |

It covers the mail tools here, `gws`, `gam`, `curl` to a mail, calendar or sharing API, `sendmail` and its like, `osascript` to Mail, Outlook and Calendar, `orca google`, `m365` and others, compose links (`mailto:`, Gmail, Outlook), inline code, here-documents, the scripts that a command runs, shells in shells and `ssh`, and mail, calendar, sharing and browser tools of MCP servers.

With `no-sending` every way to send is refused for everybody: Gmail's send calls, `gws`, `gam`, `orca google`, SMTP, `sendmail`, mail services, Mail and Outlook by script, MCP send tools, commands for `at` and `crontab`, and a click on Send where the call names the mail page. With `confirm-drafts` every way to make a draft but this plugin's mail tool is refused. Invitations and sharing notices are not sending in this sense; they are judged by the rules for covered people only.

**Programs in a repository.** A program that is committed and unchanged may run although it could also send, because most of its work is something else; not with a word such as `send` or `notify` behind it, and not when its name says that it sends. A script written for one occasion is refused, whatever it says about itself. The marker of [gmail-send-guard](./gmail-send-guard.md) opens nothing here.

Without those two lines, for a one-off command to Gmail even an allowed sender is refused, because Gmail may replace it and nobody would see that; the mail tool checks it. An MCP tool that answers a conversation, or sends a draft by its id, is refused for everybody: it cannot be seen there who takes part. Use the mail tool.

## What is not covered

- A mailbox in the browser or in a mail program when a person, or an agent that only clicks and types, works there without the address and the mail page standing in one call.
- A program started in a way that hides what it does: a task runner (`npm run`, `make`, `moon`), a script that loads another file, text put together from pieces or encoded, a recipient that a script reads from a file or database.
- Text typed into a shell that is already running (Codex `write_stdin`, `tmux send-keys`, `orca terminal send`).
- An AI service that sends on its own servers, such as a connector in a web chat or a scheduled cloud agent. No hook runs there.
- A sender that is set in a repository's own program is believed when it stands in the code, although Gmail could replace it.
- Changes to an existing calendar event that name no guest.
- A committed program that sends or drafts by itself without saying so in its name or its words. Services that run without an agent are not touched by any of this.
- A click on Send when the call does not name the mail page, for example by the number of an element, and Send in an open mail program.
- A hook that the program itself does not run: switched off, not trusted, over its time limit, or without `bun`. These programs then go on with the call. The mail tool still refuses by itself.
- Whoever may write files can change the rules file or the guard. This stops mistakes, not an attack.

## The owner's confirmation

1. The agent runs the draft command. Without a confirmation it ends with exit 9 and prints a card: From with name and address, To, Cc, Bcc, Reply-To, subject.
2. The agent puts the card to the owner with the question tool, unchanged. The owner answers once; there is no second step.
3. Claude Code hands question and answer to [`hooks/draft-confirmation-card.ts`](../hooks/draft-confirmation-card.ts), which writes the record. Only the exact card with the exact yes counts.
4. The same command makes the draft. The record is good for these fields, for one draft and for 30 minutes, and is used up before the draft is made.

What no confirmation can change is refused before the owner is asked: a sender on the never list, and one that the mailbox does not own. For a covered person the owner can confirm a sender outside the rule's domains; the refusal tells the agent to say so on asking.

**How strong it is.** It holds against mistakes: a forgotten, wrong or default sender has no record, and no agent makes one in passing. It is not proof of a person. Whatever runs as the owner's user can write the same file, start the hook with a made-up answer, or change the rules file. The guard refuses the plain ways to do that: writing into the folder of records, starting the hook by hand, and a card that comes with its answer filled in. It cannot refuse all of them. The text of the mail is not part of the confirmation, only its subject.

**The strongest form** is `confirm-key`: then only a record counts that the owner's key has signed, and `confirm-draft.ts sign <card.json>` shows the card in a terminal and asks for the touch. The touch takes the place of the card, so it is still one step. The key has to be one that asks for a touch each time, such as a Secure Enclave key in Secretive with "require authentication", and one that is used for nothing else. The code cannot see that setting. What stays open then: a touch given without reading, and a changed rules file.

**Programs without this card.** Only Claude Code hands an answer to a hook. Codex, Gemini, ZCode, Copilot, Pi and the Telegram bot can make a draft only when a record is there already, from a Claude Code session or with `confirm-key`. The answer to an item in Orca's bot list makes no record either: Orca's command line does not say who gave it.

## Tests

`scripts/sender-rules.test.ts` (the decision, the file, the real programs against a fake Gmail), `scripts/draft-confirmation.test.ts` (card, record, comparison), `hooks/mail-sender-guard.test.ts` (commands, tools, every program's format) and `hooks/no-sending.test.ts`. None can reach Google.
