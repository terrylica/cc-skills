/**
 * Tests for pretooluse-plain-timeout-guard. They SPAWN THE REAL HOOK and speak the real stdin/stdout
 * protocol. The allow cases matter as much as the deny cases: `timeout` appears constantly in
 * commit messages, issue bodies, greps and heredocs, and a guard that fires on those gets disabled.
 */

import { describe, expect, it } from "bun:test";

const HOOK_PATH = new URL("./pretooluse-plain-timeout-guard.ts", import.meta.url).pathname;

async function runHook(toolName: string, toolInput: Record<string, unknown>) {
  const proc = Bun.spawn(["bun", HOOK_PATH], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify({ tool_name: toolName, tool_input: toolInput }));
  await proc.stdin.end();
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(stdout);
  return {
    decision: parsed.hookSpecificOutput.permissionDecision as string,
    reason: (parsed.hookSpecificOutput.permissionDecisionReason ?? "") as string,
  };
}
const bash = (command: string) => runHook("Bash", { command });

describe("denies a plain timeout", () => {
  const cases = [
    "timeout 5 sleep 9",
    "timeout 30s python3 job.py",
    "gtimeout 10 curl -sS https://example.com",
    "timeout -s KILL 5 sleep 9",
    "timeout -k 2 5 sleep 9",
    "timeout --signal=KILL 5 sleep 9",
    "sudo timeout 5 sleep 9",
    "FOO=1 timeout 5 sleep 9",
    "cd /tmp && timeout 5 sleep 9",
    "sleep 1; timeout 5 sleep 9",
    "bash -c 'timeout 5 sleep 9'",
    "echo $(timeout 5 sleep 9)",
    "timeout 5 sleep 9 | tee out.log",
    // The shared walker no longer takes a reserved word as the program (review of terrylica/cc-skills#61).
    "while true; do timeout 5 sleep 9; done",
    "if true; then timeout 5 sleep 9; fi",
    "{ timeout 5 sleep 9; }",
    "/usr/bin/timeout 5 sleep 9",
    "nice -n 5 timeout 5 sleep 9",
  ];
  for (const command of cases) {
    it(command, async () => {
      const r = await bash(command);
      expect(r.decision).toBe("deny");
      expect(r.reason).toContain("timeout --foreground");
      expect(r.reason).toContain("PLAIN-TIMEOUT-OK");
    });
  }
});

describe("allows --foreground and the equivalent forms", () => {
  const cases = [
    "timeout --foreground 5 sleep 9",
    "timeout --foreground=5 sleep 9",
    "timeout --fore 5 sleep 9",
    "timeout -f 5 sleep 9",
    "timeout -k 2 --foreground 5 sleep 9",
    "timeout -s KILL --foreground 5 sleep 9",
    "gtimeout --foreground 10 curl -sS https://example.com",
    "sudo timeout --foreground 5 sleep 9",
    "timeout --help",
    "timeout --version",
  ];
  for (const command of cases) {
    it(command, async () => expect((await bash(command)).decision).toBe("allow"));
  }
});

describe("allows a command backgrounded with & (killed by PID)", () => {
  const cases = [
    "timeout 5 sleep 9 &",
    "timeout 5 sleep 9 & pid=$!; kill $pid",
    "a && timeout 5 sleep 9 | tee l &",
  ];
  for (const command of cases) {
    it(command, async () => expect((await bash(command)).decision).toBe("allow"));
  }
  it("a plain timeout after a backgrounded command still denies", async () => {
    expect((await bash("sleep 100 & timeout 5 sleep 9")).decision).toBe("deny");
  });
  it("&& is not backgrounding", async () => {
    expect((await bash("true && timeout 5 sleep 9")).decision).toBe("deny");
  });
});

describe("allows text that only mentions timeout", () => {
  const cases = [
    "echo 'run timeout 5 sleep 9 to test'",
    'printf "%s\\n" "timeout 5 sleep 9"',
    "grep -rn 'timeout 5' src/",
    "grep timeout config.toml",
    "# timeout 5 sleep 9 would be wrong here\nls",
    "git commit -m 'fix: wrap timeout 5 sleep 9 calls'",
    "gh issue create --title t --body 'use timeout 5 sleep 9 here'",
    "gh pr create --title t --body-file body.md",
    'gh pr comment 3 --body "the timeout 5 sleep 9 in ci.sh"',
    "gh release create v1 --notes 'timeout 5 cmd fix'",
    "cat > run.sh <<'EOF'\ntimeout 5 sleep 9\nEOF",
    "tee run.sh <<'EOF'\ntimeout 5 sleep 9\nEOF\n",
    "python3 - <<'EOF'\nprint('timeout 5 sleep 9')\nEOF",
    "cat file.txt | grep timeout",
    "ls timeout-notes.md",
    "pueue add -- timeout 5 sleep 9",
    "ssh host 'timeout 5 sleep 9'",
  ];
  for (const command of cases) {
    it(JSON.stringify(command), async () => expect((await bash(command)).decision).toBe("allow"));
  }
});

describe("escape hatch and tool gate", () => {
  it("allows with `# PLAIN-TIMEOUT-OK: <reason>`", async () => {
    const r = await bash("timeout 5 sleep 9 # PLAIN-TIMEOUT-OK: child ignores signals anyway");
    expect(r.decision).toBe("allow");
  });
  it("rejects a bare marker with no reason", async () => {
    expect((await bash("timeout 5 sleep 9 # PLAIN-TIMEOUT-OK")).decision).toBe("deny");
  });
  it("ignores non-Bash tools", async () => {
    expect((await runHook("Write", { file_path: "/tmp/x.sh", content: "timeout 5 sleep 9" })).decision).toBe("allow");
  });
});
