/**
 * A program that stands in a repository, committed and unchanged, can do many things beside mail; refusing every run of it
 * because it could also send would stop that work. A script written for one occasion gets no such trust, whatever it says
 * about itself. Used by mail-sender-guard.ts and gmail-send-guard.ts.
 */
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

/** Tracked by git, and the same as in the last commit. Anything that cannot be found out counts as no. */
export function isCommitted(path: string): boolean {
  const git = (...args: string[]) => spawnSync("git", ["-C", dirname(path), ...args, "--", path], { stdio: "ignore", timeout: 3000 }).status === 0;
  return git("ls-files", "--error-unmatch") && git("diff", "--quiet", "HEAD");
}
const VERB = /^-{0,2}(?:send|reply|forward|notify|deliver|mail|email)(?:[-_:.=].*)?$/i;
const SENDER_NAME = /(?:^|[-_./])(?:send|sender|mailer)(?:[-_.]|$)/i;
/** Whether this run is for sending: by the name of the program, or by a word behind it. */
export const runIsForSending = (path: string, args: readonly string[]): boolean => SENDER_NAME.test(path.split("/").slice(-2).join("/")) || args.some((a) => VERB.test(a));
