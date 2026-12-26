/**
 * Checks a record's "opened" statements against Claude Code's own log of this session.
 *
 * A file counts as opened only when, in this session's log (the main log or a subagent's), a file tool
 * (Read, Edit, Write, NotebookEdit) was called on exactly that path in this checkout AND its result is
 * in the log and is not an error or a denial. A denied Read never counts. A file named in a shell
 * command, or covered by a general diff, does not count.
 *
 * Where it looks: CLAUDE_CODE_SESSION_ID names the session; the log is
 * <config dir>/projects/<any>/<id>.jsonl, plus <id>/subagents/**\/*.jsonl beside it, with the config
 * dir from CLAUDE_CONFIG_DIR, else ~/.claude. The logs are read as a stream under one total time limit
 * and one total size limit. No process is started, no hook is added, nothing from the repository runs.
 *
 * WHEN IT CANNOT TELL, it says so: with no session id, no log, a log in a format it does not know, or
 * a limit reached, the confirmation is "unknown", never 0 and never confirmed.
 *
 * WHAT IT DOES NOT PROVE, stated rather than hidden:
 *   - a trace shows that a file was opened, not that it was understood;
 *   - the log is a file the same user can edit, so it is evidence, not proof;
 *   - other agents (Codex, for example) keep no such log, so for them the answer is "unknown".
 */

import { type Dirent, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { OpenedCounts } from "./review-round-artifact.ts";

export const LOG_TIME_LIMIT_MS = 2000;
export const LOG_SIZE_LIMIT_BYTES = 512 * 1024 * 1024;

export interface LogLimits {
  readonly timeMs: number;
  readonly bytes: number;
}

const FILE_TOOLS: Record<string, string> = { Read: "file_path", Edit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/** The session's log files, main log first; null when there is no session id or no log. */
export function sessionLogFiles(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const id = env.CLAUDE_CODE_SESSION_ID ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return null;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const found: string[] = [];
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const main = join(projects, folder, `${id}.jsonl`);
    if (existsSync(main)) found.push(main);
    collect(join(projects, folder, id, "subagents"), found, 0);
  }
  return found.length > 0 ? found : null;
}

/** Every *.jsonl below `dir`, links not followed, a few levels deep at most. */
function collect(dir: string, into: string[], depth: number): void {
  if (depth > 4) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, into, depth + 1);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) into.push(path);
  }
}

class LimitReached extends Error {}
class UnknownFormat extends Error {}

interface ToolUse { type: "tool_use"; id?: unknown; name?: unknown; input?: Record<string, unknown> }
interface ToolResult { type: "tool_result"; tool_use_id?: unknown; is_error?: unknown }

/**
 * The absolute paths that a file tool opened successfully, across these logs. Throws LimitReached or
 * UnknownFormat; the caller turns either into "unknown".
 */
function openedPaths(files: readonly string[], limits: LogLimits): Set<string> {
  const deadline = performance.now() + limits.timeMs;
  let budget = limits.bytes;
  const opened = new Set<string>();
  let understood = 0;

  for (const file of files) {
    const asked = new Map<string, string>(); // tool_use id -> path, within this one log
    const take = (line: string): void => {
      // Only lines that carry a tool call or result are parsed; the rest are skipped unread.
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return;
      let entry: { type?: unknown; toolDenialKind?: unknown; message?: { content?: unknown } };
      try {
        entry = JSON.parse(line);
      } catch {
        throw new UnknownFormat();
      }
      const content = entry?.message?.content;
      if ((entry?.type !== "assistant" && entry?.type !== "user") || !Array.isArray(content)) return;
      understood++;
      for (const item of content as (ToolUse | ToolResult)[]) {
        if (item?.type === "tool_use" && typeof item.id === "string" && typeof item.name === "string") {
          const key = FILE_TOOLS[item.name];
          const path = key === undefined ? undefined : item.input?.[key];
          if (typeof path === "string" && path.startsWith("/")) asked.set(item.id, resolve(path));
        } else if (item?.type === "tool_result" && typeof item.tool_use_id === "string") {
          const path = asked.get(item.tool_use_id);
          if (path !== undefined && item.is_error !== true && entry.toolDenialKind === undefined) opened.add(path);
        }
      }
    };
    budget = streamLines(file, budget, deadline, take);
  }
  if (understood === 0) throw new UnknownFormat();
  return opened;
}

/** Feeds each complete line to `take`; a final line without its newline (being written) is dropped. */
function streamLines(file: string, budget: number, deadline: number, take: (line: string) => void): number {
  if (!lstatSync(file).isFile()) return budget;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return budget;
    const chunk = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder("utf8"); // a character split between two chunks stays whole
    let rest = "";
    for (;;) {
      if (performance.now() > deadline) throw new LimitReached();
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return budget;
      budget -= n;
      if (budget < 0) throw new LimitReached();
      const lines = (rest + decoder.write(chunk.subarray(0, n))).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line !== "") take(line);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The opened counts of a record: statements checked against the session log. `root` is the checkout's
 * top folder; each entry's path is taken from there.
 */
export function checkOpened(
  root: string,
  entries: readonly { path: string; opened: boolean }[],
  env: NodeJS.ProcessEnv = process.env,
  limits: LogLimits = { timeMs: LOG_TIME_LIMIT_MS, bytes: LOG_SIZE_LIMIT_BYTES },
): OpenedCounts {
  const stated = entries.filter((e) => e.opened);
  const could_not_open = entries.length - stated.length;
  const unknown: OpenedCounts = { opened: "unknown", not_confirmed: "unknown", could_not_open };
  const files = sessionLogFiles(env);
  if (files === null) return unknown;
  let seen: Set<string>;
  try {
    seen = openedPaths(files, limits);
  } catch {
    return unknown;
  }
  const opened = stated.filter((e) => seen.has(join(root, e.path))).length;
  return { opened, not_confirmed: stated.length - opened, could_not_open };
}
