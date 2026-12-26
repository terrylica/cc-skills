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
 * Only this session's own events count: history a fork copied in from another session does not (see
 * `openedPaths`).
 *
 * WHEN IT CANNOT TELL, it says so: with no session id, no log, a folder or log that exists but cannot
 * be read, a log or event in a form it does not know, an event that names no session, a limit
 * reached (the time limit starts before the search for the log), or a stated file that is not
 * confirmed but has a call of this session whose result was not recognised, the confirmation is
 * "unknown", never 0 and never confirmed. A last line without its newline is used when it is valid
 * JSON and dropped when it is not (it is still being written).
 *
 * WHAT IT DOES NOT PROVE, stated rather than hidden:
 *   - a trace shows that a file was opened, not that it was understood;
 *   - the log is a file the same user can edit, so it is evidence, not proof;
 *   - other agents (Codex, for example) keep no such log, so for them the answer is "unknown".
 */

import { type Dirent, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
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

/** Line types known not to be events: copies of what was sent to the model, which repeat earlier events. */
const NOT_EVENTS = new Set(["api-request-blob"]);

/** The scan could not be completed; the caller turns this into "unknown". */
class Incomplete extends Error {}

const absent = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/**
 * The session's log files, main log first; null when there is no session id or no log. Throws
 * Incomplete when something that exists cannot be read, or when `deadline` passes during the search.
 */
export function sessionLogFiles(env: NodeJS.ProcessEnv = process.env, deadline = Number.POSITIVE_INFINITY): string[] | null {
  const id = env.CLAUDE_CODE_SESSION_ID ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return null;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const found: string[] = [];
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch (error) {
    if (absent(error)) return null;
    throw new Incomplete();
  }
  for (const folder of folders) {
    if (performance.now() > deadline) throw new Incomplete();
    const main = join(projects, folder, `${id}.jsonl`);
    try {
      lstatSync(main);
      found.push(main);
    } catch (error) {
      if (!absent(error)) throw new Incomplete();
    }
    collect(join(projects, folder, id, "subagents"), found, 0);
  }
  return found.length > 0 ? found : null;
}

/** Every *.jsonl below `dir`, links not followed. A folder or log that exists but cannot be read throws. */
function collect(dir: string, into: string[], depth: number): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (absent(error)) return;
    throw new Incomplete();
  }
  if (depth > 4 && entries.length > 0) throw new Incomplete();
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, into, depth + 1);
    else if (entry.name.endsWith(".jsonl")) into.push(path); // a link or other non-file is refused when read
  }
}

interface ToolUse { type: "tool_use"; id?: unknown; name?: unknown; input?: Record<string, unknown> }
interface ToolResult { type: "tool_result"; tool_use_id?: unknown; is_error?: unknown; status?: unknown }

/**
 * Success: no error flag (or false), no denial and no status. A known failure: is_error true, a
 * denial, or status "failed". Anything else is an outcome this does not know.
 */
function resultOutcome(item: ToolResult, denial: unknown): "success" | "failure" | "other" {
  if (item.is_error === true || denial !== undefined || item.status === "failed") return "failure";
  if ((item.is_error === undefined || item.is_error === false) && !("status" in item)) return "success";
  return "other";
}

/** Does this value hold a tool call or result anywhere inside it? */
function holdsToolEvent(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null || depth > 12) return false;
  const type = (value as { type?: unknown }).type;
  if (type === "tool_use" || type === "tool_result") return true;
  return Object.values(value).some((v) => holdsToolEvent(v, depth + 1));
}

/**
 * The absolute paths that a file tool opened successfully in session `id`, across these logs.
 *
 * PROVENANCE. Every event line names its session in `sessionId`; a subagent's log names its parent
 * session. A fork copies the parent's history into the new session's log, rewrites `sessionId` to the
 * new id and marks each copied line with `forkedFrom` (measured on this Mac's logs, 2026-12-26). So a
 * call or result counts only when its line has `sessionId` equal to `id` and no `forkedFrom`; a line
 * that names no session makes the answer unknown. A resumed session keeps its id, so its events count.
 *
 * UNANSWERED CALLS. This session's own file calls whose result is not recognised (a result in a shape
 * or under a key this does not know, or a half-written last line) are returned in `unanswered`;
 * `checkOpened` turns a stated file that is not confirmed and has such a call into "unknown". A result
 * is recognised only with an outcome this knows (`resultOutcome`): success, or a known failure (is_error
 * true, a denial, status "failed"), which answers the call without confirming it. An unanswered call on any other file changes
 * nothing, because interrupted calls are normal.
 *
 * Throws Incomplete for anything else that leaves the scan incomplete: a complete line that is not
 * JSON, a tool event in an envelope this does not know (or in a message whose content is not a list),
 * a file-tool call in a form it does not know, or a limit reached.
 */
