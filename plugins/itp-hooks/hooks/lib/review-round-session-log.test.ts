/**
 * The "opened" check against a made-up session log, in the shape Claude Code writes: an assistant
 * line holds a tool_use, a later user line holds its tool_result.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OpenedCounts } from "./review-round-artifact.ts";
import { checkOpened, sessionLogFiles } from "./review-round-session-log.ts";

const ROOT = "/work/repo";
const ID = "0f0e0d0c-1111-2222-3333-444455556666";
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    chmodSync(join(dir, "projects", "-work-repo"), 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Each line names its session, as every line on a real log does; `extra` can change or drop it. */
const use = (id: string, name: string, input: object, extra: object = {}): string =>
  JSON.stringify({ type: "assistant", sessionId: ID, ...extra, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, extra: object = {}, isError?: boolean): string =>
  JSON.stringify({ type: "user", sessionId: ID, ...extra, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "…", ...(isError === undefined ? {} : { is_error: isError }) }] } });

/** A config dir with this session's main log and, optionally, one subagent log. */
function config(main: string[], subagent: string[] | null = null, mainTail = "\n"): NodeJS.ProcessEnv {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rrs-")));
  created.push(dir);
  const project = projectOf(dir);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${ID}.jsonl`), main.join("\n") + mainTail);
  if (subagent !== null) {
    mkdirSync(join(project, ID, "subagents"), { recursive: true });
    writeFileSync(join(project, ID, "subagents", "agent-1.jsonl"), `${subagent.join("\n")}\n`);
  }
  return { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: ID };
}

const entry = (path: string, opened = true) => ({ path, opened });
const projectOf = (env: NodeJS.ProcessEnv | string): string => join(typeof env === "string" ? env : env.CLAUDE_CONFIG_DIR!, "projects", "-work-repo");

describe("what counts as opened", () => {
  const log = [
    JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
    use("t1", "Read", { file_path: `${ROOT}/read.md` }),
    result("t1"),
    use("t2", "Read", { file_path: `${ROOT}/denied.md` }),
    result("t2", { toolDenialKind: "permission-rule" }, true),
    use("t3", "Edit", { file_path: `${ROOT}/failed-edit.md` }),
    result("t3", {}, true),
    use("t4", "Bash", { command: `cat ${ROOT}/shell.md` }),
    result("t4"),
    use("t5", "Read", { file_path: `${ROOT}/no-result.md` }),
    use("t6", "Write", { file_path: `${ROOT}/written.md` }),
    result("t6"),
    use("t7", "NotebookEdit", { notebook_path: `${ROOT}/book.ipynb` }),
    result("t7"),
    use("t8", "Read", { file_path: "/elsewhere/read.md" }),
    result("t8"),
  ];

  test("a successful Read, Write or NotebookEdit counts", () => {
    const env = config(log);
    expect(checkOpened(ROOT, [entry("read.md"), entry("written.md"), entry("book.ipynb")], env)).toEqual({ opened: 3, not_confirmed: 0, could_not_open: 0 });
  });

  test("a denied Read, a failed Edit, a shell command and another checkout never count", () => {
    const env = config(log);
    const stated = ["denied.md", "failed-edit.md", "shell.md"].map((p) => entry(p));
    expect(checkOpened(ROOT, stated, env)).toEqual({ opened: 0, not_confirmed: 3, could_not_open: 0 });
    expect(checkOpened("/elsewhere-not", [entry("read.md")], env)).toEqual({ opened: 0, not_confirmed: 1, could_not_open: 0 });
  });

  test("a stated file whose call has no result is not known; the same call on another file changes nothing", () => {
    const env = config(log);
    expect(checkOpened(ROOT, [entry("no-result.md")], env)).toEqual({ opened: "unknown", not_confirmed: "unknown", could_not_open: 0 });
    expect(checkOpened(ROOT, [entry("read.md"), entry("denied.md"), entry("no-result.md", false)], env)).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 1 });
  });

  test("a subagent's Read counts", () => {
    const env = config([use("m1", "Bash", { command: "true" }), result("m1")], [use("s1", "Read", { file_path: `${ROOT}/by-subagent.md` }), result("s1")]);
    expect(checkOpened(ROOT, [entry("by-subagent.md")], env)).toEqual({ opened: 1, not_confirmed: 0, could_not_open: 0 });
  });

  test("stated not opened is counted apart, whatever the log says", () => {
    const env = config(log);
    expect(checkOpened(ROOT, [entry("read.md", false), entry("read.md"), entry("denied.md")], env)).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 1 });
  });

  test("a final line still being written is ignored, not an unknown format", () => {
    const env = config([...log, '{"type":"assistant","message":{"content":[{"type":"tool_use"'], null, "");
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 1, not_confirmed: 0, could_not_open: 0 });
  });
});

describe("when the log cannot be checked, the answer is unknown, never 0 and never confirmed", () => {
  const UNKNOWN: OpenedCounts = { opened: "unknown", not_confirmed: "unknown", could_not_open: 1 };
  const stated = [entry("read.md"), entry("other.md", false)];
  const log = [use("t1", "Read", { file_path: `${ROOT}/read.md` }), result("t1")];

  test("no session id, an id that is no id, no config dir, no log for this session", () => {
    expect(checkOpened(ROOT, stated, {})).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, stated, { ...config(log), CLAUDE_CODE_SESSION_ID: "../x" })).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, stated, { CLAUDE_CONFIG_DIR: "/nonexistent", CLAUDE_CODE_SESSION_ID: ID })).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, stated, { ...config(log), CLAUDE_CODE_SESSION_ID: "another-session" })).toEqual(UNKNOWN);
  });

  test("a log in a format this does not know", () => {
    expect(checkOpened(ROOT, stated, config([JSON.stringify({ kind: "event", tool_use: "Read" })]))).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, stated, config([...log, 'not json but names "tool_use"']))).toEqual(UNKNOWN);
  });

  test("the size limit or the time limit reached", () => {
    expect(checkOpened(ROOT, stated, config(log), { timeMs: 2000, bytes: 10 })).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, stated, config(log), { timeMs: -1, bytes: 1_000_000 })).toEqual(UNKNOWN);
  });

  test("the files of the session are found, subagents included", () => {
    const env = config(log, log);
    expect(sessionLogFiles(env)?.map((f) => f.split("/").slice(-2).join("/"))).toEqual([`-work-repo/${ID}.jsonl`, "subagents/agent-1.jsonl"]);
  });
});

describe("only this session's own events count", () => {
  const OTHER = "99999999-8888-7777-6666-555555555555";
  const UNKNOWN: OpenedCounts = { opened: "unknown", not_confirmed: "unknown", could_not_open: 0 };
  const bash = [use("b1", "Bash", { command: "true" }), result("b1")];

  test("history a fork copied in, marked forkedFrom, does not count; the fork's own events do", () => {
    const fork = { forkedFrom: { sessionId: OTHER, messageUuid: "m1" } };
    const env = config([
      use("t1", "Read", { file_path: `${ROOT}/inherited.md` }, fork),
      result("t1", fork),
      use("t2", "Read", { file_path: `${ROOT}/own.md` }),
      result("t2"),
    ]);
    expect(checkOpened(ROOT, [entry("inherited.md"), entry("own.md")], env)).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 0 });
  });

  test("events stamped with another session's id do not count, in the call or in the result", () => {
    const other = { sessionId: OTHER };
    const env = config([
      use("t1", "Read", { file_path: `${ROOT}/other-call.md` }, other),
      result("t1"),
      use("t2", "Read", { file_path: `${ROOT}/other-result.md` }),
      result("t2", other),
    ]);
    expect(checkOpened(ROOT, [entry("other-call.md")], env)).toEqual({ opened: 0, not_confirmed: 1, could_not_open: 0 });
    // This session's own call, answered only on another session's line: its result is not recognised.
    expect(checkOpened(ROOT, [entry("other-result.md")], env)).toEqual({ opened: "unknown", not_confirmed: "unknown", could_not_open: 0 });
  });

  test("a resumed session, the same id across a pause, still counts", () => {
    const env = config([use("t1", "Read", { file_path: `${ROOT}/before.md` }), result("t1"), JSON.stringify({ type: "system", subtype: "resume", sessionId: ID }), use("t2", "Read", { file_path: `${ROOT}/after.md` }), result("t2")]);
    expect(checkOpened(ROOT, [entry("before.md"), entry("after.md")], env)).toEqual({ opened: 2, not_confirmed: 0, could_not_open: 0 });
  });

  test("an event that names no session gives unknown", () => {
    const env = config([...bash, use("t1", "Read", { file_path: `${ROOT}/read.md` }, { sessionId: undefined }), result("t1")]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ ...UNKNOWN });
  });
});

describe("an incomplete scan gives unknown, never a definite number", () => {
  const UNKNOWN: OpenedCounts = { opened: "unknown", not_confirmed: "unknown", could_not_open: 0 };
  const bash = [use("b1", "Bash", { command: "true" }), result("b1")];
  const read = [use("t1", "Read", { file_path: `${ROOT}/read.md` }), result("t1")];

  test("a file result in an envelope this does not know", () => {
    const odd = JSON.stringify({ type: "progress", sessionId: ID, data: { message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "…" }] } } });
    const env = config([...bash, use("t1", "Read", { file_path: `${ROOT}/read.md` }), odd]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("a file-tool call in a form this does not know", () => {
    const env = config([...bash, ...read, use("t2", "Write", { content: "no path" })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("copies of the request sent to the model are not events, and change nothing", () => {
    const blob = JSON.stringify({ type: "api-request-blob", messages: [{ content: [{ type: "tool_use", id: "x", name: "Read", input: { file_path: `${ROOT}/only-in-a-copy.md` } }] }] });
    const env = config([...read, blob]);
    expect(checkOpened(ROOT, [entry("read.md"), entry("only-in-a-copy.md")], env)).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 0 });
  });

  test("a subagent folder that exists but cannot be read", () => {
    const env = config(read, read);
    chmodSync(join(projectOf(env), ID, "subagents"), 0o000);
    try {
      expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
    } finally {
      chmodSync(join(projectOf(env), ID, "subagents"), 0o755);
    }
  });

  test("a project folder that cannot be searched", () => {
    const env = config(read);
    chmodSync(projectOf(env), 0o000);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("a log that is a link", () => {
    const env = config(read, read);
    const sub = join(projectOf(env), ID, "subagents");
    symlinkSync(join(sub, "agent-1.jsonl"), join(sub, "agent-2.jsonl"));
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("the time limit counts the search for the log", () => {
    const env = config(read);
    for (let i = 0; i < 4000; i++) mkdirSync(join(env.CLAUDE_CONFIG_DIR!, "projects", `other-${i}`));
    expect(checkOpened(ROOT, [entry("read.md")], env, { timeMs: 5, bytes: 1_000_000 })).toEqual(UNKNOWN);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 1, not_confirmed: 0, could_not_open: 0 });
  });
});

describe("a stated file whose call of this session has no recognised result is unknown", () => {
  const UNKNOWN: OpenedCounts = { opened: "unknown", not_confirmed: "unknown", could_not_open: 0 };
  const call = use("t1", "Read", { file_path: `${ROOT}/read.md` });
  const answer = (item: object, message: object = {}): string =>
    JSON.stringify({ type: "user", sessionId: ID, message: { role: "user", content: [item], ...message } });

  test("a result in an unfamiliar shape", () => {
    const env = config([call, answer({ type: "tool_output", tool_use_id: "t1", content: "…" })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("a result under an unfamiliar key", () => {
    const env = config([call, answer({ type: "text", text: "…" }, { results: [{ type: "tool_result", tool_use_id: "t1", content: "…" }] })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("a valid last line without its newline is used", () => {
    const env = config([call, result("t1")], null, "");
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 1, not_confirmed: 0, could_not_open: 0 });
  });

  test("a half-written result as the last line", () => {
    const env = config([call, result("t1").slice(0, 60)], null, "");
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test("an unanswered call on a file that is not in the record changes nothing", () => {
    const env = config([call, result("t1"), use("t2", "Read", { file_path: `${ROOT}/elsewhere.md` }), result("t2").slice(0, 60)], null, "");
    expect(checkOpened(ROOT, [entry("read.md"), entry("denied.md")], env)).toEqual({ opened: 1, not_confirmed: 1, could_not_open: 0 });
  });

  test("a denied or failed result is an answer: not confirmed, not unknown", () => {
    const env = config([call, result("t1", { toolDenialKind: "permission-rule" }, true)]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 0, not_confirmed: 1, could_not_open: 0 });
  });

  test("is_error true written as text is an outcome this does not know", () => {
    const env = config([call, answer({ type: "tool_result", tool_use_id: "t1", content: "…", is_error: "true" })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test('status "running" alone leaves the call unanswered', () => {
    const env = config([call, answer({ type: "tool_result", tool_use_id: "t1", content: "…", status: "running" })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });

  test('status "running" followed by a normal result: the later result is read', () => {
    const env = config([call, answer({ type: "tool_result", tool_use_id: "t1", content: "…", status: "running" }), result("t1")]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 1, not_confirmed: 0, could_not_open: 0 });
  });

  test('status "failed" is a known failure: answered, not confirmed', () => {
    const env = config([call, answer({ type: "tool_result", tool_use_id: "t1", content: "…", status: "failed" })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual({ opened: 0, not_confirmed: 1, could_not_open: 0 });
  });

  test("a message whose content is not a list but holds a tool event", () => {
    const env = config([call, result("t1"), JSON.stringify({ type: "user", sessionId: ID, message: { content: { type: "tool_result", tool_use_id: "t9" } } })]);
    expect(checkOpened(ROOT, [entry("read.md")], env)).toEqual(UNKNOWN);
  });
});
