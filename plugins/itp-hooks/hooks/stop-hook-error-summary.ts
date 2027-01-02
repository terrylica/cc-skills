#!/usr/bin/env bun
/**
 * stop-hook-error-summary.ts - Session-end hook error aggregate report
 *
 * Stop hook that reads hook-errors.jsonl for the current session and
 * outputs a summary if any errors occurred. Uses additionalContext for
 * informational, non-blocking output.
 *
 * Run by stop-orchestrator.ts, which forwards the Stop payload on stdin.
 */

import { getSessionErrors, sessionIdOf } from "./lib/hook-error-tracker.ts";

async function main(): Promise<void> {
  // The session comes from the Stop payload. Without one there is no way to tell whose errors these are: show none.
  const sessionId = sessionIdOf(JSON.parse(await Bun.stdin.text()));
  const errorsByHook = sessionId === null ? null : getSessionErrors(sessionId);

  if (errorsByHook === null || errorsByHook.size === 0) {
    // No errors this session - output empty JSON (no noise)
    console.log(JSON.stringify({}));
    return;
  }

  // Build summary
  let totalErrors = 0;
  const hookSummaries: string[] = [];

  for (const [hook, entries] of errorsByHook) {
    totalErrors += entries.length;
    const lastError = entries[entries.length - 1];
    // Truncate long messages
    const lastMsg =
      lastError.message.length > 60
        ? lastError.message.slice(0, 57) + "..."
        : lastError.message;
    hookSummaries.push(`  ${hook}: ${entries.length} errors — last: "${lastMsg}"`);
  }

  const summary = [
    `[hooks] Session error summary (${errorsByHook.size} hook${errorsByHook.size > 1 ? "s" : ""}, ${totalErrors} error${totalErrors > 1 ? "s" : ""}):`,
    ...hookSummaries,
    `Details: ~/.claude/logs/hook-errors.jsonl`,
  ].join("\n");

  // Output as Stop hook JSON with additionalContext
  const output = {
    additionalContext: summary,
  };

  console.log(JSON.stringify(output));
}

try {
  await main();
} catch {
  // Graceful degradation - summary failure must not block session end
  console.log(JSON.stringify({}));
}
