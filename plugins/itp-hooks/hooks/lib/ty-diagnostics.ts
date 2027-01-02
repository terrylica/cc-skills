/**
 * Reads what one `ty check --output-format gitlab` run said, for both ty hooks.
 *
 * ty's GitLab Code Quality report is JSON whose shape GitLab defines, so it survives the changes of ty's wording that
 * broke the hooks before: they counted ": error:" in the concise text, ty prints "a.py:1:10: error[rule] ...", and so
 * the Stop check found "no diagnostics" in every project. A clean run prints `[]`, never nothing.
 *
 * Every result is one of three. Only a parsed, empty report is "clean"; a crash, a rejected option, a broken
 * configuration file or output that is not the report is "failed", with ty's own words as the reason.
 */

import type { AsyncSubprocessExecutionResult } from "./posttooluse-subhook-async-helpers-iter95.ts";

/**
 * ty prints about 450 bytes of JSON per diagnostic, so the helper's 256 KiB default would cut the report of a project
 * with 600 of them. This holds about 18,000.
 */
export const TY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** One diagnostic can quote a whole inferred type; the location and the rule come first and survive the cut. */
const MAX_LINE_LENGTH = 240;
const MAX_FAILURE_REASON_LENGTH = 300;

export type TyOutcome =
  | { kind: "clean" }
  | { kind: "diagnostics"; counts: string; fileCount: number; lines: string[] }
  | { kind: "failed"; reason: string };

/** The fields used here of one GitLab Code Quality issue. */
interface GitLabIssue {
  check_name: string;
  description: string;
  severity: string;
  location?: { path?: string; positions?: { begin?: { line?: number; column?: number } } };
}

type Level = "error" | "warning" | "info";

/** ty writes warnings as "minor" and notes as "info"; everything else ("major", "critical") is an error. */
function levelOf(issue: GitLabIssue): Level {
  if (issue.severity === "minor") return "warning";
  return issue.severity === "info" ? "info" : "error";
}

function cut(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Same form as ty's own concise output: `a.py:1:10: error[invalid-assignment] ...`. */
function renderIssue(issue: GitLabIssue): string {
  const begin = issue.location?.positions?.begin;
  const path = issue.location?.path;
  const where = path ? `${path}:${begin?.line ?? 1}:${begin?.column ?? 1}: ` : "";
  const prefix = `${issue.check_name}: `;
  const text = issue.description.startsWith(prefix) ? issue.description.slice(prefix.length) : issue.description;
  return cut(`${where}${levelOf(issue)}[${issue.check_name}] ${text.replace(/\s+/g, " ")}`, MAX_LINE_LENGTH);
}

function isGitLabIssue(value: unknown): value is GitLabIssue {
  if (typeof value !== "object" || value === null) return false;
  const { check_name, description, severity } = value as Record<string, unknown>;
  return typeof check_name === "string" && typeof description === "string" && typeof severity === "string";
}

function parseReport(stdoutText: string): GitLabIssue[] | null {
  try {
    const parsed: unknown = JSON.parse(stdoutText);
    return Array.isArray(parsed) && parsed.every(isGitLabIssue) ? parsed : null;
  } catch {
    return null;
  }
}

/** The first lines ty printed about its own failure, on one line. */
function ownWords(result: AsyncSubprocessExecutionResult, report: GitLabIssue[] | null): string {
  const text = report?.length ? report.map((issue) => issue.description).join("\n") : result.stderrText || (report ? "" : result.stdoutText);
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return lines.length > 0 ? `: ${cut(lines.slice(0, 3).join(" "), MAX_FAILURE_REASON_LENGTH)}` : "";
}

/**
 * Judge a finished run. The caller has already handled "not installed", "skipped", "timed out" and "memory kill".
 * ty exits 0 (clean, or --exit-zero), 1 (diagnostics), 2 (bad option or configuration) or 101 (a bug in ty).
 */
export function readTyOutcome(result: AsyncSubprocessExecutionResult): TyOutcome {
  const report = parseReport(result.stdoutText);
  if (result.exitCode === null) return { kind: "failed", reason: "ty was stopped by a signal" };
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    return { kind: "failed", reason: `ty exited with ${result.exitCode}${ownWords(result, report)}` };
  }
  if (report === null) {
    return { kind: "failed", reason: `ty's output is not the JSON report asked for${ownWords(result, report)}` };
  }
  if (report.length === 0) {
    return result.exitCode === 0 ? { kind: "clean" } : { kind: "failed", reason: "ty exited with 1 but reported nothing" };
  }

  const byLevel: Record<Level, GitLabIssue[]> = { error: [], warning: [], info: [] };
  for (const issue of report) byLevel[levelOf(issue)].push(issue);
  const notes = byLevel.info.length > 0 ? `, ${byLevel.info.length} note(s)` : "";
  return {
    kind: "diagnostics",
    counts: `${byLevel.error.length} error(s), ${byLevel.warning.length} warning(s)${notes}`,
    fileCount: new Set(report.map((issue) => issue.location?.path).filter(Boolean)).size,
    // Errors first, so that a cut list never hides an error behind warnings.
    lines: [...byLevel.error, ...byLevel.warning, ...byLevel.info].map(renderIssue),
  };
}

/** The first `maxLines` lines, and how many were left out. */
export function capTyLines(lines: readonly string[], maxLines: number): string {
  if (lines.length <= maxLines) return lines.join("\n");
  return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length} in total, first ${maxLines} shown)`;
}
