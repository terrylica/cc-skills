/**
 * `record --from FILE`, run as the real CLI, gate and status hook on real git repositories. The
 * repository has a made-up PreToolUse hook that refuses reads below the folder `closed/` and leaves a
 * mark whenever it runs: recording must never run it. Every child gets its own session log (or none),
 * so the session running the tests is never read.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { runBashGuards } from "../pretooluse-bash-guard-orchestrator.ts";
import { main as reviewRoundGate } from "../pretooluse-review-round-gate.ts";
import { describeOpened, sha256, validateArtifact, type ReviewRoundArtifact } from "./review-round-artifact.ts";
import { MAX_RECORD_FILE_BYTES, readRecordFile } from "./review-round-record-file.ts";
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

/** Leaves .claude/ran behind when it runs, refuses a Read below closed/, and says something that must not be passed on. */
const HOOK = `const c = JSON.parse(await Bun.stdin.text());
require("node:fs").writeFileSync(process.env.CLAUDE_PROJECT_DIR + "/.claude/ran", "ran");
if (c.tool_input.file_path.includes("/closed/")) { console.error("HOOKSAYS " + c.tool_input.file_path); process.exit(2); }`;

/** Every name the fixture uses for a changed file; none may appear where a record from a file is reported. */
const ANY_PATH = /closed\/|sample-notes|other-notes|a\.txt/;

function repository(prefix = "rrf-"): { dir: string; head: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "base\n");
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude/hook.ts"), HOOK);
  writeFileSync(join(dir, ".gitignore"), ".claude/ran\n");
  const hook = { type: "command", command: "bun", args: ["$CLAUDE_PROJECT_DIR/.claude/hook.ts"] };
  writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } }));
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
  { path: "a.txt", verdict: "one word changed, read in full", opened: true },
  { path: "closed/sample-notes.md", verdict: "one new line, matches the decision", opened: false },
];
const SAVED = GOOD.map(({ path, verdict }) => ({ path, verdict }));
const SESSION = "0f0e0d0c-1111-2222-3333-444455556666";

/** No session log at all: the default for every child, so the test runner's own session is never read. */
const NO_SESSION = { CLAUDE_CODE_SESSION_ID: "", CLAUDE_CONFIG_DIR: "/nonexistent-config" };
let childSession: Record<string, string> = NO_SESSION;

/** A session log in which `paths` (from `root`) were read successfully. */
function sessionThatRead(root: string, paths: string[]): Record<string, string> {
  const config = scratch("rrf-config-");
  mkdirSync(join(config, "projects", "p"), { recursive: true });
  const lines = paths.flatMap((p, i) => [
    JSON.stringify({ type: "assistant", sessionId: SESSION, message: { content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: join(root, p) } }] } }),
    JSON.stringify({ type: "user", sessionId: SESSION, message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "…" }] } }),
  ]);
  writeFileSync(join(config, "projects", "p", `${SESSION}.jsonl`), `${lines.join("\n")}\n`);
  return { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: config };
}

function scratch(prefix = "rrf-file-"): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  created.push(folder);
  return folder;
}

