/**
 * The programs that the owner allows to send: `send-program` lines of the private rules file, and nothing else. That a
 * script is committed, or what it says about itself, opens nothing: an agent can write and commit one. Used by
 * mail-sender-guard.ts and gmail-send-guard.ts, and by gmail-draft-guard.sh as a program: exit 0 when the file may run.
 *
 * On a computer without a rules file nobody made that choice. There the two older guards go on as before for a program that
 * is committed and unchanged and has their marker.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { loadSenderRules, type SenderRules } from "../../scripts/gmail-cli/lib/sender-rules.ts";

const real = (path: string) => realpathSync(path.replace(/^~(?=\/)/, homedir()));
/** Whether this file is one of the programs: the same file, and the same content when the line gives its hash. */
export function isNamed(programs: SenderRules["programs"], path: string): boolean {
  return programs.some((p) => {
    try {
      return real(p.path) === real(path) && (!p.sha256 || new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") === p.sha256);
    } catch {
      return false;
    }
  });
}
/** Tracked by git, and the same as in the last commit. Anything that cannot be found out counts as no. */
function isCommitted(path: string): boolean {
  const git = (...args: string[]) => spawnSync("git", ["-C", dirname(path), ...args, "--", path], { stdio: "ignore", timeout: 3000 }).status === 0;
  return git("ls-files", "--error-unmatch") && git("diff", "--quiet", "HEAD");
}
/** For the older guards. `marked`: the program has the marker that let it run before there were rules files. */
export function mayRun(path: string, marked: boolean): boolean {
  let rules: SenderRules | null;
  try {
    rules = loadSenderRules();
  } catch {
    return false; // a rules file that cannot be used names nothing
  }
  return rules ? isNamed(rules.programs, path) : marked && isCommitted(path);
}

if (import.meta.main) process.exit(process.argv[2] && mayRun(process.argv[2], process.argv[3] === "--marked") ? 0 : 1);
