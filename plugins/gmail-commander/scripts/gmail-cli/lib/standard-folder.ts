/**
 * Where the owner's settings stand: ~/.claude/tools. What the files there close counts in every run; the variables
 * GMAIL_ROUTES_FILE and GMAIL_PRIVATE_ADDRESSES_FILE only add a file to them.
 */
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

let folder: string | undefined;
export const standardFile = (name: string): string => join(folder ?? join(homedir(), ".claude", "tools"), name);

/**
 * Only for a test that calls the library in its own process, so that it never reads the owner's files: no program calls
 * it, and no flag or variable reaches it. A test of a program starts it with another HOME, where there is no sign-in either.
 */
export const useStandardFolder = (dir: string | undefined): void => void (folder = dir);

/**
 * Whether there is nothing by that name, the one case in which a settings file counts as not made. A link whose target is
 * gone is something, on the way to the file too, and so is a folder that cannot be looked into: then this throws, or says
 * false and reading the file fails.
 */
export function nothingAt(path: string): boolean {
  const isThere = (p: string) => {
    try {
      lstatSync(p);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  };
  if (isThere(path)) return false;
  let above = dirname(path);
  while (!isThere(above) && above !== dirname(above)) above = dirname(above);
  statSync(above); // follows links: a folder that is a link to nothing throws here
  return true;
}
