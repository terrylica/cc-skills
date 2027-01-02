# Draft-integrity guards

> The six layers standing between a composed message and a Gmail draft, what each one is **observed** to do, and how each was caught not doing it.
>
> **Hub**: [gmail-commander CLAUDE.md](../CLAUDE.md)

This file replaces ten documents (~2,000 lines) written on 2026-07-28/29 that described these
guards as working. Two of the three did not work. The documents cited each other and nothing
else, so the citations read as corroboration while the whole cluster rested on nobody having run
the code. They were deleted rather than corrected — see [Why one file](#why-one-file).

## The rule these guards keep re-teaching

**A guard nobody has watched FIRE — and nobody has watched STAY SILENT on good input — is not
known to work.** Both directions, or it does not count.

Reading a guard tells you what its author intended. Only running it tells you what it does. Every
defect below was invisible to review and obvious within one execution:

| Guard                     | Believed             | Actually did                                                                                               | Found by                     |
| ------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Layer 2 mojibake detector | blocked mojibake     | matched the **legitimate** em dash `e2 80 94` and missed real mojibake `c3 a2 c2 80 c2 94` — inverted      | running it on a good subject |
| Layer 4 read-back verify  | verified every draft | read `fetchedDraft.payload`; the API returns `{message:{payload}}` — failed open on **every** draft        | running it on a real draft   |
| Layer 3 test gate         | refused red suites   | cached on the **builder's** mtime, so a broken _test file_ took a stale "pass" hit and permitted the write | deliberately breaking a test |

Three for three. The pattern is not that these particular guards were unlucky; it is that a guard
is the one kind of code whose failure mode is silence, so "no complaints" is indistinguishable
from "not running".

## The layers

Layers 1 to 3 hang off `hooks/gmail-draft-guard.sh` and `hooks/gmail-mojibake-detector.sh`, wired as global `PreToolUse(Bash)` hooks in `hooks/hooks.json`. Layers 4 to 6 run inside `scripts/gmail-draft.ts` after the draft is uploaded, against what Gmail stored.

### Layer 1 — canonical-builder enforcement (2026-07-23)

Blocks ad-hoc Gmail drafts-API writes so every draft goes through `scripts/gmail-draft.ts`.

Gmail re-encodes ingested `text/plain` and hard-folds lines at ~72 columns, so hand-rolled drafts
show forced mid-paragraph breaks in the compose window. The builder is structurally immune: it
unwraps paragraphs and emits `multipart/alternative` with a `text/html` part.

- Detection is deliberately **coarse** — any `POST|PUT|PATCH` token in a drafts-API command
  blocks. A precise regex was defeated by quote-escaping variants; a rare false positive is a
  loud pointer to the right tool, not damage.
- Read-only `GET` passes. There is no escape for a raw write (since 2026-12-31), and one way through for a helper on this computer, [below](#approved-sockets-a-local-helper-that-an-administrator-vouches-for-2027-01-02); `GMAIL_DRAFT_ADHOC_OK=1` only opens a local build of the builder. A program of yours that writes drafts itself runs only when the owner named it in a `send-program` line ([sender-rules](./sender-rules.md)); on a computer without that file a committed, unchanged one still runs with the variable.
- **Fails open** on parse errors — advisory infrastructure must never wedge a session.

A copy of the builder other than the installed marketplace one is refused when its path and one of `--account`, `--body` or `--from` stand anywhere in one call, also when both are only text. For text, use the Edit or Write tool or leave the options out. Known limits, not refused: an option in quotes, and the bare script name after a change into its folder.

#### Approved sockets: a local helper that an administrator vouches for (2027-01-02)

On some computers an administrator runs a local helper that holds the mailbox sign-in, only creates and changes drafts, refuses to send, and checks the sender itself. Agents reach it with `curl --unix-socket`. Layer 1 lets that one call through when the socket is on a list, and nothing else. Without a list nothing changes.

**The list** is `/etc/gmail-commander/draft-sockets.txt`: one absolute socket path per line, made of letters, digits and `_ . / : @ % + , = -`. Blank lines and lines that begin with `#` are ignored.

```text
# the draft helper
/run/example-drafts.sock
```

It counts only when the file and its folder belong to root and neither the group nor others can write them (file 644, folder 755), neither is a link, and the file is an ordinary one of at most 64 KB. In every other case, and with one line that is not understood, the guard answers as if there were no list. No variable and no option moves the path, because an agent could set it. On macOS the rights are the ordinary ones; an access control list that root added is not seen.

**The command** is one `curl` and nothing around it:

```bash
curl -sS --unix-socket /run/example-drafts.sock -X POST http://localhost/gmail/v1/users/me/drafts --json @draft.json
curl -sS --unix-socket /run/example-drafts.sock -X PUT http://localhost/gmail/v1/users/me/drafts/<id> -H "Content-Type: application/json" -d @draft.json
```

| Part   | Exactly                                                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| socket | `--unix-socket <path>`, equal to a line of the list, character by character                                                                    |
| create | `-X POST` with `http://localhost/gmail/v1/users/me/drafts`                                                                                     |
| change | `-X PUT` with the same address and `/<id>` (letters, digits, `-`, `_`)                                                                         |
| body   | `--json @<file>` without a header, or `-d @<file>` or `--data-binary @<file>` with `-H "Content-Type: application/json"`; never standard input |
| output | `-s` or `-sS`, or neither                                                                                                                      |

Each option stands once, in any order, as a word of its own, plain or quoted as a whole, with spaces between the words. Everything else is decided by the rule above, as if there were no list: a second command or address, a pipe, redirect, variable, glob, backslash, line break or comment, any other option, `/send`, `DELETE`, and an assignment or program in front. Name the file with the characters above; inside quotes it can hold spaces.

**The administrator vouches for the helper.** The plugin no longer checks these drafts: not the sender, the format, the read-back or an earlier version that lingers. So the helper must refuse to send and must check the sender itself. Put its socket in a folder where only the helper and root can write, or another program can take its place.

**The sender rules stand above the list.** [`mail-sender-guard.ts`](./sender-rules.md) judges the same call by itself and does not know the list. Without a rules file it lets the call through. With `confirm-drafts` it refuses every such draft. `no-sending` refuses what sends, not a draft, so alone it lets the call through. A `rule` for certain people refuses it when it finds one of them in the body file.

**Not seen:** a `.curlrc` in the home folder, which curl reads by itself and which can add options, and what the helper does with the call. The code is [`hooks/lib/draft-sockets.ts`](../hooks/lib/draft-sockets.ts): it compares the whole text with this form and never works out what a command does. Keep it that way. Tests, both directions: `hooks/draft-sockets.test.ts`.

### Layer 2 — mojibake detector

Blocks draft writes whose body carries UTF-8-read-as-Latin-1 corruption (`—` → `â€"`).

The byte signature is the whole point, and getting it backwards is what made this guard worse
than useless for a day:

| Bytes               | Meaning                                                  |
| ------------------- | -------------------------------------------------------- |
| `e2 80 94`          | a **correct** UTF-8 em dash — must NOT match             |
| `c3 a2 c2 80 c2 94` | UTF-8 em dash re-encoded through Latin-1 — real mojibake |
| `c3 83 c2 ...`      | double-encoded variant                                   |

So the test is `c3 a2 c2` / `c3 83 c2`, never a bare `e2 80`. The original matched `e2 80` and
would have blocked the client draft it was written to protect.

### Layer 3 — builder test gate (2026-07-29)

Runs `bun test scripts/gmail-draft.test.ts` before permitting a draft write and **refuses on
failure**. Added because the Subject-encoding function shipped with no test at all.

- **Fails closed** on a red suite or a missing test runner. A broken builder is worse than
  blocked mail, and a missing runner is a misconfiguration worth surfacing.
- The verdict is cached so a batch of drafts does not re-run the suite per message. The cache key
  is a digest of path+size+mtime over **every** `*.ts` under `scripts/` — builder, test file, and
  every sibling module the suite imports. Keying it on the builder alone was the bug above.
- Only a **pass** is cached. A red suite is re-run every time, so the gate opens the moment it
  goes green — on evidence, not on an expiring record.
- Escape hatch: `GMAIL_DRAFT_TEST_GATE_SKIP=1`.

Since 2026-12-25 the gate also runs `body-lists.test.ts`, the suite for what counts as a list, and refuses when any of its suites is missing (`bun test` exits 0 when only some of the paths it is given exist).

### Before upload — list items match the body (2026-12-25)

`findListProblems` (`scripts/body-lists.ts`) reads the finished html before any Gmail call and refuses with exit 1 when its `<li>` items differ in number, words or order from the list items written in the body, or when a paragraph opening with a greeting or title is not a `<p>` with the same words. With `--html` it refuses only a greeting of the body shown as a list item. Why: the splitter took any one to three letters and a full stop for a list marker, so "Dr. Example," reached recipients with a bullet in front of it, and no check compared the structure of the html with the source. The item comparison shares its rule with the splitter, so it catches a renderer that disagrees with the rule; the greeting half uses its own word list and catches the rule itself going wrong again. Proven both ways: the builder's output passes, and the old rendering of a titled greeting is refused by both halves.

### Layer 4 — post-write read-back

After creating a draft, `scripts/gmail-draft.ts` fetches it back and asserts the Subject header
decodes to exactly what was asked for. This is the only layer that inspects what Gmail _stored_
rather than what we _sent_.

Since 2026-10-30 it also checks attachments. With `--attach` the text parts sit one level down, inside the multipart/alternative that is the first child of multipart/mixed, so the read-back searches the leaf parts rather than the top level (searching the top level alone would report a correct message as broken). Each stored attachment is downloaded and its SHA-256 compared with the file that was sent; names and order must match too. Proven both ways on 2026-10-30: unit tests fail when the size check or the mixed wrapper is broken on purpose, and a live draft's attachment hash matched.

Since 2026-12-03 it also checks quotations (`findQuotationProblems`), on the stored html AND the stored plain part: every `<blockquote>` carries `font-style:italic`, every inline quotation the body marked `<q>"…"</q>` sits in `<i>` or `<em>` in the html with its quote marks beside it, and neither part carries a `<q>` or `&lt;q&gt;` marker beyond those the body wrote inside code spans. The checker builds the `<i>` form itself rather than calling the renderer, so a renderer that stops italicising cannot also change what is expected. The plain part is compared with its whitespace collapsed because Gmail may fold its lines; whitespace is not the property under test here. The same check runs on the parts as built, before any network call. Proven both ways: unit tests fail when the renderer drops `<i>`, the plain renderer leaks the marker, or any one of the three verifier checks is disabled.

The Gmail `drafts.get` response nests the message: `{id, message: {payload: {headers: [...]}}}`.
Reading `fetchedDraft.payload` yields `undefined`, the header scan finds nothing, and the check
passes vacuously. It failed open on every draft it ever "verified".

### Layer 5 — one draft per thread (2026-07-30)

After creating (and, with `--replace`, deleting the superseded draft), `scripts/gmail-draft.ts` lists the drafts and refuses with exit 1 when the new draft's thread holds more than one. A delete that reports success against the wrong id, or an earlier revision nobody cleaned up, is caught by asking Gmail what is there now rather than trusting the two calls. It cannot see an earlier copy of a NEW message, which starts its own thread: that is Layer 6.

### Layer 6 — no earlier version lingers (2026-11-21)

After the read-back, `scripts/gmail-draft.ts` reads every draft in the account (`lingering-drafts.ts`, at most 500) and compares them with the new one **as Gmail stored it**. Same sender, a shared recipient and the same subject (Braille Tally cells, `Re:`, case and spacing ignored) is an earlier version: `--prune-superseded` deletes it and re-lists to prove it is gone; otherwise the run exits 3 naming it. Same sender and recipient with another subject is reported as `related`. `scripts/gmail-drafts-audit.ts --keep-file <manifest> [--prune]` is the sweep for a whole batch.

Why: new messages start their own threads, so the per-thread invariant (Layer 5 in `gmail-draft.ts`) cannot see an earlier copy of one. A re-ranked batch left an outdated cover draft next to its replacement until a manual sweep found it.

Proven both ways on 2026-11-21, live: the first version compared the From that was _asked for_ and found nothing, because Gmail rewrites a From that is not a send-as alias to the account's own address. Compared with the stored draft, three throwaway drafts whose subjects differed only in their tally gave exit 3 naming the earlier ones, and `--prune-superseded` deleted all of them and exited 0. The batch audit, run against a real manifest, kept the five drafts in play and flagged nothing among 18. The suite (`lingering-drafts.test.ts`) runs in the Layer 3 gate with the builder's own.

## Verification log

Both directions, observed rather than inferred. Re-run these after touching any guard.

**2026-07-29 — Layer 3, all six paths:**

| #   | Input                       | Expected   | Observed   |
| --- | --------------------------- | ---------- | ---------- |
| 1   | healthy builder, cold cache | permit (0) | permit (0) |
| 2   | healthy builder, warm cache | permit (0) | permit (0) |
| 3   | **broken test, warm cache** | refuse (1) | refuse (1) |
| 4   | test restored               | permit (0) | permit (0) |
| 5   | unrelated bash command      | permit (0) | permit (0) |
| 6   | ad-hoc drafts-API POST      | block (2)  | block (2)  |

Row 3 is the one that matters: before the fingerprint fix it returned permit (0).

Reproduce:

```bash
cd ~/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander
P='{"tool_input":{"command":"bun scripts/gmail-draft.ts --account a --body b --from c --to d --subject e"}}'
cp scripts/gmail-draft.test.ts /tmp/gd.test.bak
printf '\ntest("temporary", () => { expect(1).toBe(2); });\n' >> scripts/gmail-draft.test.ts
echo "$P" | bash hooks/gmail-draft-guard.sh; echo "expect 1, got $?"
cp /tmp/gd.test.bak scripts/gmail-draft.test.ts          # ALWAYS restore
echo "$P" | bash hooks/gmail-draft-guard.sh; echo "expect 0, got $?"
```

**Layer 2** — assert a subject containing a real em dash passes and one containing `c3 a2 c2`
blocks. A detector that only ever sees bad input cannot tell you it is not blocking everything.

**Layer 1** — assert a drafts-API `POST` blocks and a `GET` passes.

## Why one file

The ten predecessors split by artifact (`HARDENING-ARCHITECTURE`, `HARDENING-COMPLETE`,
`HARDENING-SUMMARY`, `VERIFICATION-REPORT`, two different `HARDENING-LAYERS`, …) rather than by
reader question, so each new pass wrote a new file instead of correcting an old one, and none was
reachable from `CLAUDE.md`. Their content was also not merely redundant but **wrong**: they
asserted three working layers when two were broken.

Two of them, `scripts/LAYER1-VERIFICATION-PROOF.ts` and `test-layer1-proof.ts`, were near-identical
`console.log` scripts that no runner executed. Every property they asserted is now a real test in
`scripts/gmail-draft.test.ts`, which `bun test` runs and Layer 3 gates.

If a guard changes, change this file in the same commit, and re-run the table above.

## 2026-07-30 — the guards were right and the draft was still corrupt

A day after the hardening above, an email to the client was staged with three evidence bullets
welded into one run-on paragraph and an em dash in the subject delivered as `â€”`. Both bugs were
already fixed. Both fixes were already installed. Neither ran.

**The nine hardening commits existed in exactly one place** — the installed marketplace clone at `~/.claude/plugins/marketplaces/cc-skills`. They were never pushed to origin and never present in the `~/work/cc-skills` checkout. The draft was staged by invoking the builder at the `~/work` path, nine commits behind, and it re-introduced both defects verbatim.

Three separate things had to be true for that to reach a client, and each is now closed:

| what failed                        | why it was possible                                        | closed by                                                 |
| ---------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| the fix was not where the code ran | nine commits unpushed, in one directory                    | pushed; the working checkout is synced                    |
| the stale copy was invokable       | the guard allowed any path ending `scripts/gmail-draft.ts` | the guard names the installed COPY, not just the filename |
| the corruption passed verification | the read-back compared bodies after collapsing whitespace  | see below                                                 |

**The verification failure is the one worth internalising.** The check said `matches: True`. It
compared the staged body against the source after `" ".join(text.split())` — which collapses exactly
the newlines that had been destroyed. It could not have failed, for any input, on this defect. A
read-back that normalises away the property under test is not evidence; it is a second copy of the
assumption. Structural assertions replaced it: count the `<li>`, assert no paragraph contains `". - "`,
decode the subject and look for the mojibake marker, and list the thread to prove exactly one draft.

**The guard itself was wrong in both directions, twice, in one day.** Its write detector was
`grep -qE '(POST|PUT|PATCH)'` over the whole command: case-sensitive, so `curl -X put .../drafts`
sailed through, and substring-matching, so a read-only GET was blocked because the same line contained
`echo "…the failed PUT?"`. Blocking reads while permitting writes is worse than no guard — it trains
the operator to reach for `GMAIL_DRAFT_ADHOC_OK=1` by reflex, and then the hatch is already in their
fingers when the guard is right. Then the fix itself rejected `~/.claude/...`, the exact command the
guard's own error message prints, and blocked `bun test` on the builder. Both were caught by
dogfooding within minutes, and both are now in the probe.

`hooks/gmail-draft-guard.probe.sh` asserts its cases in both directions, and `gmail-draft-guard.test.ts` runs it in the unit suite. Run it after ANY change to the guard, through the unit test: `bun test hooks/gmail-draft-guard.test.ts` (the probe's own argument strings would trip the guard if the script were started by itself).

**`drafts.update` was tried and rejected on evidence.** Replacing a draft in place would avoid the
window in which two drafts exist and would keep the id stable. Measured against the live account:
HTTP 200 on a standalone draft, HTTP 400 `Message not a draft` on a threaded reply, for all four
request shapes. Almost every client draft is a threaded reply. Create-then-delete stays; the delete
failure is now fatal rather than swallowed, and the thread is listed afterwards to prove exactly one
draft remains.
