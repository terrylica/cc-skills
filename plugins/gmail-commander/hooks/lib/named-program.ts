/**
 * The programs that the owner allows to send: `send-program` lines of the private rules file, and nothing else. That a
 * script is committed, or what it says about itself, opens nothing: an agent can write and commit one. Used by
 * mail-sender-guard.ts and gmail-send-guard.ts, and by gmail-draft-guard.sh as a program: exit 0 when the file may run.
 *
 * OTHER WORKTREES. Programs keep their data beside themselves, so an agent has to run the copy of its own worktree. A line
 * therefore also covers the same path in another worktree of the same repository, when the content is one that stood there
 * on origin/main. Only on origin/main, and not in the commits of a merged branch: a commit alone proves nothing. Git is
 * asked on this computer only, and only for a file of that name that would be refused otherwise. With a hash in the line
 * the hash decides instead. Not seen: a changed module beside an unchanged program.
 *
 * On a computer without a rules file nobody made that choice. There the two older guards go on as before for a program that
 * is committed and unchanged and has their marker.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, relative } from "node:path";
import { loadSenderRules, type SenderRules } from "../../scripts/gmail-cli/lib/sender-rules.ts";

const MAIN = "refs/remotes/origin/main";
const real = (path: string) => realpathSync(path.replace(/^~(?=\/)/, homedir()));

/** The output of git in a folder; undefined when it fails. It never asks the network, and nothing from outside names another repository. */
function git(folder: string, args: string[], input?: string | Buffer): string | undefined {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const r = spawnSync("git", ["-C", folder, ...args], { env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }, input, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], timeout: 2000 });
  return r.status === 0 ? r.stdout.trim() : undefined;
}
/** The repository that a file belongs to, the same for all its worktrees, and the path of the file in it. */
function placeOf(file: string): { repository: string; path: string } | undefined {
  const [common, top] = git(dirname(file), ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"])?.split("\n") ?? [];
  return common && top ? { repository: real(common), path: relative(real(top), file) } : undefined;
}
/** Whether this content stood at this path in a state of origin/main. */
function isMerged(folder: string, path: string, body: string | Buffer): boolean {
  const id = git(folder, ["hash-object", "--stdin"], body);
  if (!id) return false;
  if (git(folder, ["rev-parse", "--verify", "--quiet", `${MAIN}:${path}`]) === id) return true;
  return !!git(folder, ["-c", "log.showSignature=false", "-c", "log.showRoot=true", "log", "-1", "--format=%H", "--first-parent", "--diff-merges=first-parent", `--find-object=${id}`, MAIN, "--", `:(top,literal)${path}`]);
}

export interface Standing {
  named: boolean;
  /** For a file that a line nearly covers: why it does not, and what to do. */
  why?: string;
}
/** Whether a line covers this file. `body`: what will run, when that is not what the file holds now. */
export function standingOf(programs: SenderRules["programs"], path: string, body?: string): Standing {
  let why: string | undefined;
  for (const p of programs) {
    try {
      const [line, file] = [real(p.path), real(path)];
      if (basename(line) !== basename(file)) continue;
      const place = line === file ? undefined : placeOf(file);
      if (line !== file) {
        const mine = placeOf(line);
        if (!place || !mine || mine.repository !== place.repository || mine.path !== place.path) continue;
      }
      if (!place && !p.sha256) return { named: true };
      const text = body ?? readFileSync(file);
      if (p.sha256) {
        if (new Bun.CryptoHasher("sha256").update(text).digest("hex") === p.sha256) return { named: true };
        why = "The owner's send-program line for it gives the hash of another content. Only the owner can change that line.";
        continue;
      }
      if (place && isMerged(dirname(file), place.path, text)) return { named: true };
      why =
        "The owner allows this program, but this copy in another worktree is none of its versions on origin/main, as far as this computer knows them. " +
        "If you did not change it, run `git fetch origin` and bring your branch up to date. If you changed it, test it with its test file; a live run waits for the merge or is the owner's decision. " +
        "Do not run the copy of another checkout instead: it writes its data there, and not in your branch.";
    } catch {
      // No such file, so this line covers nothing here.
    }
  }
  return why ? { named: false, why } : { named: false };
}
/** Tracked by git, and the same as in the last commit. Anything that cannot be found out counts as no. */
const isCommitted = (path: string) => git(dirname(path), ["ls-files", "--error-unmatch", "--", path]) !== undefined && git(dirname(path), ["diff", "--quiet", "HEAD", "--", path]) !== undefined;
/** For the older guards. `marked`: the program has the marker that let it run before there were rules files. */
export function mayRun(path: string, marked: boolean): Standing {
  let rules: SenderRules | null;
  try {
    rules = loadSenderRules();
  } catch {
    return { named: false }; // a rules file that cannot be used names nothing
  }
  return rules ? standingOf(rules.programs, path) : { named: marked && isCommitted(path) };
}

if (import.meta.main) {
  const found = process.argv[2] ? mayRun(process.argv[2], process.argv[3] === "--marked") : { named: false };
  if (found.why) console.log(found.why);
  process.exit(found.named ? 0 : 1);
}
