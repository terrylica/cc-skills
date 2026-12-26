/**
 * The "opened" check against a made-up session log, in the shape Claude Code writes: an assistant
 * line holds a tool_use, a later user line holds its tool_result.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OpenedCounts } from "./review-round-artifact.ts";
import { checkOpened, sessionLogFiles } from "./review-round-session-log.ts";

const ROOT = "/work/repo";
const ID = "0f0e0d0c-1111-2222-3333-444455556666";
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const use = (id: string, name: string, input: object): string =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, extra: object = {}, isError?: boolean): string =>
  JSON.stringify({ type: "user", ...extra, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "…", ...(isError === undefined ? {} : { is_error: isError }) }] } });

/** A config dir with this session's main log and, optionally, one subagent log. */
function config(main: string[], subagent: string[] | null = null, mainTail = "\n"): NodeJS.ProcessEnv {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rrs-")));
  created.push(dir);
  const project = join(dir, "projects", "-work-repo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${ID}.jsonl`), main.join("\n") + mainTail);
  if (subagent !== null) {
    mkdirSync(join(project, ID, "subagents"), { recursive: true });
    writeFileSync(join(project, ID, "subagents", "agent-1.jsonl"), `${subagent.join("\n")}\n`);
  }
  return { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: ID };
}

const entry = (path: string, opened = true) => ({ path, opened });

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

  test("a denied Read, a failed Edit, a shell command, a call without result and another checkout never count", () => {
    const env = config(log);
    const stated = ["denied.md", "failed-edit.md", "shell.md", "no-result.md"].map((p) => entry(p));
    expect(checkOpened(ROOT, stated, env)).toEqual({ opened: 0, not_confirmed: 4, could_not_open: 0 });
    expect(checkOpened("/elsewhere-not", [entry("read.md")], env)).toEqual({ opened: 0, not_confirmed: 1, could_not_open: 0 });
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
