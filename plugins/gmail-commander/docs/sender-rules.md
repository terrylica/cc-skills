# Sender rules: agents do not send, and every sender is the owner's choice

> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

A private file can say three things, each by itself:

- **`no-sending`**: the guard refuses every way to send that it knows, from any mailbox, to anybody. Only the owner presses Send. No flag, word or marker in a call allows it; only a program that the owner names in the file may send.
- **`confirm-drafts`**: the mail tool makes no draft without the owner's confirmation of its sender, for every recipient, and the guard refuses the other ways to draft that it knows. Nothing is taken from a default.
- **A `rule`**: mail to the people whom it covers comes only from the domains that it names, unless the owner makes an exception for one draft.

It stops mistakes. It is not a lock: [What is not covered](#what-is-not-covered).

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
| `no-sending` | for everything: the guard refuses to send. Stands anywhere in the file |
| `send-program <path> [sha256:<64 digits>]` | the guard lets this one program run although it can send or draft, also its merged versions in other worktrees; the full path, one line each. With the hash only while its content is the same. A file may hold nothing but such lines; then it refuses nothing by itself |
| `confirm-drafts` | for everything: no draft without the owner's confirmation |
| `confirm-key <type> <key>` | only confirmations that this public key signed count; without a comment behind it |

Blank lines and lines that begin with `#` are ignored, capitals do not matter. A line that is not understood refuses every draft.

**The companion.** `mail-sender-rules.txt.required` beside it names lines that the file has to hold, as for the private-address list. While it is there, a file that is lost, empty or lacks one of the lines refuses every draft to anybody. Without both files there is no rule, so that the public plugin changes nothing for others: there the two older guards also let a committed, unchanged program with their marker run as before ([gmail-send-guard](./gmail-send-guard.md)). The guard's `--require` refuses mail in that case too.

**Before you put a file in place:** `gmail check-sender-rules <file>`. It needs no sign-in, asks nobody, and names faults by line number only.

`GMAIL_SENDER_RULES_FILE` names a second file that counts beside the first, for a deployment. It has to exist then. No variable switches the first off.

## What counts

- **Recipients:** To, Cc and Bcc, also in groups, display names, encoded names, any case, and several in one line. Recipients that cannot be read with certainty are refused, because nobody knows then whom a rule covers.
- **The sender:** From, Sender and Reply-To, all of them. One address from elsewhere is enough to refuse.
- **The conversation:** an answer in a conversation in which a covered address takes part counts like a mail to it, whoever it goes to. In a forward the addresses in its text count too. A mail is a forward when its subject begins with `Fwd:`, `Fw:` and the like, or its text holds the line of a forwarded message.
- **Not decided here:** whether a mail to somebody else is _about_ the organisation. No program can tell that from free text. It is a written rule for agents and nothing more.

## Two checks

**1. In the mail tool, at the last step before Google.** `gmail draft`, `gmail draft-update`, `gmail-draft.ts` and the bot (it starts the CLI) all pass through it; exit code 9. One decision, `judgeSenders` in [`lib/sender-rules.ts`](../scripts/gmail-cli/lib/sender-rules.ts).

- Direct route: `guardedGmail` reads the conversation, judges, and asks Gmail whether the mailbox owns the sender. Then it makes the draft and reads the stored From back. If that is not good, it deletes the draft it has just made and says so. All other ways to write or send a message are closed.
- Google's connection takes no sender and does not say which one it will use. So a covered recipient or conversation is always refused there, an allowed `--from` included. For everybody else `--from` has to be the address that `drafts_from` in `gmail-routes.json` names for the account, before a draft is made.
- With `confirm-drafts` it then compares the stored draft with the confirmation: address and name of the sender, To, Cc, Bcc, Reply-To and subject. A difference is a failure with exit 9, and the draft is deleted again. A name that Gmail adds to a bare address is none; the output shows it. Google's connection can delete nothing: there the failure says that nobody may send the draft.
- After each draft the tool prints From, To, Cc, Reply-To and subject as Gmail stored them, and has them in `envelope` in its JSON. Name all three in full in every card or message that asks the owner to press Send.
- `--dry-run` does everything except writing.
- `gmail check-sender --from … --to …` answers without a sign-in.

**2. In the agent program, before a command or tool runs.** [`hooks/mail-sender-guard.ts`](../hooks/mail-sender-guard.ts) reads one tool call and refuses it. It is registered for Claude Code in `hooks/hooks.json`. Other programs start the same file:

| Program                                                                                                                                                                  | Where it is registered                                                            | `--program` | How it refuses       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ----------- | -------------------- |
| Claude Code                                                                                                                                                              | this plugin, `PreToolUse`                                                         | `claude`    | exit 2               |
| [Codex](https://developers.openai.com/codex/hooks)                                                                                                                       | `/etc/codex/hooks.json`, `PreToolUse`: for every Codex home, and without a question of trust (an administrator writes it). In a home's own `hooks.json` Codex ignores it until somebody trusts it there | `codex`     | exit 2               |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)                                                                              | `~/.gemini/settings.json`, `BeforeTool`                                           | `gemini`    | exit 2               |
| [ZCode](https://zcode.z.ai/en/docs/hooks)                                                                                                                                | `~/.zcode/cli/config.json`, `hooks.events.PreToolUse`                             | `zcode`     | exit 2               |
| [Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-configuration) and [Copilot in VS Code](https://code.visualstudio.com/docs/copilot/customization/hooks) | `~/.copilot/hooks/*.json`, `preToolUse`                                           | `copilot`   | `permissionDecision` |
| [Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks)                                                                                           | `hooks: pre_tool_call` in its `config.yaml`                                       | `hermes`    | `decision: block`    |
| [Pi](https://github.com/badlogic/pi-mono), [OpenCode](https://opencode.ai/docs/build/plugins/migrate-v1)                                                                 | an extension that starts the file                                                 | `plain`     | exit 2               |

It covers the mail tools here, `gws`, `gam`, `curl` to a mail, calendar or sharing API, `sendmail` and its like, `osascript` to Mail, Outlook and Calendar, `orca google`, `m365` and others, compose links (`mailto:`, Gmail, Outlook), inline code, here-documents, the files that a command runs whatever their name (also by `source`, and a script in the home folder that is called by its name alone), mail programs that such a script starts, a known mail program behind one that the guard does not know (`vault run x --`, `setsid`, `parallel`, `find -exec`), shells in shells and `ssh`, and mail, calendar, sharing and browser tools of MCP servers.

With `no-sending` these ways to send are refused for everybody: Gmail's send calls, `gws`, `gam`, `orca google`, SMTP, `sendmail`, mail services, Mail and Outlook by script, MCP send tools, commands for `at` and `crontab`, and a click on Send where the call names the mail page. With `confirm-drafts` the ways to make a draft past this plugin's mail tool are refused, and an old copy of the tool, which does not know these checks. Invitations and sharing notices are not sending in this sense; they are judged by the rules for covered people only.

**Programs that may send.** Only those in a `send-program` line, by their full path: the owner writes it, and the list is empty by default. A program without such a line is refused when its code can send, also for other work and also when it is committed: an agent can write and commit a script. Without the hash the line trusts whatever the file holds later. The rules for covered people still count for the addresses that stand in the call or the code.

A line opens all that the program does, its sending and drafting included.

**The same program in another worktree.** Programs write their data beside themselves, so run the copy of the worktree that you work in, never the one of another checkout. A line also covers the same path in every other worktree of its repository, when the content is a version that stood at that path on `origin/main`, the newest or an older one. Git is asked on this computer, without the network. Every other content is refused there, also a committed one, and so is a copy outside the repository. The refusal says so:

- You did not change it: `git fetch origin`, and bring the branch up to date. The version can be merged and not known here yet.
- You changed it: test it with its test file. A live run waits for the merge, or is the owner's decision.

With a hash in the line the hash decides, in every worktree. Not seen: a changed module that an unchanged program loads, a file that `git checkout` or another program replaces in the same command, and somebody who moves `origin/main` on this computer by hand.

**Checking a file is not running it.** Linters, formatters, type checkers and compilers (`ruff`, `tsc`, `prettier`, `python3 -m py_compile`, `node --check`, `bash -n`), and programs that read or copy, go on, whatever the file names. What they load themselves, such as a plugin or a configuration, is read like a program. A test runner does run code, so there the line is the file's name: a test by the runner's own convention (`test_x.py`, `x.test.ts`) goes on, because a test of mail code has to name the mail library; any other file given to `pytest` or `bun test` is read like one that is run, and so are a test that the same command writes and one with `live`, `e2e`, `smoke` or `prod` as a word of its name. A test run by `python3` or `bun` itself is run. What stays open is a file with an ordinary test's name that really sends, and one that the runner finds by itself. The list is in [`hooks/lib/file-work.ts`](../hooks/lib/file-work.ts).

**A script written and run in one command** is judged by the text that the command writes: here-documents, `echo`, `printf`, `tee`, `cat`, copies and groups, into any file name.

**When the guard cannot judge.** A rules file that is broken or lost refuses whatever looks like mail and lets other work go on. So does a call that cannot be read, or that takes longer than five seconds: agent programs wait ten seconds and then go on without an answer. 200 KB of text take some hundredths of a second; the worst input that the tests try stays below four seconds.

**False alarms that stay.** A one-off script that only names `smtplib` and calls any `.send(` is refused, and so is code that only reads the folder of records. So is a script that only prints a usage text with such a command in it. Write such text with the Write or Edit tool.

Without those two lines, for a one-off command to Gmail even an allowed sender is refused, because Gmail may replace it and nobody would see that; the mail tool checks it. An MCP tool that answers a conversation, or sends a draft by its id, is refused for everybody: it cannot be seen there who takes part. Use the mail tool.

## What is not covered

- A mailbox in the browser or in a mail program when a person, or an agent that only clicks and types, works there without the address and the mail page standing in one call.
- A program started in a way that hides what it does: a task runner (`npm run`, `make`, `moon`), a script that loads another file as a module, a compiled program, a file above 2 MB, a command outside the home folder that sends by itself, text put together from pieces or encoded, a recipient that a script reads from a file or database, and a script that another program writes in the same command (a download, an archive, `python3` writing a file).
- Text typed into a shell that is already running (Codex `write_stdin`, `tmux send-keys`, `orca terminal send`).
- An AI service that sends on its own servers, such as a connector in a web chat or a scheduled cloud agent. No hook runs there.
- A sender that is set in a repository's own program is believed when it stands in the code, although Gmail could replace it.
- Changes to an existing calendar event that name no guest.
- Services that run without an agent. Nothing of this touches them.
- A click on Send when the call does not name the mail page, for example by the number of an element, and Send in an open mail program.
- A session that was open before the guard was installed, until it is started again.
- A hook that the program itself does not run: switched off, not trusted, over its time limit, or in Claude Code without `bun`. These programs then go on with the call. The mail tool still refuses by itself.
- Whoever may write files can change the rules file or the guard. This stops mistakes, not an attack.

## The owner's confirmation

1. The agent runs the draft command. Without a confirmation it ends with exit 9 and prints a card: From with name and address, To, Cc, Bcc, Reply-To, subject, the attachments by name and hash, a hash of the text, whether it is a new mail, a reply or a forward, and the covered people in the conversation.
2. The agent puts the card to the owner with the question tool, unchanged. The owner answers once; there is no second step.
3. Claude Code hands question and answer to [`hooks/draft-confirmation-card.ts`](../hooks/draft-confirmation-card.ts), which writes the record. It counts only when the question, its answers and their order are those of the tool, and when the owner wrote no note beside the answer: "yes, but ..." is no yes to this draft.
4. The same command makes the draft. The record is good for all that the card names, for one draft and for 30 minutes, and is used up before the draft is made. Its content is deleted then, and a record that nobody used at the next draft after its time.

**A sender that a rule does not allow.** The card begins with `WRONG SENDER FOR THIS MAIL`, the rule, the people because of whom it counts, and the allowed domains. The ordinary yes is not among its answers. First stand the allowed senders of the mailbox, at most two (or, when it has none, a no that asks for the right mailbox), then no draft, and last the exception, in words of its own and with the address. Choosing an allowed sender confirms the draft from that one. A record without this warning does not count for such a draft.

What no confirmation can change is refused before the owner is asked: a sender on the never list, and one that the mailbox does not own.

**The text is not confirmed.** When it is another one than the card stood for, the draft is made and the output says `Text: CHANGED since the owner confirmed this draft`. The owner reads the draft before pressing Send.

**How strong it is.** It is for mistakes: a forgotten, wrong or default sender has no record. It is not proof of a person. Whatever runs as the owner's user can write the same file, start the hook with a made-up answer, or change the rules file. The guard refuses some plain ways to do that: writing into the folder of records, starting the hook by hand, and a card that comes with its answer filled in. It cannot refuse all of them.

**The strongest form** is `confirm-key`: then only a record counts that the owner's key has signed, and `confirm-draft.ts sign <card.json>` shows the card in a terminal and asks for the touch. The touch takes the place of the card, so it is still one step; for a sender against a rule the owner also types its address. The key has to be one that asks for a touch each time, such as a Secure Enclave key in Secretive with "require authentication", and one that is used for nothing else. The code cannot see that setting. What stays open then: a touch given without reading, and a changed rules file.

**Programs without this card.** Of the programs above only Claude Code hands an answer to a hook. The Telegram bot makes no drafts at all (`scripts/lib/read-only.ts`). Codex, Gemini, ZCode, Copilot and Pi can make a draft only when a record is there already, from a Claude Code session or with `confirm-key`. The answer to an item in Orca's bot list makes no record either: Orca's command line does not say who gave it.

## Tests

`scripts/sender-rules.test.ts` (the decision, the file, the real programs against a fake Gmail), `scripts/draft-confirmation.test.ts` (card, record, comparison), `hooks/mail-sender-guard.test.ts` (commands, tools, every program's format), `hooks/no-sending.test.ts`, `hooks/named-program.test.ts` (a named program in other worktrees), `hooks/what-got-through.test.ts` (what a review got past the first version, and the time on long input) and `hooks/written-and-checked.test.ts` (scripts written and run in one command; checking and testing a file). None can reach Google.
