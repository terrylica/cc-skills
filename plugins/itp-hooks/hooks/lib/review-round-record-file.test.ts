/**
 * `record --from FILE`, run as the real CLI on real git repositories. The repository has a made-up
 * PreToolUse hook that refuses reads below the folder `closed/`, like a repository with protected files.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describeRecordSource, sha256, validateArtifact, type ReviewRoundArtifact } from "./review-round-artifact.ts";
import { COUNT_BUDGET_MS, HOOK_TIMEOUT_MS, countProtected } from "./review-round-record-file.ts";
import { STATE_ROOT, collectFacts, identifyRepo, readArtifact, writeArtifact } from "./review-round-state.ts";

setDefaultTimeout(60_000);

const CLI = join(import.meta.dirname, "review-round-cli.ts");
const GATE = join(import.meta.dirname, "..", "pretooluse-review-round-gate.ts");
const STATUS_HOOK = join(import.meta.dirname, "..", "userpromptsubmit-review-round-status.ts");
/** The hooks' git budgets are raised for tests only, as in pretooluse-review-round-gate.test.ts (#83). */
const LOADED_MACHINE_BUDGETS = { ITP_HOOKS_GIT_TIMEOUT_MS: "30000", ITP_HOOKS_PR_LOOKUP_TIMEOUT_MS: "30000" };
const created: string[] = [];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Refuses a Read below closed/, and answers with a sentence that must not be passed on. */
const HOOK = `const c = JSON.parse(await Bun.stdin.text());
if (c.tool_input.file_path.includes("/closed/")) { console.error("HOOKSAYS " + c.tool_input.file_path); process.exit(2); }`;

function repository(settings: "hook" | "none" | "broken" = "hook"): { dir: string; head: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rrf-")));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "base\n");
  if (settings !== "none") {
    mkdirSync(join(dir, ".claude"));
    if (settings === "hook") writeFileSync(join(dir, ".claude/hook.ts"), HOOK);
    const hook = { type: "command", command: "bun", args: ["${CLAUDE_PROJECT_DIR}/.claude/hook.ts"] };
    writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } }));
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  git(dir, "switch", "-qc", "feature");
  mkdirSync(join(dir, "closed"));
  writeFileSync(join(dir, "a.txt"), "feature\n");
  writeFileSync(join(dir, "closed/sample-notes.md"), "one line of the log\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "feature");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

const GOOD = [
  { path: "a.txt", verdict: "one word changed, read in full" },
  { path: "closed/sample-notes.md", verdict: "one new line, matches the decision" },
];

function outside(content: unknown): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "rrf-file-")));
  created.push(folder);
  const path = join(folder, "record.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

function record(dir: string, ...args: string[]): { status: number | null; out: string; written: boolean } {
  const run = spawnSync("bun", [CLI, "record", ...args], { cwd: dir, encoding: "utf8" });
  const id = identifyRepo(dir);
  if (id === null) throw new Error("identifyRepo returned null");
  return { status: run.status, out: run.stdout + run.stderr, written: readArtifact(id) !== null };
}

function stored(dir: string): ReviewRoundArtifact | null {
  const id = identifyRepo(dir);
  if (id === null) throw new Error("identifyRepo returned null");
  return readArtifact(id);
}

function cli(dir: string, ...args: string[]): string {
  const run = spawnSync("bun", [CLI, ...args], { cwd: dir, encoding: "utf8" });
  return run.stdout + run.stderr;
}

/** Runs the gate on `gh pr create` in this checkout and returns its deny reason ("" when allowed). */
function gateReason(dir: string): string {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr create --title t --body b" }, cwd: dir });
  const run = spawnSync("bun", [GATE], { cwd: dir, input, encoding: "utf8", env: { ...process.env, ...LOADED_MACHINE_BUDGETS } });
  const out = JSON.parse(run.stdout.trim()) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } };
  return out.hookSpecificOutput.permissionDecision === "deny" ? (out.hookSpecificOutput.permissionDecisionReason ?? "") : "";
}

function statusHook(dir: string): string {
  return spawnSync("bun", [STATUS_HOOK], { cwd: dir, input: "{}", encoding: "utf8", env: { ...process.env, ...LOADED_MACHINE_BUDGETS } }).stdout;
}

/** A fresh commit, so the record on disk is no longer current. */
function moveHead(dir: string): void {
  writeFileSync(join(dir, "a.txt"), "feature, again\n");
  git(dir, "commit", "-qam", "again");
}

