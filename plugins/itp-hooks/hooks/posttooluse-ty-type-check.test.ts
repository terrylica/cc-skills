/**
 * Tests for posttooluse-ty-type-check.ts when ty is NOT installed, and when it is but fails.
 *
 * Run with: bun test plugins/itp-hooks/hooks/posttooluse-ty-type-check.test.ts
 *
 * Measured 2026-10-17 on a host without ty: every Python write surfaced
 * "/bin/sh: 1: exec: ty: not found" as a hook error. The guarded spawn runs the tool through
 * `sh -c 'ulimit -t N; exec "$@"'`, so a missing binary was sh's exit 127, never `spawnFailed`,
 * and the classifier reported the shell's message as ty diagnostics. A missing tool must produce
 * at most one install advisory per session, and silence after that.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { executeBunSubprocessAsyncWithAbortSignalCooperativeTimeoutAndConcurrentStreamDrainAndMaxBufferGuardrail as spawnGuarded } from "./lib/posttooluse-subhook-async-helpers-iter95.ts";
import { classifyTyPythonTypeCheckOnEditedFileForPostToolUseOrchestrator as classify } from "./posttooluse-ty-type-check.ts";

// Not under a temp directory: the classifier skips throwaway scripts in /tmp by design.
const fixtureDir = join(import.meta.dir, `.ty-missing-fixture-${process.pid}`);
const pyFile = join(fixtureDir, "module.py");
const savedPath = process.env.PATH;

beforeAll(() => {
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(pyFile, "x: int = 1\n");
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("a missing guarded tool is spawnFailed, not a diagnostic", () => {
  test("the guarded spawn of a program that does not exist reports spawnFailed", async () => {
    const result = await spawnGuarded(["definitely-not-installed-zz9", "check"], {
      timeoutMs: 2000,
      residentMemoryGuardedToolName: "definitely-not-installed-zz9",
    });
    expect(result.spawnFailed).toBe(true);
    expect(result.stdoutText).toBe("");
  });

  test("an installed guarded tool still runs and reports its exit code", async () => {
    const result = await spawnGuarded(["sh", "-c", "exit 3"], { timeoutMs: 2000, residentMemoryGuardedToolName: "sh" });
    expect(result.spawnFailed).toBe(false);
    expect(result.exitCode).toBe(3);
  });
});

describe("posttooluse ty check with ty absent", () => {
  test("first edit: one install advisory; later edits in the same session: silence", async () => {
    process.env.PATH = "/nonexistent-bin-dir-zz9";
    const sessionId = `ty-missing-test-${process.pid}-${Date.now()}`;
    const input = { tool_name: "Write", tool_input: { file_path: pyFile }, session_id: sessionId } as never;
    try {
      const first = await classify(input);
      const second = await classify(input);
      expect(first.kind).toBe("additional_context");
      if (first.kind === "additional_context") {
        expect(first.message).toContain("not installed");
        expect(first.message).not.toContain("exec: ty: not found");
      }
      expect(second.kind).toBe("noop");
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe("posttooluse ty check with a stand-in ty", () => {
  const binDir = join(fixtureDir, "bin");

  /** Texts and exit codes are copied from real runs of ty 1.5.0. */
  function installFakeTy(stdout: string, stderr: string, exitCode: number): void {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "stdout"), stdout);
    writeFileSync(join(binDir, "stderr"), stderr);
    writeFileSync(join(binDir, "ty"), `#!/bin/sh\ncat "${binDir}/stdout"\ncat "${binDir}/stderr" >&2\nexit ${exitCode}\n`);
    chmodSync(join(binDir, "ty"), 0o755);
  }

  /**
   * The message of one real hook process (a changed PATH reaches a spawned ty only that way). ty's two machine-wide
   * slots can be busy with live sessions; the check is then skipped, so retry.
   */
  function messageOf(sessionId: string): string | null {
    for (let attempt = 0; attempt < 3; attempt++) {
      const run = Bun.spawnSync(["bun", join(import.meta.dir, "posttooluse-ty-type-check.ts")], {
        env: { ...process.env, PATH: `${binDir}:${savedPath}`, CLAUDE_TY_EDIT_GATE_DIR: join(fixtureDir, "gates") },
        stdin: Buffer.from(JSON.stringify({ tool_name: "Write", tool_input: { file_path: pyFile }, session_id: sessionId })),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = run.stdout.toString().trim();
      if (out !== "") return JSON.parse(out).reason;
      Bun.sleepSync(500);
    }
    return null;
  }

  test("diagnostics are counted and shown", () => {
    const report = [
      {
        check_name: "invalid-assignment",
        description: 'invalid-assignment: Object of type `Literal["a"]` is not assignable to `int`',
        severity: "major",
        fingerprint: "77ae48826b9bcd8b",
        location: { path: "module.py", positions: { begin: { line: 1, column: 10 }, end: { line: 1, column: 13 } } },
      },
    ];
    installFakeTy(JSON.stringify(report, null, 2), "", 1);
    expect(messageOf(`ty-fake-${process.pid}-${Date.now()}`)).toBe(
      '[TY] 1 error(s), 0 warning(s) in module.py:\n\nmodule.py:1:10: error[invalid-assignment] Object of type `Literal["a"]` is not assignable to `int`',
    );
  });

  test("a failure of ty itself is said once per session, not after every edit", () => {
    installFakeTy("", "ty failed\n  Cause: /p/pyproject.toml is not a valid `pyproject.toml`\n", 2);
    const sessionId = `ty-fake-failure-${process.pid}-${Date.now()}`;
    expect(messageOf(sessionId)).toContain("not being type-checked: ty exited with 2: ty failed Cause: /p/pyproject.toml");
    expect(messageOf(sessionId)).toBe(null);
  });
});
