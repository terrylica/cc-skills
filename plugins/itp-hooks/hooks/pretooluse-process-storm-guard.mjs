#!/usr/bin/env bun
/**
 * PreToolUse hook: Process Storm Prevention Guard
 *
 * Refuses the few forms that really freeze a computer: a program that copies itself, an endless loop that starts
 * programs without waiting, gh inside a git credential helper, and full tool activation in .zshenv. The forms live in
 * process-storm-patterns.mjs, their incidents in ../docs/process-storm-guard.md.
 *
 * Usage:
 *   Installed via hooks.json in itp-hooks plugin
 *   Escape hatch: # PROCESS-STORM-OK comment
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { formatFindings, judgeCommand, judgeFile } from "./process-storm-patterns.mjs";
import { allow, deny, parseStdinOrAllow } from "./pretooluse-helpers.ts";
import { trackHookError } from "./lib/hook-error-tracker.ts";

// ============================================================================
// MAIN LOGIC
// ============================================================================

/** First line of the file on disk, so an edit of a script without an extension is known as shell. */
function firstLineOnDisk(path) {
  try {
    if (!statSync(path).isFile()) return ""; // a pipe or a device would block the hook
    const file = openSync(path, "r");
    try {
      const start = Buffer.alloc(200);
      return start.toString("utf8", 0, readSync(file, start)).split("\n", 1)[0];
    } finally {
      closeSync(file);
    }
  } catch {
    return ""; // a new file
  }
}

function findingsFor(toolName, toolInput) {
  if (toolName === "Bash") {
    return judgeCommand(toolInput.command || "");
  }
  const path = toolInput.file_path || "";
  if (toolName === "Write") return judgeFile(path, toolInput.content || "");
  if (toolName === "Edit") return judgeFile(path, toolInput.new_string || "", firstLineOnDisk(path));
  return [];
}

export async function main() {
  // Parse stdin JSON input (allow-on-error semantics)
  const input = await parseStdinOrAllow("PROCESS-STORM-GUARD");
  if (!input) return;

  const findings = findingsFor(input.tool_name, input.tool_input ?? {});
  if (findings.length === 0) {
    allow();
    return;
  }
  deny(formatFindings(findings));
}

// Run with error handling (always allow on error to avoid blocking)
// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((unhandledError) => {
  trackHookError("pretooluse-process-storm-guard", `Unhandled error: ${unhandledError.message}`);
  allow();
});
