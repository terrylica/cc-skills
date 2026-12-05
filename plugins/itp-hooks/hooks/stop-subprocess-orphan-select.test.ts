/**
 * Tests for stop-subprocess-orphan-select.ts and the hook that uses it.
 *
 * Run with: bun test plugins/itp-hooks/hooks/stop-subprocess-orphan-select.test.ts
 *
 * Regression: the hook rooted its "session" at an IDE provider wrapper whose argv ends in
 * `-- /path/to/claude`, then SIGKILLed every descendant whose command line contained "stdin",
 * which killed every pytest-xdist worker (`python -c 'exec(eval(sys.stdin.readline()))'`).
 */

import { afterAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { findSessionRoot, isClaudeCli, parsePs, selectOrphans } from "./stop-subprocess-orphan-select.ts";

const HOOK = join(import.meta.dir, "stop-subprocess-session-cleanup.ts");
const XDIST = `python -u -c import sys;exec(eval(sys.stdin.readline()))`;

/** pid ppid tty args */
const table = (rows: string[]) => parsePs(rows.join("\n"));

describe("isClaudeCli judges the executable, not the command line", () => {
  it("accepts the native binary and node/bun running the entry point", () => {
    expect(isClaudeCli("/home/u/.local/bin/claude --output-format stream-json")).toBe(true);
    expect(isClaudeCli("claude")).toBe(true);
    expect(isClaudeCli("node /x/node_modules/@anthropic-ai/claude-code/cli.js --resume")).toBe(true);
  });
  it("rejects a wrapper that merely carries claude as an argument", () => {
    expect(isClaudeCli("/opt/ide/bin/provider-exec session stdin-end -- /home/u/.local/bin/claude --x")).toBe(false);
    expect(isClaudeCli("bash -c claude --version")).toBe(false);
    expect(isClaudeCli("python3 /tmp/claude-notes.py")).toBe(false);
  });
});

describe("findSessionRoot", () => {
  // provider(10) -> claude(20) -> hook(30)
  const rows = [
    "10 1 ? /opt/ide/bin/provider-exec session stdin-end -- /home/u/.local/bin/claude --output-format x",
    "20 10 ? /home/u/.local/bin/claude --output-format x",
    "30 20 ? bun /plugins/itp-hooks/hooks/stop-subprocess-session-cleanup.ts",
  ];
  it("roots at the claude process, never at the provider wrapper above it", () => {
    expect(findSessionRoot(table(rows), 30)).toBe(20);
  });
  it("returns null (kill nothing) when no ancestor is claude", () => {
    expect(findSessionRoot(table(rows.filter((r) => !r.startsWith("20 "))), 30)).toBeNull();
  });
});

describe("selectOrphans", () => {
  it("provider -> claude -> bash -> pytest + xdist workers: kills nothing that is alive and parented", () => {
    const t = table([
      "10 1 ? /opt/ide/bin/provider-exec session stdin-end -- /home/u/.local/bin/claude",
      "20 10 ? /home/u/.local/bin/claude",
      "30 20 ? bun /h/stop-subprocess-session-cleanup.ts",
      "40 20 ? bash",
      "41 40 ? python -m pytest -n 8",
      ...[42, 43, 44, 45].map((p) => `${p} 41 ? ${XDIST}`),
      // another session's gate under the same provider wrapper
      "50 10 ? zsh",
      "51 50 ? moon run repo:check",
      "52 51 ? python -m pytest -n 8",
      "53 52 ? " + XDIST,
    ]);
    expect(findSessionRoot(t, 30)).toBe(20);
    expect(selectOrphans(t, 20, 30)).toEqual([]);
  });

  it("an argv containing stdin or /dev/tty is never a reason to kill, even reparented, with no tty", () => {
    const t = table([
      "20 1 ? /home/u/.local/bin/claude",
      "30 20 ? hook",
      "60 1 ? ssh host # reads stdin",
      "61 1 ? " + XDIST,
      "62 1 ? cat /dev/tty",
    ]);
    expect(selectOrphans(t, 20, 30)).toEqual([]); // root has no controlling terminal
  });

  it("with a terminal: a stdin-named process that is parented, on another tty or on none is spared", () => {
    const t = table([
      "20 5 pts/1 /home/u/.local/bin/claude",
      "30 20 pts/1 hook",
      "60 20 pts/1 " + XDIST, // parented, alive
      "62 1 pts/2 ssh host # stdin", // other terminal
      "63 70 pts/1 sleep 1", // reparented to a non-init parent: not ours to judge
    ]);
    expect(selectOrphans(t, 20, 30)).toEqual([]);
  });

  it("the original incident: an orphan of this session on its terminal is still handled", () => {
    const t = table([
      "20 5 pts/1 /home/u/.local/bin/claude",
      "30 20 pts/1 hook",
      "60 1 pts/1 sleep 600", // orphaned TTY holder, argv says nothing
      "61 1 ? ssh host # stdin", // the stray-ssh bystander: a launchd job, no terminal
    ]);
    expect(selectOrphans(t, 20, 30)).toEqual([60]);
  });
});

describe("macOS (BSD ps) output", () => {
  // Shape of `ps -eo pid=,ppid=,tty=,args=` on macOS: tty is `ttysNNN`, none is `??`, columns are
  // right-aligned. Transcribed from the BSD ps format, NOT captured on a Mac (none was available).
  const MAC = [
    "    1     0 ??         /sbin/launchd",
    "  501     1 ??         /usr/libexec/UserEventAgent (Aqua)",
    "  900   899 ttys004    /Users/u/.local/bin/claude --resume",
    "  910   900 ttys004    bun /Users/u/plugins/itp-hooks/hooks/stop-subprocess-session-cleanup.ts",
    "  920   900 ttys004    python3 -u -c import sys;exec(eval(sys.stdin.readline()))",
    "  930     1 ttys004    sleep 600",
    "  931     1 ttys009    sleep 600",
    "  940     1 ??         ssh -o ConnectTimeout=5 host # reads stdin",
  ].join("\n");
  it("parses and roots at claude", () => {
    const t = parsePs(MAC);
    expect(t.get(900)?.tty).toBe("ttys004");
    expect(findSessionRoot(t, 910)).toBe(900);
  });
  it("selects only the reparented orphan on the root's tty", () => {
    const t = parsePs(MAC);
    expect(selectOrphans(t, 900, 910)).toEqual([930]);
  });
});

describe("the real hook", () => {
  const children: ReturnType<typeof Bun.spawn>[] = [];
  afterAll(() => children.forEach((c) => c.kill("SIGKILL")));

  it("leaves a live xdist-style worker alive (live run, kill mode)", async () => {
    const worker = Bun.spawn(["python3", "-u", "-c", "import sys,time;time.sleep(30) # sys.stdin.readline()"], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    children.push(worker);
    const env = { ...process.env, CLAUDE_SESSION_ID: `orphan-select-${process.pid}` } as Record<string, string>;
    delete env.ITP_ORPHAN_CLEANUP_DRY_RUN;
    const run = Bun.spawnSync([process.execPath, HOOK], { env, stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    const st = Bun.spawnSync(["ps", "-p", String(worker.pid), "-o", "stat="], { stdout: "pipe" }).stdout.toString().trim();
    expect(st === "" || st.startsWith("Z")).toBe(false);
  });

  it("ITP_ORPHAN_CLEANUP_DRY_RUN=1 still runs and reports", () => {
    const env = { ...process.env, ITP_ORPHAN_CLEANUP_DRY_RUN: "1" } as Record<string, string>;
    const run = Bun.spawnSync([process.execPath, HOOK], { env, stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toContain("Session cleanup complete");
  });
});