function outside(content: unknown): string {
  const path = join(scratch(), "record.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

function run(dir: string, args: string[], timeout = 30_000): { status: number | null; out: string } {
  const r = spawnSync("bun", [CLI, ...args], { cwd: dir, encoding: "utf8", timeout, env: { ...process.env, ...LOADED_MACHINE_BUDGETS, ...childSession } });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function record(dir: string, ...args: string[]): { status: number | null; out: string; written: boolean } {
  const r = run(dir, ["record", ...args]);
  return { ...r, written: stored(dir) !== null };
}

function stored(dir: string): ReviewRoundArtifact | null {
  const id = identifyRepo(dir);
  if (id === null) throw new Error("identifyRepo returned null");
  return readArtifact(id);
}

const status = (dir: string): string => run(dir, ["status"]).out;

interface GateOut {
  hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string };
}

/** Runs the gate on `gh pr create` in this checkout and returns its whole answer. */
function gate(dir: string): GateOut {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr create --title t --body b" }, cwd: dir });
  const r = spawnSync("bun", [GATE], { cwd: dir, input, encoding: "utf8", env: { ...process.env, ...LOADED_MACHINE_BUDGETS, ...childSession } });
  return JSON.parse(r.stdout.trim()) as GateOut;
}

function statusHook(dir: string): string {
  return spawnSync("bun", [STATUS_HOOK], { cwd: dir, input: "{}", encoding: "utf8", env: { ...process.env, ...LOADED_MACHINE_BUDGETS } }).stdout;
}

/** Git's line output as every earlier version read it: split, trimmed, blanks dropped. */
const lines = (out: string): string[] => out.split("\n").map((s) => s.trim()).filter(Boolean);

/** A fresh commit, so the record on disk is no longer current. */
function moveHead(dir: string): void {
  writeFileSync(join(dir, "a.txt"), "feature, again\n");
  git(dir, "commit", "-qam", "again");
}

/** A record written straight to the store, in the format of every earlier version (no counts). */
function storeOldFormat(dir: string): void {
  const facts = collectFacts(dir);
  const id = identifyRepo(dir);
  if (facts === null || id === null) throw new Error("no facts");
  writeArtifact(id, {
    schema: 1,
    head_sha: facts.headSha,
    base_sha: facts.baseSha,
    diff_sha256: sha256(facts.diffText),
    recorded_at: "2026-12-01T00:00:00.000Z",
    files: SAVED,
  });
}

/** Nothing recorded, exit 1, and not a word of the file or of a path in the output. */
function refused(dir: string, content: unknown, reason: RegExp): void {
  const { status: code, out, written } = record(dir, "--from", outside(content));
  expect(out).toMatch(reason);
  expect(code).toBe(1);
  expect(written).toBe(false);
  expect(out).not.toMatch(/sample-notes|a\.txt|unchanged\.md|matches the decision|read in full/);
}

afterEach(() => {
  childSession = NO_SESSION;
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(STATE_ROOT, basename(dir)), { recursive: true, force: true });
  }
});

describe("record --from FILE", () => {
  test("a good file is recorded, satisfies the gate, and only counts are printed", () => {
    const { dir, head } = repository();
    const { status: code, out } = record(dir, "--from", outside({ head, files: GOOD }));
    expect(code).toBe(0);
    expect(out).toContain("recorded 2 verdict(s)");
    expect(out).toContain("of its 2 file(s), 1 could not be opened; whether the other 1 were opened is not known");
    expect(out).not.toMatch(/sample-notes|a\.txt|matches the decision|read in full|HOOKSAYS/);
    const facts = collectFacts(dir);
    if (facts === null) throw new Error("no facts");
    expect(validateArtifact(stored(dir), facts)).toEqual({ ok: true, failures: [] });
    expect(stored(dir)?.files).toEqual(SAVED);
  });

  test("a missing path", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: GOOD.slice(0, 1) }, /1 of 2 changed file\(s\) have no verdict/);
  });

  test("a path too many", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: [...GOOD, { path: "unchanged.md", verdict: "this file is not in the change", opened: true }] }, /not changed files of this head \(entry 3\)/);
  });

  test("a path twice", () => {
    const { dir, head } = repository();
    refused(dir, { head, files: [...GOOD, { path: "a.txt", verdict: "the same file, another sentence", opened: true }] }, /recorded twice \(entry 3\)/);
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

  test('"opened" is required on every entry, as true or false', () => {
    const { dir, head } = repository();
    const [first, second] = GOOD as [(typeof GOOD)[number], (typeof GOOD)[number]];
    const { opened: _dropped, ...without } = second;
    refused(dir, { head, files: [first, without] }, /1 entries without "opened": true or false \(entry 2\)/);
    refused(dir, { head, files: [{ ...first, opened: "yes" }, { ...second, opened: 1 }] }, /2 entries without "opened": true or false \(entry 1, 2\)/);
  });
});

