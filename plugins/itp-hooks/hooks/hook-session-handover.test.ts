/**
 * Every hook that can record an error must hand its session id to the error tracker, or the error never appears in
 * the end-of-turn summary. Two ways count: `parseStdinOrAllow()`, which hands it over itself, and
 * `rememberHookSession(<parsed input>)` after a hook's own read of stdin.
 *
 * The first part reads the source of every hook registered in hooks.json; the second runs real hook processes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOOK_ERROR_LOG_DIR_ENV } from "./lib/hook-error-tracker.ts";

const HOOKS_DIR = import.meta.dir;
const TRACKER = join(HOOKS_DIR, "lib/hook-error-tracker.ts");

/** The TypeScript and JavaScript hooks that hooks.json starts. */
function registeredHooks(): string[] {
  const names = readFileSync(join(HOOKS_DIR, "hooks.json"), "utf8").matchAll(/\/hooks\/([\w.-]+\.(?:ts|mjs))/g);
  return [...new Set([...names].map((match) => match[1]))].sort();
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Bun's transpiler refuses a shebang line in text that it is handed. */
const readSource = (file: string): string => readFileSync(file, "utf8").replace(/^#!.*/, "");

/** Does the file, or a module of ours that it imports, load the tracker? */
function loadsTracker(file: string, seen = new Set<string>()): boolean {
  if (file === TRACKER) return true;
  if (seen.has(file)) return false;
  seen.add(file);
  const relative = transpiler.scanImports(readSource(file)).filter(({ path }) => path.startsWith("."));
  return relative.some(({ path }) => loadsTracker(Bun.resolveSync(path, dirname(file)), seen));
}

/** What is wrong with a hook's source, or null. Comments are removed first, so that they count for nothing. */
function handoverProblem(source: string): string | null {
  const code = transpiler.transformSync(source);
  const ownReads = [...code.matchAll(/\b(?:Bun|process)\.stdin\b/g)].length;
  const handovers = [...code.matchAll(/\brememberHookSession\(/g)].length;
  if (ownReads > handovers) return "reads stdin itself without rememberHookSession(input)";
  if (ownReads === 0 && !/\bparseStdinOrAllow\(/.test(code)) return "never hands over its session";
  return null;
}

describe("every registered hook that loads the tracker hands over its session", () => {
  const hooks = registeredHooks().filter((name) => loadsTracker(join(HOOKS_DIR, name)));

  test("the scan finds the hooks", () => {
    expect(hooks).toContain("posttooluse-reminder.ts");
    expect(hooks).toContain("pretooluse-bash-guard-orchestrator.ts");
    expect(hooks).toContain("posttooluse-write-edit-orchestrator.ts");
  });

  test.each(hooks)("%s", (name) => {
    expect(handoverProblem(readSource(join(HOOKS_DIR, name)))).toBe(null);
  });

  test("the scan catches a hook that forgets", () => {
    const forgets = `const input = JSON.parse(await Bun.stdin.text()); trackHookError("x", "y");`;
    expect(handoverProblem(forgets)).not.toBe(null);
    expect(handoverProblem(`// rememberHookSession(input)\n${forgets}`)).not.toBe(null);
    expect(handoverProblem(`trackHookError("x", "y");`)).not.toBe(null);
    expect(handoverProblem(`${forgets} rememberHookSession(input);`)).toBe(null);
  });
});

describe("from a real hook's error to the end-of-turn summary", () => {
  let root = "";
  let log = "";

  beforeEach(() => {
    // Not under a temp directory: the Markdown hooks skip throwaway files there by design.
    root = mkdtempSync(join(HOOKS_DIR, ".hook-session-handover-"));
    log = join(root, "log");
    mkdirSync(log);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function start(args: string[], stdin: string): string {
    const run = Bun.spawnSync(["bun", ...args], {
      cwd: root,
      env: { ...process.env, [HOOK_ERROR_LOG_DIR_ENV]: log },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    return run.stdout.toString();
  }

  const summaryFor = (payload: object): { additionalContext?: string } =>
    JSON.parse(start([join(HOOKS_DIR, "stop-hook-error-summary.ts")], JSON.stringify(payload)));

  test("a hook that reads stdin itself: its error is shown in its own session only", () => {
    // A directory with a Markdown name makes the hook's file read fail.
    const notAFile = join(root, "docs.md");
    mkdirSync(notAFile);
    const payload = { session_id: "session-a", tool_name: "Write", tool_input: { file_path: notAFile } };
    start([join(HOOKS_DIR, "posttooluse-markdown-table-guard.ts")], JSON.stringify(payload));

    expect(summaryFor({ session_id: "session-a" }).additionalContext).toContain("1 hook, 1 error");
    expect(summaryFor({ session_id: "session-b" })).toEqual({});
    expect(summaryFor({})).toEqual({});
  });

  test("parseStdinOrAllow: the hook still gets its whole input, and its error is filed under the session", () => {
    const helpers = JSON.stringify(join(HOOKS_DIR, "pretooluse-helpers.ts"));
    const hook = `import { parseStdinOrAllow, trackHookError } from ${helpers};
      const input = await parseStdinOrAllow("x"); console.log(input.tool_input.command); trackHookError("x", "broke");`;
    const payload = { session_id: "session-a", tool_name: "Bash", tool_input: { command: "echo hi" } };

    expect(start(["-e", hook], JSON.stringify(payload)).trim()).toBe("echo hi");
    expect(summaryFor({ session_id: "session-a" }).additionalContext).toContain('last: "broke"');
  });

  test("unparseable stdin is recorded without a session, and old process-id entries are not shown", () => {
    const old = { ts: "2026-12-01T00:00:00.000Z", hook: "old", message: "old", session_id: `ppid-${process.pid}` };
    writeFileSync(join(log, "hook-errors.jsonl"), `${JSON.stringify(old)}\n`);
    start([join(HOOKS_DIR, "pretooluse-large-file-read-guard.ts")], "not json");

    const sessions = readFileSync(join(log, "hook-errors.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).session_id);
    expect(sessions).toEqual([old.session_id, null]);
    expect(summaryFor({ session_id: "session-a" })).toEqual({});
    expect(summaryFor({})).toEqual({});
  });
});
