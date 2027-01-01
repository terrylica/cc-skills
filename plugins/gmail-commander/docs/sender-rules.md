# Sender rules: who may write to certain people

> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

Mail to the people whom a rule covers may only leave from the domains that the rule names. Every other sender is refused, and so is one that is missing or cannot be read. Nothing ever falls back to the default sender of a mailbox, and there is no escape token.

## Why

Mail to one organisation went out from a mailbox's default sender, which belongs to another one. Written rules had not stopped it. Two facts make a check in code necessary: a draft without a From takes the default sender, and Gmail replaces a From that is none of the mailbox's own addresses by the default one without a word (measured 2026-11-21).

## The file

`~/.claude/tools/mail-sender-rules.txt`, private, never in a repository. Start from [`mail-sender-rules.template.txt`](./mail-sender-rules.template.txt); while a placeholder is left in it, every draft is refused.

```text
rule club
sender-domain club.example
recipient-domain club.example
recipient-domain club.example.test-google-a.com
recipient-address ann@example.net
```

| Line                          | Meaning                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule <name>`                 | begins a rule; small letters, digits and dashes. The lines below belong to it. The name is shown in refusals, so choose one that may be seen |
| `sender-domain <domain>`      | may send; exactly this domain, no subdomain. At least one                                                                                    |
| `recipient-domain <domain>`   | covered, with every subdomain. Google's test form is a line of its own                                                                       |
| `recipient-address <address>` | one bare address; its plus forms count too, and at Gmail its dots do not                                                                     |
| `exception-sender <address>`  | a second sender that the owner may allow for one single mail                                                                                 |
| `exception-key <type> <key>`  | the public key that signs such an exception, without a comment. Stands for the whole file. Without one exceptions are off                    |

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
- After each draft the tool prints From, To and Reply-To as Gmail stored them, and has them in `envelope` in its JSON. Name all three in full in every card or message that asks the owner to press Send.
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

For a one-off command to Gmail even an allowed sender is refused, because Gmail may replace it and nobody would see that; the mail tool checks it. An MCP tool that answers a conversation, or sends a draft by its id, is refused for everybody: it cannot be seen there who takes part. Use the mail tool.

## What is not covered

- A mailbox in the browser or in a mail program when a person, or an agent that only clicks and types, works there without the address and the mail page standing in one call.
- A program started in a way that hides what it does: a task runner (`npm run`, `make`, `moon`), a script that loads another file, text put together from pieces or encoded, a recipient that a script reads from a file or database.
- Text typed into a shell that is already running (Codex `write_stdin`, `tmux send-keys`, `orca terminal send`).
- An AI service that sends on its own servers, such as a connector in a web chat or a scheduled cloud agent. No hook runs there.
- A sender that is set in a repository's own program is believed when it stands in the code, although Gmail could replace it.
- Changes to an existing calendar event that name no guest.
- A hook that the program itself does not run: switched off, not trusted, over its time limit, or without `bun`. These programs then go on with the call. The mail tool still refuses by itself.
- Whoever may write files can change the rules file or the guard. This stops mistakes, not an attack.

## One mail from another sender

Only when the owner has chosen it for that one mail. It is never an entry of the allow list.

1. The draft command with `--dry-run --request-exception request.json` writes what is to be allowed and makes no draft.
2. The owner runs `sender-exception.ts approve request.json --out signed.json` in a terminal. It shows sender, recipients, files and the whole text, and asks the SSH agent for a signature, which takes the owner's touch. `SENDER_EXCEPTION_AGENT` names the agent's socket when it is not the usual one.
3. The same draft command with `--sender-exception signed.json` instead makes the draft.

It holds for exactly this sender, these recipients, and the hash of subject, text and files, for 15 minutes, and is used up by the draft. The sender has to stand on an `exception-sender` line. `--html` is not possible with it, because the owner is shown the plain text. It works in `gmail-draft.ts` on the direct route only.

**The key** has to lie where an agent cannot use it alone: a key of the Mac's Secure Enclave in an app such as Secretive, made with "require authentication", so that every signature takes a touch. The code cannot see that setting. A key that signs without a touch makes exceptions worthless; then leave the line out. Use a key of its own, so that a touch for it never means anything else. Somebody who touches without having read the text in step 2 has still allowed it: touch only right after reading it.

## Tests

`scripts/sender-rules.test.ts` (the decision, the file, the real programs against a fake Gmail, exceptions) and `hooks/mail-sender-guard.test.ts` (commands, tools, every program's format). Neither can reach Google.