/** Nothing recorded, exit 1, and not a word of the file or of a path in the output. */
function refused(dir: string, content: unknown, reason: RegExp): void {
  const { status, out, written } = record(dir, "--from", outside(content));
  expect(out).toMatch(reason);
  expect(status).toBe(1);
  expect(written).toBe(false);
  expect(out).not.toMatch(/sample-notes|a\.txt|unchanged\.md|matches the decision|read in full/);
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(STATE_ROOT, basename(dir)), { recursive: true, force: true });
  }
});

describe("record --from FILE", () => {
  test("a good file is recorded, satisfies the gate, and only counts are printed", () => {
    const { dir, head } = repository();
    const { status, out } = record(dir, "--from", outside({ head, files: GOOD }));
    expect(status).toBe(0);
    expect(out).toContain("recorded 2 verdict(s)");
    expect(out).toContain("recorded from a file; 1 of its 2 path(s) are protected");
    expect(out).not.toMatch(/sample-notes|a\.txt|matches the decision|read in full|HOOKSAYS/);
    const facts = collectFacts(dir);
    if (facts === null) throw new Error("no facts");
    const id = identifyRepo(dir);
    if (id === null) throw new Error("no id");
    expect(validateArtifact(readArtifact(id), facts)).toEqual({ ok: true, failures: [] });
    expect(readArtifact(id)?.from_file).toEqual({ protected_paths: 1 });
  });

  test("a missing path", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: GOOD.slice(0, 1) }, /1 of 2 changed file\(s\) have no verdict/);
  });

  test("a path too many", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: [...GOOD, { path: "unchanged.md", verdict: "this file is not in the change" }] }, /not changed files of this head \(entry 3\)/);
  });

  test("a path twice", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: [...GOOD, { path: "a.txt", verdict: "the same file, another sentence" }] }, /recorded twice \(entry 3\)/);
  });

  test("the same verdict twice", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: GOOD.map((f) => ({ ...f, verdict: ` ${GOOD[0]!.verdict} ` })) }, /repeat the text of an earlier entry \(entry 2\)/);
  });

  test("a verdict that says nothing", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: [GOOD[0], { ...GOOD[1], verdict: "ok" }] }, /under 24 characters \(entry 2\)/);
  });

  test("another head, a short head, no head", () => {
    const { dir, head } = repository();
    refused(dir, { head: git(dir, "rev-parse", "main"), files: GOOD }, /not written for HEAD/);
    refused(dir, { head: head.slice(0, 12), files: GOOD }, /not written for HEAD/);
    refused(dir, { files: GOOD }, /the record file must be/);
  });

  test("a file that is no record: its text is not quoted", () => {
    const { dir } = repository();
    refused(dir, "sample-notes: matches the decision\n", /not JSON/);
    refused(dir, ["sample-notes"], /the record file must be/);
    refused(dir, { head: "x", files: ["sample-notes", null] }, /without a "path" and a "verdict" text \(entry 1, 2\)/);
  });

  test("a file inside a repository, a link, and a missing file", () => {
    const { dir, head } = repository();
    const good = outside({ head, files: GOOD });
    writeFileSync(join(dir, "closed/record.json"), readFileSync(good));
    expect(record(dir, "--from", "closed/record.json")).toMatchObject({ status: 1, written: false });
    expect(record(dir, "--from", "closed/record.json").out).toContain("outside every git repository");
    symlinkSync(join(dir, "closed/sample-notes.md"), `${good}.link`);
    expect(record(dir, "--from", `${good}.link`).out).toContain("not a link");
    expect(record(dir, "--from", `${good}.none`).out).toContain("cannot be read");
  });

  test("no hook, or one that does not answer: not known, never 0", () => {
    for (const settings of ["none", "broken"] as const) {
      const { dir, head } = repository(settings);
      const { status, out } = record(dir, "--from", outside({ head, files: GOOD }));
      expect(status).toBe(0);
      expect(out).toContain("is not known");
      expect(stored(dir)?.from_file).toEqual({ protected_paths: "unknown" });
    }
  });

  test("the older form stays valid, and the two are not mixed", () => {
    const { dir, head } = repository();
    const old = GOOD.flatMap((f) => ["--file", `${f.path}=${f.verdict}`]);
    expect(record(dir, "--from", outside({ head, files: GOOD }), ...old)).toMatchObject({ status: 1, written: false });
    expect(record(dir, ...old)).toMatchObject({ status: 0, written: true });
    expect(existsSync(CLI)).toBe(true);
    // The command named every path, so the record carries no file source and nothing says "from a file".
    expect(stored(dir)).not.toHaveProperty("from_file");
    expect(cli(dir, "status")).not.toContain("from a file");
  });
});

