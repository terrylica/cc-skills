/**
 * The self-review record file: `review-round-cli.ts record --from FILE`, the one way to record.
 *
 * WHY A FILE. Paths given as arguments put every changed path into the command. A repository whose
 * PreToolUse hook refuses commands that name a protected folder could then never record a review of
 * a change in such a folder, except by overriding the gate each time.
 *
 * WHAT IT MUST NOT BECOME: a way to read a file, or a way to slip something past the reader of the
 * command log. So:
 *   - nothing from the file is ever printed. Failures are counts and entry numbers, never a path, a
 *     verdict or a parser message (JSON.parse quotes its input);
 *   - the file is checked before anything else looks at the checkout, and read through ONE descriptor:
 *     opened without following a final link, proved a regular file with one name on that descriptor,
 *     and read from it with the size cap enforced while reading;
 *   - its folder must lie outside every git repository: not in a work tree, not in a bare repository,
 *     not in a Git metadata folder. When git cannot answer, the file is refused;
 *   - it names the full commit it was written for, and its paths must be exactly the changed ones;
 *   - every entry says, as "opened": true or false, whether the agent opened that file; the record
 *     keeps only counts of that, checked against the session log (review-round-session-log.ts);
 *   - a record is reported by counts only, never by path (`describeOpened` and `validateArtifact`
 *     in review-round-artifact.ts).
 *
 * WHAT IT DOES NOT DEFEND AGAINST, stated rather than hidden: the folder check asks git about the
 * file's folder by name, after the file is open. A process of the same user that swaps a parent folder
 * between the open and that check can make the check look at another folder. Such a process can read
 * the file itself anyway, so this is out of scope.
 */

import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { MIN_VERDICT_CHARS, type RepoFacts, type ReviewRoundArtifact } from "./review-round-artifact.ts";

export const MAX_RECORD_FILE_BYTES = 1_000_000;

/** One entry of the record file: a verdict, and whether the agent says it opened the file. */
export type RecordEntry = ReviewRoundArtifact["files"][number] & { opened: boolean };
export type RecordFileResult = { ok: true; files: RecordEntry[] } | { ok: false; failures: string[] };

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
    return refuse('the record file must be {"head": "<full commit>", "files": [{"path": "…", "verdict": "…", "opened": true}, …]}');
  }

  const failures: string[] = [];
  if (head !== facts.headSha) {
    failures.push(`the record file was not written for HEAD ${facts.headSha} ("head" must be that full commit)`);
  }

  const changed = new Set(facts.changedPaths);
  const seenPaths = new Set<string>();
  const seenVerdicts = new Set<string>();
  const wrong = { shape: [] as number[], opened: [] as number[], extra: [] as number[], twice: [] as number[], short: [] as number[], same: [] as number[] };
  const out: RecordEntry[] = [];
  for (const [index, entry] of files.entries()) {
    const number = index + 1;
    const { path, verdict, opened } = (entry ?? {}) as { path?: unknown; verdict?: unknown; opened?: unknown };
    if (typeof path !== "string" || typeof verdict !== "string") {
      wrong.shape.push(number);
      continue;
    }
    if (typeof opened !== "boolean") wrong.opened.push(number);
    const said = verdict.trim();
    if (!changed.has(path)) wrong.extra.push(number);
    if (seenPaths.has(path)) wrong.twice.push(number);
    if (said.length < MIN_VERDICT_CHARS) wrong.short.push(number);
    if (seenVerdicts.has(said)) wrong.same.push(number);
    seenPaths.add(path);
    seenVerdicts.add(said);
    out.push({ path, verdict: said, opened: opened === true });
  }
  const missing = facts.changedPaths.filter((p) => !seenPaths.has(p)).length;
  if (missing > 0) failures.push(`${missing} of ${changed.size} changed file(s) have no verdict`);
  const say = (numbers: number[], what: string): void => {
    if (numbers.length > 0) failures.push(`${numbers.length} ${what} (entry ${entries(numbers)})`);
  };
  say(wrong.shape, 'entries without a "path" and a "verdict" text');
  say(wrong.opened, 'entries without "opened": true or false');
  say(wrong.extra, "recorded path(s) are not changed files of this head");
  say(wrong.twice, "path(s) are recorded twice");
  say(wrong.short, `verdict(s) are under ${MIN_VERDICT_CHARS} characters`);
  say(wrong.same, "verdict(s) repeat the text of an earlier entry");
  return failures.length > 0 ? refuse(...failures) : { ok: true, files: out };
}

/** Every GIT_* variable is dropped, so the caller's GIT_DIR or ceiling cannot steer discovery. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return { ...env, GIT_DISCOVERY_ACROSS_FILESYSTEM: "1", LC_ALL: "C", LANG: "C" };
}

/**
 * Where a folder stands. "inside": git found a repository around it (a work tree, a bare repository,
 * or a Git metadata folder: `rev-parse` exits 0 in all three). "outside": git said, in its own words,
 * that there is none. "unknown": anything else (git missing, timed out, or refused for another reason,
 * such as a repository owned by someone else), which the caller treats as inside.
 */
export function repositoryAround(dir: string): "inside" | "outside" | "unknown" {
  const run = spawnSync("git", ["rev-parse", "--is-inside-work-tree", "--is-inside-git-dir", "--is-bare-repository"], {
    cwd: dir,
    env: gitEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
  if (run.error !== undefined || run.signal !== null) return "unknown";
  if (run.status === 0) return "inside";
  if (run.status === 128 && /\bnot a git repository\b/.test(run.stderr)) return "outside";
  return "unknown";
}

type ReadResult = { ok: true; text: string } | { ok: false; failure: string };

const PLAIN_FILE_ONLY = "the record file must be a plain file, not a link, a folder or a special file";

/**
 * Reads the file, or says why not without quoting anything of it. Called before the checkout is
 * looked at: `collectFacts` reads untracked files, so a refused file must be refused before it runs.
 */
export function readRecordFile(path: string, cwd: string): ReadResult {
  const full = resolve(cwd, path);
  // A cheap first look by name, so a device or a pipe is never even opened.
  let named: ReturnType<typeof lstatSync>;
  try {
    named = lstatSync(full);
  } catch {
    return { ok: false, failure: "the record file cannot be read" };
  }
  if (!named.isFile()) return { ok: false, failure: PLAIN_FILE_ONLY };

  let fd: number;
  try {
    // O_NOFOLLOW: a final link is refused by the open itself. O_NONBLOCK: a pipe swapped in after
    // the look above cannot hang the open; the descriptor check below then refuses it.
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, failure: code === "ELOOP" ? PLAIN_FILE_ONLY : "the record file cannot be read" };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { ok: false, failure: PLAIN_FILE_ONLY };
    if (opened.dev !== named.dev || opened.ino !== named.ino) return { ok: false, failure: "the record file changed while it was opened" };
    // A second name (a hard link) could be a file inside a repository under an outside name.
    if (opened.nlink !== 1) return { ok: false, failure: "the record file must have exactly one name (no hard links)" };

    const where = repositoryAround(dirname(full));
    if (where === "inside") {
      return { ok: false, failure: "the record file must lie outside every git repository, for example in /tmp" };
    }
    if (where === "unknown") {
      return { ok: false, failure: "the record file was refused: git could not say whether its folder is in a repository" };
    }

    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_RECORD_FILE_BYTES) return { ok: false, failure: `the record file is larger than ${MAX_RECORD_FILE_BYTES} bytes` };
      chunks.push(Buffer.from(buffer.subarray(0, n)));
    }
    return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { ok: false, failure: "the record file cannot be read" };
  } finally {
    closeSync(fd);
  }
}
