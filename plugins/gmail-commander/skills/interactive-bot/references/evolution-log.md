# Evolution Log

> **Convention**: Reverse chronological order (newest on top, oldest at bottom). Prepend new entries.

---

## 2027-01-01: A list that is not complete is shown with its reason

**Trigger**: The bot took exit 8 of the `gmail` program, "this list may not be complete", for a failure. On Google's MCP connection one mail with a file is enough for it, so hardly any list could be shown.

**Fix**: `listOf` in `scripts/lib/gmail-client.ts` takes the results and the reason of such an answer. Every list says the reason, for the model too. An answer without a reason shows nothing.

**Files**: `SKILL.md`, `scripts/lib/gmail-client.ts`, `scripts/lib/mail-filter.ts`

---

## 2026-12-31: The bot only reads mail

**Trigger**: The bot wrote drafts without asking who the sender is, and let the model choose one.

**Fix**: `/compose`, `/reply`, `/abort`, the Reply buttons, the draft tool of the model and the draft functions of the bot's Gmail client are gone. The command table, the tool count and the source map say so.

**Files**: `SKILL.md`, `scripts/bot.ts`, `scripts/lib/`

---

## 2026-09-26: Describe the deployed bot instead of a local daemon

**Trigger**: "Running Manually" told agents to start `scripts/bot.ts` from a laptop directory, which now competes with the deployed Restate tenant for the bot token. The command table also omitted `/abort`, and the References section linked three files that never existed.

**Fix**: Added where the bot runs and the one-consumer-per-token warning, a preflight that checks `buildBot` is still exported, `/abort` in the command table, and a source map pointing at the real files in place of the missing references.

**Files**: `SKILL.md`

---

## 2026-02-26: Initial Evolution Log

**Status**: Skill is in use and maintained. Track improvements here.

### Purpose

This evolution log tracks updates to the skill. Each entry should note:

- What changed (content, structure, tooling)
- Why it changed (bug fix, feature request, best practice)
- Files affected

### How to Use

1. When updating SKILL.md or references, add an entry here with the date
2. Keep entries reverse-chronological (newest first)
3. Link to ADRs or GitHub issues when relevant
4. Reference specific line changes when helpful

---