describe("the count is kept in the record and shown where the record is reported", () => {
  const NO_PATH = /sample-notes|closed\/|matches the decision|read in full|HOOKSAYS/;

  test("status, the gate and the status line show the stored count and no path", () => {
    const { dir, head } = repository();
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);

    const status = cli(dir, "status");
    expect(status).toContain("record  current for HEAD");
    expect(status).toContain("recorded from a file; 1 of its 2 path(s) are protected");
    expect(statusHook(dir)).toContain("The record on disk was recorded from a file; 1 of its 2 path(s) are protected");
    expect(gateReason(dir)).toBe(""); // a current record from a file satisfies the gate

    moveHead(dir);
    const reason = gateReason(dir);
    expect(reason).toContain("No valid self-review record");
    expect(reason).toContain("(the record on disk was recorded from a file; 1 of its 2 path(s) are protected");
    // The gate's own failure lines may name changed paths; the count line never does.
    const countLine = reason.split("\n").find((l) => l.includes("recorded from a file"));
    expect(countLine).not.toMatch(NO_PATH);
    expect(cli(dir, "status")).toContain("record  not current for HEAD");
  });

  test("an unknown count is shown as not known, in the gate too", () => {
    const { dir, head } = repository("none");
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    moveHead(dir);
    expect(gateReason(dir)).toContain("how many of its 2 path(s) are protected is not known");
    expect(statusHook(dir)).toContain("is not known");
  });

  test("a record written before the count existed stays valid and says nothing about a file", () => {
    const { dir } = repository();
    const facts = collectFacts(dir);
    const id = identifyRepo(dir);
    if (facts === null || id === null) throw new Error("no facts");
    // The exact shape every earlier version wrote: schema 1, no from_file.
    const old: ReviewRoundArtifact = {
      schema: 1,
      head_sha: facts.headSha,
      base_sha: facts.baseSha,
      diff_sha256: sha256(facts.diffText),
      recorded_at: "2026-12-01T00:00:00.000Z",
      files: GOOD,
    };
    writeArtifact(id, old);
    expect(validateArtifact(readArtifact(id), facts)).toEqual({ ok: true, failures: [] });
    expect(describeRecordSource(readArtifact(id))).toBeNull();
    expect(cli(dir, "status")).toContain("record  current for HEAD");
    expect(cli(dir, "status")).not.toContain("from a file");
    expect(statusHook(dir)).not.toContain("from a file");
    expect(gateReason(dir)).toBe("");
  });

  test("a malformed or impossible count reads as not known, never as 0", () => {
    const base: ReviewRoundArtifact = { schema: 1, head_sha: "h", base_sha: "b", diff_sha256: "d", recorded_at: "t", files: GOOD };
    expect(describeRecordSource({ ...base, from_file: { protected_paths: 0 } })).toContain("0 of its 2 path(s) are protected");
    expect(describeRecordSource({ ...base, from_file: { protected_paths: 2 } })).toContain("2 of its 2");
    for (const bad of [-1, 1.5, 3, "1", null, undefined, "unknown"]) {
      const artifact = { ...base, from_file: { protected_paths: bad } } as unknown as ReviewRoundArtifact;
      expect(describeRecordSource(artifact)).toContain("is not known");
    }
    expect(describeRecordSource({ ...base, from_file: null } as unknown as ReviewRoundArtifact)).toContain("is not known");
  });
});

describe("asking the repository's hooks has a total bound", () => {
  /** A settings file whose one Read hook sleeps for `ms`, then refuses; no git needed. */
  function slowHook(ms: number, onFailure?: string): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rrf-slow-")));
    created.push(root);
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, ".claude/hook.ts"), `await Bun.sleep(${ms}); process.exit(2);`);
    const hook = { type: "command", command: "bun", args: ["${CLAUDE_PROJECT_DIR}/.claude/hook.ts"], ...(onFailure ? { onFailure } : {}) };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Read", hooks: [hook] }] } }));
    return root;
  }

  test("the defaults are a 15 s limit per hook inside a 30 s total", () => {
    expect(HOOK_TIMEOUT_MS).toBe(15_000);
    expect(COUNT_BUDGET_MS).toBe(30_000);
  });

  test("a hook that answers in time is counted", () => {
    expect(countProtected(slowHook(0), ["x", "y"])).toBe(2);
  });

  test("one hook past its own limit: not known, even when its failure would block", () => {
    for (const onFailure of [undefined, "block"]) {
      const started = Date.now();
      expect(countProtected(slowHook(10_000, onFailure), ["x"], { totalMs: 30_000, perHookMs: 500 })).toBeNull();
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });

  test("many paths past the total: not known, and the wait stops near the total", () => {
    const paths = Array.from({ length: 50 }, (_, i) => `p${i}`);
    const started = Date.now();
    expect(countProtected(slowHook(300), paths, { totalMs: 1_000, perHookMs: 15_000 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
