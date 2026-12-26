/**
 * The file form of a self-review record: `review-round-cli.ts record --from FILE`.
 *
 * WHY IT EXISTS. `--file 'path=verdict'` puts every changed path into the command. A repository whose
 * PreToolUse hook refuses commands that name a protected folder could therefore never record a review
 * of a change in such a folder, except by overriding the gate each time.
 *
 * WHAT IT MUST NOT BECOME: a way to read a file, or a way to slip something past the reader of the
 * command log. So:
 *   - nothing from the file is ever printed. Failures are counts and entry numbers, never a path, a
 *     verdict or a parser message (JSON.parse quotes its input);
 *   - the file must lie outside every git work tree and must not be a link;
 *   - it names the full commit it was written for, and its paths must be exactly the changed ones;
 *   - the record and the output say how many of the recorded paths the repository's own Read hooks
 *     refuse, or that this is not known; the count is bounded in time (COUNT_BUDGET_MS).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { MIN_VERDICT_CHARS, type RepoFacts, type ReviewRoundArtifact } from "./review-round-artifact.ts";

export const MAX_RECORD_FILE_BYTES = 1_000_000;

type FileVerdict = ReviewRoundArtifact["files"][number];
export type RecordFileResult = { ok: true; files: FileVerdict[] } | { ok: false; failures: string[] };

const entries = (numbers: readonly number[]): string =>
  `${numbers.slice(0, 5).join(", ")}${numbers.length > 5 ? ", …" : ""}`;

const refuse = (...failures: string[]): RecordFileResult => ({ ok: false, failures });

/** Pure: does this text hold one distinct verdict for exactly the changed files of exactly this head? */
export function parseRecordFile(text: string, facts: RepoFacts): RecordFileResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse("the record file is not JSON");
  }
  const { head, files } = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { head?: unknown; files?: unknown };
  if (typeof head !== "string" || !Array.isArray(files) || files.length === 0) {
    return refuse('the record file must be {"head": "<full commit>", "files": [{"path": "…", "verdict": "…"}, …]}');
  }

  const failures: string[] = [];
  if (head !== facts.headSha) {
    failures.push(`the record file was not written for HEAD ${facts.headSha} ("head" must be that full commit)`);
  }

  const changed = new Set(facts.changedPaths);
  const seenPaths = new Set<string>();
  const seenVerdicts = new Set<string>();
  const wrong = { shape: [] as number[], extra: [] as number[], twice: [] as number[], short: [] as number[], same: [] as number[] };
  const out: FileVerdict[] = [];
  for (const [index, entry] of files.entries()) {
    const number = index + 1;
    const { path, verdict } = (entry ?? {}) as { path?: unknown; verdict?: unknown };
    if (typeof path !== "string" || typeof verdict !== "string") {
      wrong.shape.push(number);
      continue;
    }
    const said = verdict.trim();
    if (!changed.has(path)) wrong.extra.push(number);
    if (seenPaths.has(path)) wrong.twice.push(number);
    if (said.length < MIN_VERDICT_CHARS) wrong.short.push(number);
    if (seenVerdicts.has(said)) wrong.same.push(number);
    seenPaths.add(path);
    seenVerdicts.add(said);
    out.push({ path, verdict: said });
  }
  const missing = facts.changedPaths.filter((p) => !seenPaths.has(p)).length;
  if (missing > 0) failures.push(`${missing} of ${changed.size} changed file(s) have no verdict`);
  const say = (numbers: number[], what: string): void => {
    if (numbers.length > 0) failures.push(`${numbers.length} ${what} (entry ${entries(numbers)})`);
  };
  say(wrong.shape, 'entries without a "path" and a "verdict" text');
  say(wrong.extra, "recorded path(s) are not changed files of this head");
  say(wrong.twice, "path(s) are recorded twice");
  say(wrong.short, `verdict(s) are under ${MIN_VERDICT_CHARS} characters`);
  say(wrong.same, "verdict(s) repeat the text of an earlier entry");
  return failures.length > 0 ? refuse(...failures) : { ok: true, files: out };
}