describe("the --file form is retired", () => {
  test("it is refused with one message that shows the new form, and records nothing", () => {
    const { dir } = repository();
    const r = record(dir, "--file", "a.txt=one word changed, read in full");
    expect(r).toMatchObject({ status: 1, written: false });
    expect(r.out).toContain("`record --file` is retired");
    expect(r.out).toContain('"opened": true');
    expect(r.out).toContain("OUTSIDE every git repository");
    expect(r.out).toMatch(/record --from \/tmp\/review-record-[0-9a-f]{8}\.json$/m);
  });

  test("record without --from shows the same form", () => {
    const { dir } = repository();
    const r = record(dir);
    expect(r).toMatchObject({ status: 1, written: false });
    expect(r.out).toContain('"opened": true');
  });
});

describe("the opened counts are checked against the session log", () => {
  test("stated and found, stated and not found, could not open", () => {
    const { dir } = repository();
    writeFileSync(join(dir, "b.txt"), "another\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "b");
    const files = [...GOOD, { path: "b.txt", verdict: "new file, one line, checked", opened: true }];
    childSession = sessionThatRead(dir, ["a.txt"]);
    const r = record(dir, "--from", outside({ head: git(dir, "rev-parse", "HEAD"), files }));
    expect(r.status).toBe(0);
    expect(stored(dir)?.opened).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 1 });
    expect(r.out).toContain("of its 3 file(s), 1 opened (found in this session's log), 1 stated opened but not found in the log, 1 could not be opened");
    expect(r.out).not.toMatch(ANY_PATH);
  });

  test("with no session log the confirmation is unknown, never 0", () => {
    const { dir, head } = repository();
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    expect(stored(dir)?.opened).toEqual({ opened: "unknown", not_confirmed: "unknown", could_not_open: 1 });
  });
});

describe("recording runs none of the repository's hook commands", () => {
  test("the hook leaves no mark", () => {
    const { dir, head } = repository();
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    expect(existsSync(join(dir, ".claude/ran"))).toBe(false);
  });
});

describe("the file is checked on one descriptor, before the checkout is looked at", () => {
  test("a pipe inside the checkout is refused before collectFacts could block on reading it", () => {
    const { dir } = repository();
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const r = run(dir, ["record", "--from", "pipe"], 20_000);
    expect(r.status).toBe(1);
    expect(r.out).toContain("must be a plain file");
    unlinkSync(join(dir, "pipe"));
  });

  test("a refused file is refused before the checkout is examined", () => {
    // With no base to measure against, examining the checkout fails at once; the file must be refused first.
    const { dir, head } = repository();
    git(dir, "branch", "-D", "main");
    writeFileSync(join(dir, "closed/record.json"), JSON.stringify({ head, files: GOOD }));
    const r = record(dir, "--from", "closed/record.json");
    expect(r).toMatchObject({ status: 1, written: false });
    expect(r.out).toContain("outside every git repository");
    expect(r.out).not.toContain("could not resolve a base branch");
  });

  test("a file in a bare repository or in a Git metadata folder is refused", () => {
    const { dir, head } = repository();
    const bare = scratch("rrf-bare-");
    git(bare, "init", "-q", "--bare");
    const content = JSON.stringify({ head, files: GOOD });
    writeFileSync(join(bare, "record.json"), content);
    writeFileSync(join(dir, ".git", "record.json"), content);
    for (const path of [join(bare, "record.json"), join(dir, ".git", "record.json")]) {
      const r = record(dir, "--from", path);
      expect(r).toMatchObject({ status: 1, written: false });
      expect(r.out).toContain("outside every git repository");
    }
  });

  test("when git cannot answer, the file is refused", () => {
    const { head } = repository();
    const path = outside({ head, files: GOOD });
    const saved = process.env.PATH;
    process.env.PATH = scratch("rrf-nogit-"); // a folder without git
    try {
      const read = readRecordFile(path, "/");
      expect(read.ok).toBe(false);
      expect(read.ok ? "" : read.failure).toContain("git could not say");
    } finally {
      process.env.PATH = saved;
    }
  });

  test("a second name for a file inside the checkout is refused", () => {
    const { dir } = repository();
    const alias = join(scratch(), "record.json");
    linkSync(join(dir, "closed/sample-notes.md"), alias);
    const r = record(dir, "--from", alias);
    expect(r).toMatchObject({ status: 1, written: false });
    expect(r.out).toContain("exactly one name");
  });

  test("a file inside the work tree, a final link, a missing file, and one over the cap", () => {
    const { dir, head } = repository();
    const good = outside({ head, files: GOOD });
    writeFileSync(join(dir, "closed/record.json"), readFileSync(good));
    expect(record(dir, "--from", "closed/record.json")).toMatchObject({ status: 1, written: false });
    expect(record(dir, "--from", "closed/record.json").out).toContain("outside every git repository");
    symlinkSync(good, `${good}.link`);
    expect(record(dir, "--from", `${good}.link`).out).toContain("not a link");
    expect(record(dir, "--from", `${good}.none`).out).toContain("cannot be read");
    const big = outside(" ".repeat(MAX_RECORD_FILE_BYTES + 1));
    expect(record(dir, "--from", big).out).toContain(`larger than ${MAX_RECORD_FILE_BYTES} bytes`);
  });
});

