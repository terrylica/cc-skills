/**
 * Tests for pretooluse-uv-python-pin-guard. They SPAWN THE REAL HOOK with a cwd. Pinned and greenfield
 * directories are real temp directories, so the filesystem pin detection is exercised end to end.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK_PATH = new URL("./pretooluse-uv-python-pin-guard.ts", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "uv-python-pin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeDir(name: string, files: Record<string, string> = {}, dirs: string[] = []): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  for (const d of dirs) mkdirSync(join(dir, d), { recursive: true });
  return dir;
}

const pinnedFile = makeDir("pinned-file", { ".python-version": "3.14\n" });
const pinnedLock = makeDir("pinned-lock", { "uv.lock": "" });
const pinnedVenv = makeDir("pinned-venv", {}, [".venv"]);
const pinnedPyproject = makeDir("pinned-pyproject", { "pyproject.toml": '[project]\nname = "x"\nrequires-python = ">=3.12"\n' });
const pinnedChild = join(makeDir("pinned-parent", { ".python-version": "3.14\n" }), "src", "pkg");
mkdirSync(pinnedChild, { recursive: true });
const greenfield = makeDir("greenfield");
const pyprojectNoPin = makeDir("pyproject-no-pin", { "pyproject.toml": '[project]\nname = "x"\n' });

async function runHook(command: string, cwd: string, toolName = "Bash") {
  const proc = Bun.spawn(["bun", HOOK_PATH], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify({ tool_name: toolName, tool_input: { command }, cwd }));
  await proc.stdin.end();
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(stdout);
  return {
    decision: parsed.hookSpecificOutput.permissionDecision as string,
    reason: (parsed.hookSpecificOutput.permissionDecisionReason ?? "") as string,
  };
}

describe("denies UV_PYTHON anywhere", () => {
  const cases = [
    "export UV_PYTHON=3.12",
    "export UV_PYTHON=/usr/bin/python3.12 && uv run x.py",
    "UV_PYTHON=3.12 uv run x.py",
    "env UV_PYTHON=3.12 uv sync",
    "declare -x UV_PYTHON=3.12",
    'export PATH="$HOME/bin:$PATH" UV_PYTHON=3.12',
    "cd /tmp && UV_PYTHON=3.13 uv run pytest",
    "bash -c 'export UV_PYTHON=3.12; uv run x.py'",
  ];
  for (const command of cases) {
    it(command, async () => {
      const r = await runHook(command, greenfield);
      expect(r.decision).toBe("deny");
      expect(r.reason).toContain("python-toolchain");
      expect(r.reason).toContain("UV-PYTHON-OK");
    });
  }
});

describe("denies --python / -p in a repository that pins its Python", () => {
  const dirs: [string, string][] = [
    ["a .python-version", pinnedFile],
    ["a uv.lock", pinnedLock],
    ["a .venv", pinnedVenv],
    ["requires-python", pinnedPyproject],
    ["a pinned ancestor", pinnedChild],
  ];
  for (const [label, dir] of dirs) {
    it(`uv run --python in a directory with ${label}`, async () => {
      const r = await runHook("uv run --python 3.12 pytest", dir);
      expect(r.decision).toBe("deny");
      expect(r.reason).toContain("python-toolchain");
    });
  }
  const forms = [
    "uv run --python=3.12 x.py",
    "uv run -p 3.12 x.py",
    "uv run -p3.12 x.py",
    "uv sync --python 3.12",
    "uv sync -p 3.12",
    "uv run --with rich --python 3.12 x.py",
    "uv --quiet run --python 3.12 x.py",
    "cd /tmp && cd . && uv run --python 3.12 x.py",
  ];
  for (const command of forms) {
    it(command, async () => {
      const cwd = command.startsWith("cd ") ? pinnedFile : pinnedFile;
      expect((await runHook(command.replace("cd /tmp && cd . && ", ""), cwd)).decision).toBe("deny");
    });
  }
  it("follows a cd target into a pinned repository", async () => {
    expect((await runHook(`cd ${pinnedFile} && uv run --python 3.12 x.py`, greenfield)).decision).toBe("deny");
  });
  it("follows a relative cd target", async () => {
    expect((await runHook("cd ../pinned-file && uv run --python 3.12 x.py", greenfield)).decision).toBe("deny");
  });
  it("follows --directory into a pinned repository", async () => {
    expect((await runHook(`uv run --directory ${pinnedFile} --python 3.12 x.py`, greenfield)).decision).toBe("deny");
  });
});

describe("allows greenfield directories, other forms and mentions", () => {
  const inGreenfield = [
    "uv run --python 3.12 x.py",
    "uv sync --python 3.12",
    "uv run x.py",
    "uv run pytest -p no:cacheprovider",
    "uv run python -p x",
    "uv venv --python 3.12",
    "uv python pin --global 3.15",
    "unset UV_PYTHON",
    "UV_PYTHON= uv run x.py",
    "echo $UV_PYTHON",
    "echo 'export UV_PYTHON=3.12 is banned'",
    'printf "%s\\n" "uv run --python 3.12"',
    "grep -rn UV_PYTHON docs/",
    "# export UV_PYTHON=3.12\nls",
    "git commit -m 'never export UV_PYTHON=3.12'",
    "gh issue create --title t --body 'uv run --python 3.12 and export UV_PYTHON=3.12'",
    "cat > notes.md <<'EOF'\nexport UV_PYTHON=3.12\nuv run --python 3.12 x.py\nEOF",
    "pip --version",
    'uv run --python "$PY" x.py',
  ];
  for (const command of inGreenfield) {
    it(JSON.stringify(command), async () => expect((await runHook(command, greenfield)).decision).toBe("allow"));
  }
  it("a pyproject.toml without requires-python is not a pin", async () => {
    expect((await runHook("uv run --python 3.12 x.py", pyprojectNoPin)).decision).toBe("allow");
  });
  it("plain uv run in a pinned repository", async () => {
    expect((await runHook("uv run pytest -p no:cacheprovider", pinnedFile)).decision).toBe("allow");
  });
  it("--python in a pinned repository named only in a string", async () => {
    expect((await runHook("echo 'uv run --python 3.12'", pinnedFile)).decision).toBe("allow");
  });
  it("an unresolvable cd target is never flagged", async () => {
    expect((await runHook('cd "$REPO" && uv run --python 3.12 x.py', pinnedFile)).decision).toBe("allow");
  });
  it("a cd out of the pinned repository into a greenfield directory allows", async () => {
    expect((await runHook(`cd ${greenfield} && uv run --python 3.12 x.py`, pinnedFile)).decision).toBe("allow");
  });
  it("ignores non-Bash tools", async () => {
    expect((await runHook("export UV_PYTHON=3.12", greenfield, "Write")).decision).toBe("allow");
  });
});

describe("escape hatch", () => {
  it("allows UV_PYTHON with `# UV-PYTHON-OK: <reason>`", async () => {
    const r = await runHook("UV_PYTHON=3.12 uv run x.py # UV-PYTHON-OK: reproducing a bug report on 3.12", greenfield);
    expect(r.decision).toBe("allow");
  });
  it("allows --python in a pinned repository with the escape", async () => {
    const r = await runHook("uv run --python 3.12 x.py # UV-PYTHON-OK: testing the oldest supported version", pinnedFile);
    expect(r.decision).toBe("allow");
  });
  it("rejects a bare marker with no reason", async () => {
    expect((await runHook("UV_PYTHON=3.12 uv run x.py # UV-PYTHON-OK", greenfield)).decision).toBe("deny");
  });
});
