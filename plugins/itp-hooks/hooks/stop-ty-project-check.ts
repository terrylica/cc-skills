#!/usr/bin/env bun
/**
 * Stop hook: ty project-wide type check with subprocess resource guards
 *
 * Runs `ty check .` on session exit to catch cross-file type errors
 * that per-file PostToolUse checks miss.
 *
 * Only runs when:
 * 1. Python files were edited in THIS session: the Stop payload's `session_id` names a
 *    gate file `<session_id>.edited` that exists (lib/ty-edit-gate.ts). Other sessions'
 *    gates are never read and never deleted; only this session's file is removed.
 *    A missing or unsafe session_id skips the check (fail open, delete nothing).
 * 2. ty is installed
 * 3. CWD is a Python project (pyproject.toml or *.py files present)
 *
 * ─── Incident 2026-07-31 ─────────────────────────────────────────────────────
 *
 * The previous sync implementation had NO resource guard. This Stop hook runs on
 * session exit, so multiple concurrent sessions exiting could trigger several
 * whole-tree `ty check .` runs simultaneously — exactly the pattern that caused
 * 2026-07-30 to freeze the machine (four concurrent runs, 73 GB combined, kernel
 * jetsam named ty as largestProcess). Incident this machine: one unguarded Stop-hook
 * run reached 14.4 GB and was killed by the kernel at 17 minutes. The fix: use the
 * async spawn path with full resource guards — machine-wide concurrency slots,
 * RSS watchdog, and kernel-enforced CPU ceiling — reusing the infrastructure from
 * the iter-95 shared helper and iter-124 watchdog.
 *
 * This now mirrors the per-file PostToolUse check (which IS guarded) rather than
 * being a separate unguarded path. Duration is wrong axis; memory and concurrency
 * are the layers that matter.
 *
 * Python version: no --python-version is passed (see lib/stop-ty-project-check-args.ts).
 * ty resolves ty.toml → project.requires-python → active env → its 3.14 default, which
 * is exactly "Python 3.14 default — repo pin wins" (#157).
 * Uses --exit-zero to prevent non-zero exit codes from failing the hook.
 *
 * Output: { additionalContext: "..." } for stop-orchestrator.ts, which writes it to stderr: informational, it
 * never blocks a turn and never enters Claude's context. A failure of ty itself is reported the same way.
 * Fail-open everywhere -- outputs {} on any error, never blocks session end.
 */

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  executeBunSubprocessAsyncWithAbortSignalCooperativeTimeoutAndConcurrentStreamDrainAndMaxBufferGuardrail,
} from "./lib/posttooluse-subhook-async-helpers-iter95";
import { TY_PROJECT_CHECK_ARGS } from "./lib/stop-ty-project-check-args";
import { TY_MAX_OUTPUT_BYTES, capTyLines, readTyOutcome } from "./lib/ty-diagnostics";
import { tyEditGateFilePathForSession } from "./lib/ty-edit-gate";

// --- Constants ---

const MAX_DIAGNOSTIC_LINES = 10;
// Below the 15 s after which stop-orchestrator.ts kills this whole hook: a kill from there would leave ty running
// and its timeout unreported.
const TY_SUBPROCESS_TIMEOUT_MILLISECONDS = 12000;

// --- Main ---