describe("every record is reported by counts only, whole output checked", () => {
  test("status with a current record lists no path", () => {
    const { dir, head } = repository();
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    const out = status(dir);
    expect(out).toContain("files   2 changed since base");
    expect(out).toContain("record  current for HEAD");
    expect(out).toContain("of its 2 file(s), 1 could not be opened");
    expect(out).not.toMatch(ANY_PATH);
    expect(statusHook(dir)).not.toMatch(ANY_PATH);
  });

  for (const kind of ["new", "old-format"] as const) {
    test(`a stale ${kind} record, with a path gone and a path missing: status and the gate's denial name none`, () => {
      const { dir, head } = repository();
      if (kind === "new") expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
      else storeOldFormat(dir);
      rmSync(join(dir, "closed/sample-notes.md"));
      writeFileSync(join(dir, "closed/other-notes.md"), "another line\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "swap");

      const out = status(dir);
      expect(out).toContain("record  not current for HEAD");
      expect(out).not.toMatch(ANY_PATH);

      const reason = gate(dir).hookSpecificOutput.permissionDecisionReason ?? "";
      expect(reason).toContain("No valid self-review record");
      expect(reason).toContain("1 changed file(s) have no recorded verdict");
      expect(reason).toContain("…and 1 more."); // the gate shows three findings; the fourth is the path gone
      expect(reason).not.toMatch(ANY_PATH);
      // The fourth, which the denial folds into "…and 1 more", is a count too.
      const facts = collectFacts(dir);
      if (facts === null) throw new Error("no facts");
      const failures = validateArtifact(stored(dir), facts).failures;
      expect(failures).toContain("1 recorded file(s) are not in the diff");
      expect(failures.join("\n")).not.toMatch(ANY_PATH);
      expect(statusHook(dir)).not.toMatch(ANY_PATH);
    });
  }

  test("the denial alone teaches the form: outside every repository, the exact JSON with this head, the exact command", () => {
    const { dir } = repository();
    const reason = gate(dir).hookSpecificOutput.permissionDecisionReason ?? "";
    const head = git(dir, "rev-parse", "HEAD");
    expect(reason).toContain("OUTSIDE every git repository");
    expect(reason).toContain(`{"head": "${head}", "files": [{"path": "<path from the repository root>"`);
    expect(reason).toContain('"opened": true}]}');
    const command = reason.match(/^Record there: (.*)$/m)?.[1] ?? "";
    expect(command).toMatch(/^cd '.*' && bun "\$\(cc-plugin-root itp-hooks\)\/hooks\/lib\/review-round-cli\.ts" record --from \/tmp\/review-record-[0-9a-f]{8}\.json$/);
    // The example file in the JSON help is the same file as in the command.
    const file = command.split(" ").pop() ?? "";
    expect(reason).toContain(`for example ${file}, with one entry`);
    expect(reason).not.toContain("--file");
  });

  test("every denial suggests a record file of its own", () => {
    const { dir } = repository();
    const fileOf = (): string => (gate(dir).hookSpecificOutput.permissionDecisionReason ?? "").match(/--from (\S+)$/m)?.[1] ?? "";
    const [first, second] = [fileOf(), fileOf()];
    expect(first).toMatch(/^\/tmp\/review-record-[0-9a-f]{8}\.json$/);
    expect(second).not.toBe(first);
  });

  test("the suggested command works from a checkout whose path has a space", () => {
    const { dir } = repository("rrf with space-");
    const command = (gate(dir).hookSpecificOutput.permissionDecisionReason ?? "").match(/^Record there: (cd .*?) && /m)?.[1] ?? "";
    const r = spawnSync("sh", ["-c", `${command} && pwd -P`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(dir);
  });
});

describe("the gate shows the counts on allow and on deny", () => {
  test("allow stays allow, and the counts ride beside it, without a path", () => {
    const { dir, head } = repository();
    childSession = sessionThatRead(dir, ["a.txt"]);
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    const out = gate(dir).hookSpecificOutput;
    expect(out.permissionDecision).toBe("allow");
    expect(out.permissionDecisionReason).toBeUndefined();
    expect(out.additionalContext).toContain("of its 2 file(s), 1 opened (found in this session's log), 0 stated opened but not found in the log, 1 could not be opened");
    expect(JSON.stringify(out)).not.toMatch(ANY_PATH);
    moveHead(dir);
    expect(gate(dir).hookSpecificOutput.permissionDecisionReason).toContain("(the record on disk: of its 2 file(s), 1 opened");
    expect(statusHook(dir)).toContain("The record on disk: of its 2 file(s), 1 opened");
  });

  test("another guard's ask keeps its decision and its own prompt", async () => {
    const { dir, head } = repository();
    expect(record(dir, "--from", outside({ head, files: GOOD })).status).toBe(0);
    const { output } = await import("../pretooluse-helpers.ts");
    const input = { tool_name: "Bash", tool_input: { command: "gh pr create --title t --body b" }, cwd: dir } as Parameters<typeof runBashGuards>[0];
    const asking = async (): Promise<void> => {
      output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "another guard asks" } });
    };
    const r = await runBashGuards(input, [
      { name: "pretooluse-review-round-gate", main: reviewRoundGate, timeoutMs: 30_000, description: "test" },
      { name: "asks", main: asking, timeoutMs: 1000, description: "test" },
    ]);
    expect(r).toMatchObject({ decision: "ask", reason: "another guard asks", decidedBy: "asks" });
    expect(r.additionalContext.join("\n")).toContain("of its 2 file(s), 1 could not be opened");
  });
});

