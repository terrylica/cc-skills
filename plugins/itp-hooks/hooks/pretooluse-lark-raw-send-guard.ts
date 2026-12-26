#!/usr/bin/env bun
/**
 * PreToolUse:Bash guard: a Lark message posted as the owner around lark-say.
 *
 * Every agent-sent Lark message posted as the owner goes through the one sender, tlg's `lark-say` (owner, 2026-12-13): it
 * adds the provenance footer (`via … · cc:<8 hex> · lk:<6 hex>`, italic), mints the lk: reference before the send, writes
 * the request ledger and reads the message back. This guard denies the doors around it: `lark-cli im +messages-send` and
 * `+messages-reply` as the user (or with no `--as`, since the default identity can be the user), `lark-cli api POST
 * /open-apis/im/v1/messages…` the same way, the owner's local `lark-send.mjs` / `lark-msg.mjs send|reply|quote|thread` and
 * `mcp-call.mjs call im.v1.message.create|reply`, and inline interpreter code that runs one of those. `--as bot`,
 * `--dry-run`, reads, forwards and recalls pass. Detection (shell-aware, never a substring match): lib/lark-raw-send-detector.ts.
 *
 * Escape: `# LARK-RAW-SEND-OK: <reason>`, with a reason of 10+ characters, anywhere in the command; its use and reason are
 * logged. Spoke: docs/lark-raw-send-guard.md. Fails open on its own errors.
 */

import {
  type EscapeHatchMarkerDetectionConfiguration,
  hasFileWideEscapeHatchMarkerInContent,
} from "./lib/escape-hatch-marker-detection-iter107.ts";
import { findRawLarkSends, type RawSendFinding } from "./lib/lark-raw-send-detector.ts";
import { allow, createHookLogger, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const LARK_RAW_SEND_ESCAPE_HATCH: Pick<
  EscapeHatchMarkerDetectionConfiguration,
  "markerNameTokenIncludingSuffix" | "requireMinimumReasonCharacterCountAfterColonOrZeroForOptional"
> = {
  markerNameTokenIncludingSuffix: "LARK-RAW-SEND-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

const MARKER = LARK_RAW_SEND_ESCAPE_HATCH.markerNameTokenIncludingSuffix;

const logger = createHookLogger("lark-raw-send-guard");

export function explainRawLarkSend(findings: readonly RawSendFinding[]): string {
  return [
    "[LARK RAW SEND GUARD] Blocked a Lark message posted as the owner around lark-say.",
    findings.map((f) => `  ${f.route}: ${f.asWritten}`).join("\n"),
    "Why: every agent-sent Lark message posted as the owner ends with the italic provenance footer " +
      "(via … · cc:<8 hex> · lk:<6 hex>), has a ledger line, and is read back to confirm it. Only lark-say does all three; " +
      "a raw send leaves a message nobody can trace.",
    "Fix: write the body to a file (no footer, no lk: ref; the sender adds them) and run\n" +
      '  bun "$(cc-plugin-root tlg)/scripts/lark-say.ts" send --chat-id oc_… --text-file body.md [--item <n>] --dry-run\n' +
      "then the same without --dry-run (--user-id ou_… for a person; `lark-say reply --message-id om_… [--reply-in-thread]`). " +
      "A message from the app itself: add --as bot.",
    `Spoke: plugins/itp-hooks/docs/lark-raw-send-guard.md\nOverride with \`# ${MARKER}: <>=10-character reason>\` in the command (logged).`,
  ].join("\n\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("LARK-RAW-SEND-GUARD");
  if (!input) return;
  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") return allow();
  const command = tool_input.command || "";
  const findings = findRawLarkSends(command);
  if (findings.length === 0) return allow();
  if (hasFileWideEscapeHatchMarkerInContent(command, LARK_RAW_SEND_ESCAPE_HATCH)) {
    const reason = new RegExp(`${MARKER}:\\s*([^\\n]*)`).exec(command)?.[1]?.trim();
    logger.info(`${MARKER} escape used`, { reason, routes: findings.map((f) => f.route), invocations: findings.map((f) => f.asWritten) });
    return allow();
  }
  return deny(explainRawLarkSend(findings));
}

if (import.meta.main) {
  main().catch((err) => {
    // Fail OPEN: a guard that blocks work when its own logic throws is worse than the bug it prevents.
    trackHookError("pretooluse-lark-raw-send-guard", err instanceof Error ? err.message : String(err));
    allow();
  });
}
