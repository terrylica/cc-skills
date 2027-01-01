#!/usr/bin/env bun
/**
 * draft-confirmation-card — PostToolUse(AskUserQuestion): the owner's yes on a draft card becomes the record that the mail
 * tool asks for (scripts/gmail-cli/lib/draft-confirmation.ts). Claude Code hands over question and answer itself.
 *
 * Only an exact card with the exact yes counts: no free text, no other option, no changed word. Silent for every other
 * question. `mail-sender-guard.ts` refuses a question that comes with its answer already filled in, and the plain ways to
 * start this file or to write a record by hand.
 */
import { confirmedIn, payloadFor, writeRecord, type Answered } from "../scripts/gmail-cli/lib/draft-confirmation.ts";
import { loadSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";

if (import.meta.main) {
  try {
    const found = confirmedIn(JSON.parse(await Bun.stdin.text()) as Answered);
    const rules = found.length > 0 ? loadSenderRules() : null;
    if (rules?.confirm && rules.confirmKeys.length === 0) {
      for (const fields of found) writeRecord({ payload: payloadFor(fields) });
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "The owner's confirmation is recorded. Run the same draft command again, unchanged, within 30 minutes. It makes one draft; the owner sends it." } }));
    }
  } catch (e) {
    console.error(`draft-confirmation-card: nothing was recorded (${(e as Error).name})`);
  }
}