describe("records saved before this change", () => {
  test("an old-format record stays valid, is accepted with nothing added, and is shown without paths", () => {
    const { dir } = repository();
    storeOldFormat(dir);
    const facts = collectFacts(dir);
    if (facts === null) throw new Error("no facts");
    expect(validateArtifact(stored(dir), facts)).toEqual({ ok: true, failures: [] });
    expect(describeOpened(stored(dir))).toBeNull();
    expect(status(dir)).toContain("record  current for HEAD");
    expect(status(dir)).not.toMatch(ANY_PATH);
    expect(statusHook(dir)).not.toContain("The record on disk");
    expect(gate(dir).hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" } as GateOut["hookSpecificOutput"]);
  });

  test("counts that are malformed or do not add up read as not known, never as 0", () => {
    const base: ReviewRoundArtifact = { schema: 1, head_sha: "h", base_sha: "b", diff_sha256: "d", recorded_at: "t", files: SAVED };
    const shown = (opened: unknown) => describeOpened({ ...base, opened } as unknown as ReviewRoundArtifact);
    expect(shown({ opened: 0, not_confirmed: 0, could_not_open: 2 })).toContain("0 opened");
    expect(shown({ opened: 1, not_confirmed: 1, could_not_open: 0 })).toContain("1 opened (found in this session's log), 1 stated opened but not found");
    for (const bad of [{ opened: 2, not_confirmed: 2, could_not_open: 0 }, { opened: -1, not_confirmed: 3, could_not_open: 0 }, { opened: "unknown", not_confirmed: 1, could_not_open: 0 }]) {
      expect(shown(bad)).toContain("is not known");
    }
    for (const bad of [null, {}, { could_not_open: 3 }, { could_not_open: "1" }]) expect(shown(bad)).toContain("how many were opened is not known");
  });
});

describe("the changed-path list is read NUL-delimited", () => {
  test("editing an untracked file with a non-ASCII name changes the diff hash", () => {
    const { dir } = repository();
    writeFileSync(join(dir, "café.txt"), "one\n");
    writeFileSync(join(dir, " lead.txt"), "one\n");
    const before = collectFacts(dir);
    writeFileSync(join(dir, "café.txt"), "two\n");
    const after = collectFacts(dir);
    if (before === null || after === null) throw new Error("no facts");
    expect(sha256(after.diffText)).not.toBe(sha256(before.diffText));
    expect(after.changedPaths).toContain("café.txt");
    expect(after.changedPaths).toContain(" lead.txt");
  });

  test("a record with only ordinary names keeps its hash and paths", () => {
    const { dir } = repository();
    writeFileSync(join(dir, "new-file.md"), "untracked\n");
    const facts = collectFacts(dir);
    if (facts === null) throw new Error("no facts");
    // The line-based computation every earlier version used.
    const base = facts.baseSha;
    const tracked = lines(execFileSync("git", ["diff", "--name-only", base], { cwd: dir, encoding: "utf8" }));
    const untracked = lines(execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--full-name"], { cwd: dir, encoding: "utf8" }));
    let diffText = execFileSync("git", ["diff", base], { cwd: dir, encoding: "utf8" });
    for (const rel of untracked.toSorted()) diffText += `\n--- untracked ${rel} ${createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex")}\n`;
    expect(facts.diffText).toBe(diffText);
    expect(facts.changedPaths).toEqual([...new Set([...tracked, ...untracked])].toSorted());
  });
});

describe("the facts are read again just before saving", () => {
  test("a changed checkout saves nothing", async () => {
    const { dir } = repository();
    const { writeArtifactIfCurrent } = (await import("./review-round-state.ts")) as {
      writeArtifactIfCurrent?: (id: unknown, artifact: ReviewRoundArtifact, recollect: () => unknown) => string | null;
    };
    expect(typeof writeArtifactIfCurrent).toBe("function");
    const facts = collectFacts(dir);
    const id = identifyRepo(dir);
    if (facts === null || id === null) throw new Error("no facts");
    const artifact: ReviewRoundArtifact = {
      schema: 1,
      head_sha: facts.headSha,
      base_sha: facts.baseSha,
      diff_sha256: sha256(facts.diffText),
      recorded_at: "2026-12-25T00:00:00.000Z",
      files: SAVED,
    };
    writeFileSync(join(dir, "a.txt"), "edited after the facts were read\n");
    expect(writeArtifactIfCurrent!(id, artifact, () => collectFacts(dir))).toBeNull();
    expect(readArtifact(id)).toBeNull();
    writeFileSync(join(dir, "a.txt"), "feature\n");
    expect(writeArtifactIfCurrent!(id, artifact, () => collectFacts(dir))).not.toBeNull();
  });
});
