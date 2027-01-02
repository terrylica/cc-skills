# Evolution Log

> **Convention**: Reverse chronological order (newest on top, oldest at bottom). Prepend new entries.

---

## 2027-01-02: The caller says where Claude starts

**Trigger**: A deployment ran in `/`. Claude Code lists its working folder at every start, also without tools and settings, so it walked the whole disk, and macOS asked the person at the screen for access to the data of other apps.

**Fix**: `buildBot({ claudeStart })` gives the working folder and all variables of each Claude. It is asked before each start; when it throws, none starts. Without it nothing changes.

**Files**: `scripts/lib/claude-start.ts`, `scripts/lib/agent-router.ts`, `scripts/lib/commands.ts`, `scripts/bot.ts`

---

## 2027-01-01: The code answers a request to write a mail

**Trigger**: Asked to draft a mail, the model wrote one into the chat. The rule stood only in its instructions, and the text before each question told it to focus only on the request. Its mail tools were also not named as allowed, so a current Claude Code refused all of them.

**Fix**: `scripts/lib/writing-request.ts` decides in code, a tool for the model ends such a question, `list_drafts` answers questions about drafts, and `allowedTools` names exactly the tools of the bot.

**Files**: `SKILL.md`, `scripts/lib/agent-router.ts`, `scripts/lib/writing-request.ts`, `scripts/lib/gmail-client.ts`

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