function openedPaths(files: readonly string[], id: string, deadline: number, bytes: number): { opened: Set<string>; unanswered: Set<string> } {
  let budget = bytes;
  const opened = new Set<string>();
  const unanswered = new Set<string>();
  let understood = 0;

  for (const file of files) {
    const asked = new Map<string, string>(); // tool_use id -> path, within this one log
    const take = (line: string): void => {
      // Only lines that carry a tool call or result are parsed; the rest are skipped unread.
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return;
      let entry: { type?: unknown; sessionId?: unknown; forkedFrom?: unknown; toolDenialKind?: unknown; message?: { content?: unknown } };
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Incomplete();
      }
      if (NOT_EVENTS.has(entry?.type as string)) return;
      if (entry?.type !== "assistant" && entry?.type !== "user") {
        if (holdsToolEvent(entry)) throw new Incomplete();
        return;
      }
      const content = entry.message?.content;
      if (!Array.isArray(content)) {
        if (holdsToolEvent(content)) throw new Incomplete();
        return;
      }
      understood++;
      const named = typeof entry.sessionId === "string";
      const own = named && entry.sessionId === id && entry.forkedFrom === undefined;
      for (const item of content as (ToolUse | ToolResult)[]) {
        if (item?.type === "tool_use" && typeof item.name === "string" && FILE_TOOLS[item.name] !== undefined) {
          const path = item.input?.[FILE_TOOLS[item.name]!];
          if (typeof item.id !== "string" || typeof path !== "string" || !path.startsWith("/") || !named) throw new Incomplete();
          if (own) asked.set(item.id, resolve(path));
        } else if (item?.type === "tool_result" && typeof item.tool_use_id === "string") {
          const path = asked.get(item.tool_use_id);
          if (path === undefined) continue;
          if (!named) throw new Incomplete();
          if (!own) continue;
          // Only outcomes this knows: success, or a known failure. Anything else leaves the call
          // unanswered, and a later result for the same id is still read.
          const outcome = resultOutcome(item, entry.toolDenialKind);
          if (outcome === "other") continue;
          asked.delete(item.tool_use_id);
          if (outcome === "success") opened.add(path);
        }
      }
    };
    budget = streamLines(file, budget, deadline, take);
    for (const path of asked.values()) unanswered.add(path);
  }
  if (understood === 0) throw new Incomplete();
  return { opened, unanswered };
}

/** Feeds each line to `take`. A last line without its newline is used when it is valid JSON, else dropped. */
function streamLines(file: string, budget: number, deadline: number, take: (line: string) => void): number {
  if (!lstatSync(file).isFile()) throw new Incomplete();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Incomplete();
    const chunk = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder("utf8"); // a character split between two chunks stays whole
    let rest = "";
    for (;;) {
      if (performance.now() > deadline) throw new Incomplete();
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) {
        const last = rest + decoder.end();
        if (last.trim() === "") return budget;
        try {
          JSON.parse(last);
        } catch {
          return budget; // still being written
        }
        take(last);
        return budget;
      }
      budget -= n;
      if (budget < 0) throw new Incomplete();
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
  // One deadline for the whole check, the search for the logs included.
  const deadline = performance.now() + limits.timeMs;
  let seen: { opened: Set<string>; unanswered: Set<string> };
  try {
    const files = sessionLogFiles(env, deadline);
    if (files === null) return unknown;
    seen = openedPaths(files, env.CLAUDE_CODE_SESSION_ID!, deadline, limits.bytes);
  } catch {
    return unknown;
  }
  const notFound = stated.filter((e) => !seen.opened.has(join(root, e.path)));
  // A stated file that is not confirmed but has a call whose result was not recognised: not known.
  if (notFound.some((e) => seen.unanswered.has(join(root, e.path)))) return unknown;
  return { opened: stated.length - notFound.length, not_confirmed: notFound.length, could_not_open };
}
