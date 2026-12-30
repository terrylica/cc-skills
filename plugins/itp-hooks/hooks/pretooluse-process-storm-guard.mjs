#!/usr/bin/env bun
/**
 * PreToolUse hook: Process Storm Prevention Guard
 *
 * Refuses the few forms that really freeze a computer: a program that copies itself, a loop that starts programs
 * without waiting, gh inside a git credential helper, and full tool activation in .zshenv. The forms live in
 * process-storm-patterns.mjs, their incidents in ../docs/process-storm-guard.md.
 *
 * Usage:
 *   Installed via hooks.json in itp-hooks plugin
 *   Escape hatch: the comment `# PROCESS-STORM-OK: <reason of 10 characters or more>`
 */

import { formatFindings, judgeCommand, judgeFile } from "./process-storm-patterns.mjs";
import { allow, deny, parseStdinOrAllow } from "./pretooluse-helpers.ts";
import { trackHookError } from "./lib/hook-error-tracker.ts";

function findingsFor(tool, { command = "", file_path: path = "", content = "", new_string: added = "" }) {
  if (tool === "Bash") return judgeCommand(command);
  if (tool === "Write") return judgeFile(path, content);
  return tool === "Edit" ? judgeFile(path, added) : [];
}

export async function main() {
  // Parse stdin JSON input (allow-on-error semantics)
  const input = await parseStdinOrAllow("PROCESS-STORM-GUARD");
  if (!input) return;

  const findings = findingsFor(input.tool_name, input.tool_input ?? {});
  if (findings.length === 0) allow();
  else deny(formatFindings(findings));
}

// Run with error handling (always allow on error to avoid blocking)
// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((unhandledError) => {
  trackHookError("pretooluse-process-storm-guard", `Unhandled error: ${unhandledError.message}`);
  allow();
});
