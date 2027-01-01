#!/usr/bin/env bun
/**
 * draft-confirmation-card — PostToolUse(AskUserQuestion): the owner's answer on a draft card becomes the record that the
 * mail tool asks for (scripts/gmail-cli/lib/draft-confirmation.ts). Claude Code hands over question and answer itself.
 *
 * Only an exact card with one of its own confirming answers counts: no free text, no changed word, no other order of the
 * answers, and no note beside it. Silent for every other question. `mail-sender-guard.ts` refuses a question that comes
 * with its answer already filled in, and some plain ways to start this file or to write a record by hand, not all.
 */
import { confirmedIn, notedIn, payloadFor, writeRecord, type Answered } from "../scripts/gmail-cli/lib/draft-confirmation.ts";
import { loadSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";

if (import.meta.main) {
  try {
    const input = JSON.parse(await Bun.stdin.text()) as Answered;
    const found = confirmedIn(input);
    if (notedIn(input)) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Nothing is recorded, because the owner wrote a note beside the answer. Do what the note says, and put the new card to the owner." } }));
    const rules = found.length > 0 ? loadSenderRules() : null;
    if (rules?.confirm && rules.confirmKeys.length === 0) {
      for (const fields of found) writeRecord({ payload: payloadFor(fields) });
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `The owner's confirmation is recorded, for a draft with --from ${found.map((f) => f.from.address).join(" and ")}${found.some((f) => f.outside.length > 0) ? ", as an exception to a sender rule" : ""}. Run the same draft command again with exactly that sender, within 30 minutes. It makes one draft; the owner sends it.` } }));
    }
  } catch (e) {
    console.error(`draft-confirmation-card: nothing was recorded (${(e as Error).name})`);
  }
}
