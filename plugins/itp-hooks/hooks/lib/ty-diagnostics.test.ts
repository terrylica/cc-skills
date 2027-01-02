import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AsyncSubprocessExecutionResult } from "./posttooluse-subhook-async-helpers-iter95.ts";
import { capTyLines, readTyOutcome } from "./ty-diagnostics.ts";

function run(stdoutText: string, exitCode: number | null, stderrText = ""): AsyncSubprocessExecutionResult {
  return { exitCode, stdoutText, stderrText, spawnFailed: false, timedOut: false };
}

function issue(severity: string, rule: string, line: number, path = "a.py"): object {
  return {
    check_name: rule,
    description: `${rule}: message`,
    severity,
    location: { path, positions: { begin: { line, column: 2 } } },
  };
}

describe("readTyOutcome", () => {
  test("[] with exit 0 is the only clean result", () => {
    expect(readTyOutcome(run("[]", 0))).toEqual({ kind: "clean" });
    expect(readTyOutcome(run("[]", 1)).kind).toBe("failed");
    expect(readTyOutcome(run("", 0)).kind).toBe("failed");
    expect(readTyOutcome(run('{"not": "a report"}', 0)).kind).toBe("failed");
    expect(readTyOutcome(run('[{"severity": "major"}]', 1)).kind).toBe("failed");
  });

  test("counts by severity, puts errors first, and keeps ty's concise form", () => {
    const report = JSON.stringify([issue("minor", "warn-rule", 1), issue("info", "note-rule", 2), issue("major", "err-rule", 3, "b.py")]);
    expect(readTyOutcome(run(report, 1))).toEqual({
      kind: "diagnostics",
      counts: "1 error(s), 1 warning(s), 1 note(s)",
      fileCount: 2,
      lines: ["b.py:3:2: error[err-rule] message", "a.py:1:2: warning[warn-rule] message", "a.py:2:2: info[note-rule] message"],
    });
  });

  test("a diagnostic about the project has no location, and a long one is cut", () => {
    const report = JSON.stringify([{ check_name: "io", description: `io: ${"x".repeat(1000)}`, severity: "critical", location: { path: "" } }]);
    const outcome = readTyOutcome(run(report, 1));
    if (outcome.kind !== "diagnostics") throw new Error(outcome.kind);
    expect(outcome.lines[0]).toStartWith("error[io] xxx");
    expect(outcome.lines[0]).toHaveLength(240);
    expect(outcome.fileCount).toBe(0);
  });

  test("ty's own failures carry ty's own words", () => {
    // ty 1.5.0 with an unknown option; then a crash; then a kill.
    expect(readTyOutcome(run("", 2, "error: unexpected argument '--nope' found\n\n  tip: a similar argument exists: '--ignore'"))).toEqual({
      kind: "failed",
      reason: "ty exited with 2: error: unexpected argument '--nope' found tip: a similar argument exists: '--ignore'",
    });
    expect(readTyOutcome(run("[]", 101))).toEqual({ kind: "failed", reason: "ty exited with 101" });
    expect(readTyOutcome(run("[", null))).toEqual({ kind: "failed", reason: "ty was stopped by a signal" });
  });

  test("the installed ty still prints the report both hooks read", () => {
    if (Bun.which("ty") === null) return;
    const dir = mkdtempSync(join(tmpdir(), "ty-report-"));
    writeFileSync(join(dir, "a.py"), 'x: int = "a"\n');
    const real = Bun.spawnSync(["ty", "check", ".", "--output-format", "gitlab"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    rmSync(dir, { recursive: true });
    const outcome = readTyOutcome(run(real.stdout.toString(), real.exitCode, real.stderr.toString()));
    expect(outcome).toMatchObject({ kind: "diagnostics", counts: "1 error(s), 0 warning(s)", fileCount: 1 });
  });
});

test("capTyLines says how many lines it left out", () => {
  expect(capTyLines(["a", "b"], 2)).toBe("a\nb");
  expect(capTyLines(["a", "b", "c"], 2)).toBe("a\nb\n... (3 in total, first 2 shown)");
});