/** `session_id` from the Stop payload (a common input field), or undefined if unparseable. */
function readSessionIdFromStopPayload(payloadText: string): unknown {
  try {
    const parsed = JSON.parse(payloadText);
    return typeof parsed === "object" && parsed !== null ? parsed.session_id : undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  // Check gate: were Python files edited in THIS session? Without a session id there is
  // no way to tell our gate from another session's, so skip rather than guess.
  const gateFilePath = tyEditGateFilePathForSession(
    readSessionIdFromStopPayload(await Bun.stdin.text()),
  );
  if (gateFilePath === null || !existsSync(gateFilePath)) {
    console.log(JSON.stringify({}));
    return;
  }

  // Check if this is a Python project
  const cwd = process.cwd();
  let isPythonProject = false;
  try {
    if (existsSync(join(cwd, "pyproject.toml"))) {
      isPythonProject = true;
    } else {
      const entries = readdirSync(cwd);
      isPythonProject = entries.some((f) => f.endsWith(".py"));
    }
  } catch {
    // Can't read CWD -- skip
    console.log(JSON.stringify({}));
    return;
  }

  if (!isPythonProject) {
    cleanup(gateFilePath);
    console.log(JSON.stringify({}));
    return;
  }

  // Check if ty is installed
  const tyCheck = Bun.spawnSync(["which", "ty"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  if (tyCheck.exitCode !== 0) {
    // ty not installed -- skip silently (no install reminder from Stop hooks)
    cleanup(gateFilePath);
    console.log(JSON.stringify({}));
    return;
  }

  // Remove this session's gate before the run, not after it: if this hook is killed meanwhile, the same slow check
  // must not come back at the end of every later turn.
  cleanup(gateFilePath);

  // Run ty check on the entire project via the guarded async spawn path
  const tyExecutionResult =
    await executeBunSubprocessAsyncWithAbortSignalCooperativeTimeoutAndConcurrentStreamDrainAndMaxBufferGuardrail(
      [...TY_PROJECT_CHECK_ARGS],
      {
        cwd,
        timeoutMs: TY_SUBPROCESS_TIMEOUT_MILLISECONDS,
        maxBufferBytes: TY_MAX_OUTPUT_BYTES,
        // Incident 2026-07-31: one unguarded Stop-hook run reached 14.4 GB and was killed by
        // the kernel at 17 minutes old. Multiple concurrent sessions exiting would spawn
        // several whole-tree checks simultaneously — the exact pattern that caused 2026-07-30
        // to freeze the machine (73 GB across 4 concurrent runs). This guard bounds memory and
        // concurrency via the same mechanism the per-file PostToolUse check uses, reusing the
        // iter-95 shared helper and iter-124 watchdog.
        residentMemoryGuardedToolName: "ty",
      },
    );

  // Handle resource-guard outcomes
  if (tyExecutionResult.skippedBecauseConcurrencySlotsBusy) {
    // Every slot busy; a concurrent session's check is already running. This is safe — we
    // skip rather than queue, and a type check is advisory.
    console.log(JSON.stringify({}));
    return;
  }

  if (tyExecutionResult.killedForExceedingMemoryCeiling) {
    // The watchdog SIGKILLed this for exceeding the 1500 MB ceiling. This is not a normal
    // failure to swallow; silence is how 2026-07-30 recurred after its own reboot.
    const peakMB = tyExecutionResult.observedPeakResidentMegabytes ?? 0;
    const summary = `[TY] Project type check MEMORY LIMIT exceeded (peak ${peakMB} MB). ` +
      `Upgrade ty or report to https://github.com/astral-sh/ty/issues/4147`;
    console.log(JSON.stringify({ additionalContext: summary }));
    return;
  }

  if (tyExecutionResult.timedOut) {
    // The subprocess was aborted. This is less severe than a memory kill but
    // still worth reporting to the operator.
    console.log(JSON.stringify({ additionalContext: `[TY] Project type check timed out (${TY_SUBPROCESS_TIMEOUT_MILLISECONDS / 1000}s)` }));
    return;
  }

  const outcome = readTyOutcome(tyExecutionResult);
  if (outcome.kind === "clean") {
    console.log(JSON.stringify({}));
    return;
  }
  const summary =
    outcome.kind === "failed"
      ? `[TY] Project type check did not run: ${outcome.reason}`
      : `[TY] Project type check: ${outcome.counts} across ${outcome.fileCount} file(s)\n\n${capTyLines(outcome.lines, MAX_DIAGNOSTIC_LINES)}`;
  console.log(JSON.stringify({ additionalContext: summary }));
}

/** Remove ONLY this session's gate file; other sessions' gates must survive. */
function cleanup(gateFilePath: string): void {
  try {
    rmSync(gateFilePath, { force: true });
  } catch {
    // Cleanup failure is non-critical
  }
}

try {
  // Async main
  await main();
} catch {
  // Fail-open -- Stop hook must never block session end
  console.log(JSON.stringify({}));
}
