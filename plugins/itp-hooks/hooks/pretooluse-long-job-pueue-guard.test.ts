/**
 * Tests for pretooluse-long-job-pueue-guard. They SPAWN THE REAL HOOK. The guard is off unless the
 * host opts in, so every spawn pins ITP_HOOKS_REQUIRE_PUEUE and XDG_CONFIG_HOME explicitly.
 * Allow cases carry the weight: ordinary short commands must never be blocked.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK_PATH = new URL("./pretooluse-long-job-pueue-guard.ts", import.meta.url).pathname;
const emptyConfigHome = mkdtempSync(join(tmpdir(), "long-job-guard-cfg-"));
const optedInConfigHome = mkdtempSync(join(tmpdir(), "long-job-guard-optin-"));
mkdirSync(join(optedInConfigHome, "itp-hooks"));
writeFileSync(join(optedInConfigHome, "itp-hooks", "require-pueue"), "");
afterAll(() => {
  rmSync(emptyConfigHome, { recursive: true, force: true });
  rmSync(optedInConfigHome, { recursive: true, force: true });
});

type Env = Record<string, string>;
const ON: Env = { ITP_HOOKS_REQUIRE_PUEUE: "1", XDG_CONFIG_HOME: emptyConfigHome };

async function runHook(command: string, env: Env, toolName = "Bash") {
  const proc = Bun.spawn(["bun", HOOK_PATH], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ITP_HOOKS_REQUIRE_PUEUE: "", ...env },
  });
  proc.stdin.write(JSON.stringify({ tool_name: toolName, tool_input: { command } }));
  await proc.stdin.end();
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(stdout);
  return {
    decision: parsed.hookSpecificOutput.permissionDecision as string,
    reason: (parsed.hookSpecificOutput.permissionDecisionReason ?? "") as string,
  };
}
const on = (command: string) => runHook(command, ON);

describe("denies a long job started outside pueue (host opted in)", () => {
  const cases = [
    "python3 train_model.py --epochs 50",
    "python scripts/backfill_ticks.py",
    "uv run python train.py",
    "uv run --with torch train.py",
    "uv run python -m pkg.training.main",
    "python -m pkg.train",
    "nohup python sweep_hparams.py &",
    "pytest",
    "pytest tests/",
    "python -m pytest",
    "uv run pytest -x -q",
    "uvx pytest",
    "cargo build --release",
    "cargo +nightly build -r",
    "aria2c -x16 https://example.com/big.tar",
    "huggingface-cli download org/model",
    "hf download org/model",
    "wget -c https://example.com/big.tar",
    "wget --mirror https://example.com/",
    "cd /repo && bash -c 'python3 train.py'",
  ];
  for (const command of cases) {
    it(command, async () => {
      const r = await on(command);
      expect(r.decision).toBe("deny");
      expect(r.reason).toContain("pueue add");
      expect(r.reason).toContain("LONG-JOB-OK");
    });
  }
});

describe("allows what is already safe", () => {
  const cases = [
    "pueue add -- python3 train_model.py",
    "pueue add -- memjob pytest tests/",
    "memjob pytest tests/",
    "memjob -- python3 train.py",
    "systemd-run --user --scope -p MemoryMax=8G python3 train.py",
    "moon run repo:check",
    "moon run myproj:check",
    "moon run :check-all",
    "ssh gpu-box 'python3 train.py'",
  ];
  for (const command of cases) {
    it(command, async () => expect((await on(command)).decision).toBe("allow"));
  }
});

describe("allows ordinary short commands", () => {
  const cases = [
    "pytest tests/test_a.py::test_one",
    "pytest -k smoke",
    "pytest --collect-only",
    "uv run pytest tests/test_a.py::TestX::test_y",
    "python3 train.py --help",
    "python3 backfill.py --dry-run",
    "python3 -c 'print(1)'",
    "python3 script.py",
    "python3 -m json.tool in.json",
    "python3 test_training_utils.py",
    "uv run ruff check .",
    "uv sync",
    "cargo build",
    "cargo check --release",
    "cargo test",
    "wget https://example.com/small.txt",
    "curl -sS https://example.com/a.json -o a.json",
    "hf auth whoami",
    "ls",
  ];
  for (const command of cases) {
    it(command, async () => expect((await on(command)).decision).toBe("allow"));
  }
});

describe("allows text that only mentions a long job", () => {
  const cases = [
    "echo 'run python3 train.py then pytest'",
    "grep -rn 'cargo build --release' docs/",
    "git commit -m 'speed up pytest and train.py'",
    "gh issue create --title t --body 'run pytest and cargo build --release'",
    "cat > run.sh <<'EOF'\npython3 train.py\npytest\nEOF",
    "# pytest would be too slow here\nls",
    "printf '%s\\n' 'hf download org/model'",
  ];
  for (const command of cases) {
    it(JSON.stringify(command), async () => expect((await on(command)).decision).toBe("allow"));
  }
});

describe("host opt-in", () => {
  const job = "python3 train_model.py";
  it("is off by default: no env var, no config file", async () => {
    expect((await runHook(job, { XDG_CONFIG_HOME: emptyConfigHome })).decision).toBe("allow");
  });
  it("is off when the env var is 0, even with the config file", async () => {
    expect((await runHook(job, { ITP_HOOKS_REQUIRE_PUEUE: "0", XDG_CONFIG_HOME: optedInConfigHome })).decision).toBe("allow");
  });
  it("is on with the env var", async () => {
    expect((await runHook(job, { ITP_HOOKS_REQUIRE_PUEUE: "1", XDG_CONFIG_HOME: emptyConfigHome })).decision).toBe("deny");
  });
  it("is on with the config file", async () => {
    expect((await runHook(job, { XDG_CONFIG_HOME: optedInConfigHome })).decision).toBe("deny");
  });
});

describe("escape hatch and tool gate", () => {
  it("allows with `# LONG-JOB-OK: <reason>`", async () => {
    expect((await on("python3 train_model.py # LONG-JOB-OK: two-epoch smoke run, under a minute")).decision).toBe("allow");
  });
  it("rejects a bare marker with no reason", async () => {
    expect((await on("python3 train_model.py # LONG-JOB-OK")).decision).toBe("deny");
  });
  it("ignores non-Bash tools", async () => {
    expect((await runHook("python3 train_model.py", ON, "Write")).decision).toBe("allow");
  });
});
