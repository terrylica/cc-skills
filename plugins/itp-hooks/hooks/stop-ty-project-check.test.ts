import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Stop hook must act only on its own session's gate: never run for another
// session's edits, never delete another session's gate.
// Every run is hermetic: a private gate directory (CLAUDE_TY_EDIT_GATE_DIR) and a fake
// `ty` on PATH that records that it was invoked, so no live session state is touched
// and no real type checker runs.

const STOP_HOOK = join(import.meta.dir, "stop-ty-project-check.ts");
const SESSION_A = "session-a-0000";
const SESSION_B = "session-b-1111";

// Verbatim stdout of `ty check . --output-format gitlab --exit-zero`, ty 1.5.0, for a.py = `x: int = "a"`.
const BT = "`";
const REAL_TY_REPORT = String.raw`[
  {
    "check_name": "invalid-assignment",
    "description": "invalid-assignment: Object of type ${BT}Literal[\"a\"]${BT} is not assignable to ${BT}int${BT}",
    "severity": "major",
    "fingerprint": "77ae48826b9bcd8b",
    "location": {
      "path": "a.py",
      "positions": {
        "begin": {
          "line": 1,
          "column": 10
        },
        "end": {
          "line": 1,
          "column": 13
        }
      }
    }
  }
]`;

let root: string;
let gateDir: string;
let projectDir: string;
let fakeBinDir: string;
let tyRanMarker: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stop-ty-gate-"));
  gateDir = join(root, "gates");
  projectDir = join(root, "project");
  fakeBinDir = join(root, "bin");
  tyRanMarker = join(root, "ty-ran");
  mkdirSync(gateDir);
  mkdirSync(projectDir);
  mkdirSync(fakeBinDir);
  writeFileSync(join(projectDir, "a.py"), "x: int = 1\n");
  installFakeTy({ stdout: REAL_TY_REPORT });
});

/** A stand-in `ty` that prints what it is given; the texts below are copied from real runs. */
function installFakeTy({ stdout = "", stderr = "", exitCode = 0 }): void {
  writeFileSync(join(root, "stdout"), stdout);
  writeFileSync(join(root, "stderr"), stderr);
  const fakeTy = join(fakeBinDir, "ty");
  writeFileSync(
    fakeTy,
    `#!/bin/sh\n: > "${tyRanMarker}"\ncat "${root}/stdout"\ncat "${root}/stderr" >&2\nexit ${exitCode}\n`,
  );
  chmodSync(fakeTy, 0o755);
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gate(sessionId: string): string {
  return join(gateDir, `${sessionId}.edited`);
}

function runStopHook(payload: Record<string, unknown>): string {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_TY_EDIT_GATE_DIR: gateDir,
    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
  };
  delete env.CLAUDE_SESSION_ID;
  const run = Bun.spawnSync(["bun", STOP_HOOK], {
    cwd: projectDir,
    env,
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "Stop", ...payload })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode).toBe(0);
  return run.stdout.toString();
}

/**
 * The project check shares two machine-wide concurrency slots with live sessions' ty runs and SKIPS (not queues) when
 * both are busy, so allow a brief retry.
 */
function runStopHookUntilTyRan(sessionId: string): string {
  for (let attempt = 0; attempt < 3; attempt++) {
    writeFileSync(gate(sessionId), "");
    const out = runStopHook({ session_id: sessionId });
    if (existsSync(tyRanMarker)) return out;
    Bun.sleepSync(1000);
  }
  throw new Error("every ty slot stayed busy");
}

describe("stop-ty-project-check per-session gate", () => {
  test("session B's Stop does not run for, or delete, session A's gate", () => {
    writeFileSync(gate(SESSION_A), "");
    const out = runStopHook({ session_id: SESSION_B });
    expect(JSON.parse(out)).toEqual({});
    expect(existsSync(tyRanMarker)).toBe(false);
    expect(existsSync(gate(SESSION_A))).toBe(true);
  });

  test("with its own gate it runs and deletes only its own gate file", () => {
    writeFileSync(gate(SESSION_A), "");
    const out = runStopHookUntilTyRan(SESSION_B);
    expect(JSON.parse(out).additionalContext).toBe(
      '[TY] Project type check: 1 error(s), 0 warning(s) across 1 file(s)\n\n' +
        'a.py:1:10: error[invalid-assignment] Object of type `Literal["a"]` is not assignable to `int`',
    );
    expect(existsSync(gate(SESSION_B))).toBe(false);
    expect(existsSync(gate(SESSION_A))).toBe(true);
    expect(existsSync(gateDir)).toBe(true);
  });

  test("missing session_id skips the check and deletes nothing", () => {
    writeFileSync(gate(SESSION_A), "");
    const out = runStopHook({});
    expect(JSON.parse(out)).toEqual({});
    expect(existsSync(tyRanMarker)).toBe(false);
    expect(existsSync(gate(SESSION_A))).toBe(true);
  });
});

describe("stop-ty-project-check says when ty itself failed", () => {
  test("a clean report prints nothing", () => {
    installFakeTy({ stdout: "[]" });
    expect(JSON.parse(runStopHookUntilTyRan(SESSION_A))).toEqual({});
  });

  test("a broken configuration file (ty 1.5.0, exit 2)", () => {
    installFakeTy({
      stderr: "ty failed\n  Cause: /p/pyproject.toml is not a valid `pyproject.toml`\n  Cause: TOML parse error at line 1, column 9\n",
      exitCode: 2,
    });
    expect(JSON.parse(runStopHookUntilTyRan(SESSION_A)).additionalContext).toBe(
      "[TY] Project type check did not run: ty exited with 2: ty failed Cause: /p/pyproject.toml is not a valid `pyproject.toml` Cause: TOML parse error at line 1, column 9",
    );
  });

  test("no output at all is a failure, because a clean ty prints []", () => {
    installFakeTy({});
    expect(JSON.parse(runStopHookUntilTyRan(SESSION_A)).additionalContext).toContain("did not run");
  });
});