function insideAWorkTree(dir: string): boolean {
  try {
    return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() === "true";
  } catch {
    return false;
  }
}

/** Reads the file, or says why not without quoting anything of it. */
export function readRecordFile(path: string, cwd: string): { ok: true; text: string } | { ok: false; failure: string } {
  const full = resolve(cwd, path);
  try {
    const stat = lstatSync(full);
    if (!stat.isFile()) return { ok: false, failure: "the record file must be a plain file, not a link or a folder" };
    if (stat.size > MAX_RECORD_FILE_BYTES) return { ok: false, failure: `the record file is larger than ${MAX_RECORD_FILE_BYTES} bytes` };
    if (insideAWorkTree(dirname(full))) return { ok: false, failure: "the record file must lie outside every git repository, for example in /tmp" };
    return { ok: true, text: readFileSync(full, "utf8") };
  } catch {
    return { ok: false, failure: "the record file cannot be read" };
  }
}

interface HookCommand {
  type?: string;
  command?: string;
  args?: string[];
  onFailure?: string;
}

/** The commands the repository's committed settings run before a Read. */
function readHooks(root: string): HookCommand[] {
  const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")) as {
    hooks?: { PreToolUse?: { matcher?: string; hooks?: HookCommand[] }[] };
  };
  return (settings.hooks?.PreToolUse ?? [])
    .filter(({ matcher }) => !matcher || matcher === "*" || new RegExp(`^(?:${matcher})$`).test("Read"))
    .flatMap((group) => group.hooks ?? [])
    .filter((hook) => hook.type === "command" && typeof hook.command === "string");
}

/** Longest one hook may take to answer for one path. */
export const HOOK_TIMEOUT_MS = 15_000;
/**
 * Longest the whole count may take. Hooks are asked once per path, one after another, so without a
 * total the wait would grow with paths x hooks x 15 s. When the total is reached the count is not known.
 */
export const COUNT_BUDGET_MS = 30_000;

export interface CountLimits {
  readonly totalMs: number;
  readonly perHookMs: number;
}

const DEFAULT_LIMITS: CountLimits = { totalMs: COUNT_BUDGET_MS, perHookMs: HOOK_TIMEOUT_MS };

/** Throws when the hook does not answer in time or at all; the count is then not known. */
function refusesRead(hook: HookCommand, root: string, path: string, deadline: number, perHookMs: number): boolean {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error("out of time");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root };
  const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(root, path) }, cwd: root });
  const options = { cwd: root, env, input, encoding: "utf8" as const, timeout: Math.min(perHookMs, left) };
  const expand = (word: string): string => word.replaceAll(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, () => root);
  const run = hook.args ? spawnSync(expand(hook.command!), hook.args.map(expand), options) : spawnSync("sh", ["-c", hook.command!], options);
  // A hook stopped at its timeout (or one that could not start) did not answer, whatever onFailure says.
  if (run.error !== undefined || run.signal !== null) throw new Error("the hook did not answer");
  if (run.status === 2) return true;
  if (run.status !== 0) {
    if (hook.onFailure === "block") return true;
    throw new Error("the hook did not answer");
  }
  return /"permissionDecision"\s*:\s*"(?:deny|ask)"/.test(run.stdout);
}

/**
 * How many of these paths the repository itself does not let an agent read. The repository's own
 * PreToolUse hooks are asked, so nothing about any repository is written down here. `null`: it has no
 * such hook, a hook did not answer, or the whole count ran past `limits.totalMs`; the caller must say
 * so rather than write 0.
 */
export function countProtected(root: string, paths: readonly string[], limits: CountLimits = DEFAULT_LIMITS): number | null {
  const deadline = Date.now() + limits.totalMs;
  try {
    const hooks = readHooks(root);
    if (hooks.length === 0) return null;
    return paths.filter((path) => hooks.some((hook) => refusesRead(hook, root, path, deadline, limits.perHookMs))).length;
  } catch {
    return null;
  }
}
