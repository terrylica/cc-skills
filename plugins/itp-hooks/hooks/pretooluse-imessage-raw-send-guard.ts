#!/usr/bin/env bun
/**
 * PreToolUse:Bash guard: an iMessage or SMS sent around imsg-say.
 *
 * Every agent-sent iMessage goes through the one sender, tlg's `imsg-say` (owner, 2026-12-13): it adds the provenance
 * footer (`via … · cc:<8 hex> · im:<6 hex>`), mints the im: reference before the send, writes the request ledger and
 * confirms the row in chat.db. This guard denies the doors around it: `imsg send` (and the other sending subcommands),
 * `imessage-reply` without --dry-run, `osascript` telling Messages to send, `shortcuts run` of a messaging shortcut, and
 * inline interpreter code that runs one of those. Reading (`imsg history`, `imsg chats`, sqlite3 on chat.db) passes.
 * Detection (shell-aware, never a substring match): lib/imessage-raw-send-detector.ts.
 *
 * Escape: `# IMSG-RAW-SEND-OK: <reason>`, with a reason of 10+ characters, anywhere in the command; its use
 * and reason are logged. Spoke: docs/imessage-raw-send-guard.md. Fails open on its own errors.
 */

import {
  type EscapeHatchMarkerDetectionConfiguration,
  hasFileWideEscapeHatchMarkerInContent,
} from "./lib/escape-hatch-marker-detection-iter107.ts";
import { findRawImessageSends, type RawSendFinding } from "./lib/imessage-raw-send-detector.ts";
import { allow, createHookLogger, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const IMSG_RAW_SEND_ESCAPE_HATCH: Pick<
  EscapeHatchMarkerDetectionConfiguration,
  "markerNameTokenIncludingSuffix" | "requireMinimumReasonCharacterCountAfterColonOrZeroForOptional"
> = {
  markerNameTokenIncludingSuffix: "IMSG-RAW-SEND-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

const MARKER = IMSG_RAW_SEND_ESCAPE_HATCH.markerNameTokenIncludingSuffix;

const logger = createHookLogger("imessage-raw-send-guard");

export function explainRawImessageSend(findings: readonly RawSendFinding[]): string {
  return [
    "[IMESSAGE RAW SEND GUARD] Blocked an iMessage/SMS sent around imsg-say.",
    findings.map((f) => `  ${f.route}: ${f.asWritten}`).join("\n"),
    "Why: every agent-sent iMessage carries the provenance footer (via … · cc:<8 hex> · im:<6 hex>) and a ledger line, " +
      "and is confirmed in chat.db. Only imsg-say does all three; a raw send leaves a message nobody can trace.",
    "Fix: write the body to a file (no footer, no im: ref; the sender adds them) and run\n" +
      '  bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to <E.164|email> --text-file body.txt [--item <ref>] --dry-run\n' +
      "then the same without --dry-run. imsg-say does everything imsg send did for an agent:\n" +
      "  an attachment: --file <path> (one per send; with or without --text-file)\n" +
      "  a group chat:  --chat-guid <guid> | --chat-id <rowid> | --chat-identifier <chat…> instead of --to\n" +
      "  a threaded reply: `imsg-say reply --to-guid <guid>` (or --to-rowid), one-to-one chats only.",
    `Spoke: plugins/itp-hooks/docs/imessage-raw-send-guard.md\nOverride with \`# ${MARKER}: <>=10-character reason>\` in the command (logged).`,
  ].join("\n\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("IMESSAGE-RAW-SEND-GUARD");
  if (!input) return;
  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") return allow();
  const command = tool_input.command || "";
  const findings = findRawImessageSends(command);
  if (findings.length === 0) return allow();
  if (hasFileWideEscapeHatchMarkerInContent(command, IMSG_RAW_SEND_ESCAPE_HATCH)) {
    const reason = new RegExp(`${MARKER}:\\s*([^\\n]*)`).exec(command)?.[1]?.trim();
    logger.info(`${MARKER} escape used`, { reason, routes: findings.map((f) => f.route), invocations: findings.map((f) => f.asWritten) });
    return allow();
  }
  return deny(explainRawImessageSend(findings));
}

if (import.meta.main) {
  main().catch((err) => {
    // Fail OPEN: a guard that blocks work when its own logic throws is worse than the bug it prevents.
    trackHookError("pretooluse-imessage-raw-send-guard", err instanceof Error ? err.message : String(err));
    allow();
  });
}
