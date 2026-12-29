/**
 * Where the owner's settings stand: ~/.claude/tools. What the files there close counts in every run; the variables
 * GMAIL_ROUTES_FILE and GMAIL_PRIVATE_ADDRESSES_FILE only add a file to them.
 */
import { homedir } from "node:os";
import { join } from "node:path";

let folder: string | undefined;
export const standardFile = (name: string): string => join(folder ?? join(homedir(), ".claude", "tools"), name);

/**
 * Only for a test that calls the library in its own process, so that it never reads the owner's files: no program calls
 * it, and no flag or variable reaches it. A test of a program starts it with another HOME, where there is no sign-in either.
 */
export const useStandardFolder = (dir: string | undefined): void => void (folder = dir);
