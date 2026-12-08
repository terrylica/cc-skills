#!/usr/bin/env bun
/**
 * PreToolUse:Bash guard: long jobs must go through pueue (opt-in per host).
 *
 * On a shared GPU workstation a training run, a backfill, a whole-suite pytest, a release build or
 * a big download started straight from the agent's shell is how process storms start: no memory cap,
 * no queue, no way to find it again. This guard denies those commands and points at `pueue add`
 * (with `memjob` or `systemd-run` for the memory cap). Detection: lib/long-job-outside-pueue-detector.ts.
 *
 * OFF BY DEFAULT. A host opts in with either
 *   ITP_HOOKS_REQUIRE_PUEUE=1                            (env var; any other non-empty value turns it off)
 *   ${XDG_CONFIG_HOME:-~/.config}/itp-hooks/require-pueue   (an empty file is enough)
 * the same env-then-config-file pattern as ITP_REMOTE_HOSTS in pueue-local-guard.
 *
 * Escape: `# LONG-JOB-OK: <reason of 10+ characters>` anywhere in the command; its use is logged.
 * Spoke: docs/long-job-pueue-guard.md. Fails open on its own errors.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type EscapeHatchMarkerDetectionConfiguration,
  hasFileWideEscapeHatchMarkerInContent,
} from "./lib/escape-hatch-marker-detection-iter107.ts";
import { findLongJobsOutsidePueue, type LongJobFinding } from "./lib/long-job-outside-pueue-detector.ts";
import { allow, createHookLogger, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const LONG_JOB_ESCAPE_HATCH: Pick<
  EscapeHatchMarkerDetectionConfiguration,
  "markerNameTokenIncludingSuffix" | "requireMinimumReasonCharacterCountAfterColonOrZeroForOptional"
> = {
  markerNameTokenIncludingSuffix: "LONG-JOB-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

const logger = createHookLogger("long-job-pueue-guard");

/** Has this host opted in? The env var wins when set and non-empty; otherwise the config file decides. */
export function requirePueueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const fromEnv = env.ITP_HOOKS_REQUIRE_PUEUE;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return /^(?:1|true|yes|on)$/i.test(fromEnv.trim());
  const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  try {
    return existsSync(join(configHome, "itp-hooks", "require-pueue"));
  } catch {
    return false;
  }
}

const KIND_LABEL: Record<LongJobFinding["kind"], string> = {
  pytest: "a whole-suite pytest run",
  "training-script": "a training / backfill script",
  "cargo-release-build": "a release build",
  download: "a long download",
};

export function explainLongJobs(findings: readonly LongJobFinding[]): string {
  return [
    "[LONG JOB PUEUE GUARD] Blocked a long job started outside pueue (this host requires pueue for them).",
    findings.map((f) => `  ${f.asWritten}  (${KIND_LABEL[f.kind]})`).join("\n"),
    "Queue it, with a memory cap, and read the result later:\n" +
      "  pueue add -- <memjob or systemd-run wrapper> <command>\n" +
      "Do not wrap the repository gate: `moon run repo:check` / `moon run <project>:check` already caps pytest.",
    "Spoke: plugins/itp-hooks/docs/long-job-pueue-guard.md\n" +
      "Override with `# LONG-JOB-OK: <>=10-character reason>` in the command.",
  ].join("\n\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("LONG-JOB-PUEUE-GUARD");
  if (!input) return;
  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") return allow();
  const command = tool_input.command || "";
  if (!command || !requirePueueEnabled()) return allow();
  const findings = findLongJobsOutsidePueue(command);
  if (findings.length === 0) return allow();
  if (hasFileWideEscapeHatchMarkerInContent(command, LONG_JOB_ESCAPE_HATCH)) {
    logger.info("LONG-JOB-OK escape used", { invocations: findings.map((f) => f.asWritten) });
    return allow();
  }
  return deny(explainLongJobs(findings));
}

if (import.meta.main) {
  main().catch((err) => {
    // Fail OPEN: a guard that blocks work when its own logic throws is worse than the bug it prevents.
    trackHookError("pretooluse-long-job-pueue-guard", err instanceof Error ? err.message : String(err));
    allow();
  });
}
