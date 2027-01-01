/**
 * The programs that the owner allows to send: `send-program` lines of the private rules file, and nothing else. That a
 * script is committed, or what it says about itself, opens nothing: an agent can write and commit one. Used by
 * mail-sender-guard.ts and gmail-send-guard.ts, and by gmail-draft-guard.sh as a program: exit 0 when the file is named.
 */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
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
/** The same for a caller without the rules. A rules file that cannot be used names nothing. */
export function isNamedHere(path: string): boolean {
  try {
    return isNamed(loadSenderRules()?.programs ?? [], path);
  } catch {
    return false;
  }
}

if (import.meta.main) process.exit(process.argv[2] && isNamedHere(process.argv[2]) ? 0 : 1);
