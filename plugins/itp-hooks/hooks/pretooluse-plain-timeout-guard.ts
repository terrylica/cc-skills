#!/usr/bin/env bun
/**
 * PreToolUse:Bash guard: plain `timeout` (no `--foreground`).
 *
 * Denies a Bash command that runs `timeout` / `gtimeout` without `--foreground`. A plain `timeout`
 * puts its child in a new process group, so an interrupt no longer reaches the child. Fix:
 * `timeout --foreground <duration> <command>`, or background the command with `&` and kill it by
 * PID. Detection (shell-aware, never a substring match): lib/plain-timeout-detector.ts.
 *
 * Escape: `# PLAIN-TIMEOUT-OK: <reason of 10+ characters>` anywhere in the command; its use is
 * logged. Spoke: docs/plain-timeout-guard.md. Fails open on its own errors.
 */

import {
  type EscapeHatchMarkerDetectionConfiguration,
  hasFileWideEscapeHatchMarkerInContent,
} from "./lib/escape-hatch-marker-detection-iter107.ts";
import { findPlainTimeouts } from "./lib/plain-timeout-detector.ts";
import { allow, createHookLogger, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const PLAIN_TIMEOUT_ESCAPE_HATCH: Pick<
  EscapeHatchMarkerDetectionConfiguration,
  "markerNameTokenIncludingSuffix" | "requireMinimumReasonCharacterCountAfterColonOrZeroForOptional"
> = {
  markerNameTokenIncludingSuffix: "PLAIN-TIMEOUT-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

const logger = createHookLogger("plain-timeout-guard");

export function explainPlainTimeout(asWritten: readonly string[]): string {
  return [
    "[PLAIN TIMEOUT GUARD] Blocked a `timeout` without `--foreground`.",
    asWritten.map((w) => `  ${w}`).join("\n"),
    "Why: a plain `timeout` runs its child in a NEW process group, so an interrupt reaches `timeout` " +
      "but no longer the child, which keeps running after you cancel.",
    "Fix:\n" +
      "  timeout --foreground <duration> <command>\n" +
      "or background the command and kill it by PID:\n" +
      '  <command> & pid=$!; …; kill "$pid"',
    "Spoke: plugins/itp-hooks/docs/plain-timeout-guard.md\n" +
      "Override with `# PLAIN-TIMEOUT-OK: <>=10-character reason>` in the command.",
  ].join("\n\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("PLAIN-TIMEOUT-GUARD");
  if (!input) return;
  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") return allow();
  const command = tool_input.command || "";
  if (!command.includes("timeout")) return allow();
  const findings = findPlainTimeouts(command);
  if (findings.length === 0) return allow();
  if (hasFileWideEscapeHatchMarkerInContent(command, PLAIN_TIMEOUT_ESCAPE_HATCH)) {
    logger.info("PLAIN-TIMEOUT-OK escape used", { invocations: findings.map((f) => f.asWritten) });
    return allow();
  }
  return deny(explainPlainTimeout(findings.map((f) => f.asWritten)));
}

if (import.meta.main) {
  main().catch((err) => {
    // Fail OPEN: a guard that blocks work when its own logic throws is worse than the bug it prevents.
    trackHookError("pretooluse-plain-timeout-guard", err instanceof Error ? err.message : String(err));
    allow();
  });
}
