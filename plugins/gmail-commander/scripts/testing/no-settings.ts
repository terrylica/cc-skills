/**
 * For a test that calls the library in its own process: the standard settings files are looked for in a folder that does
 * not exist, so that the owner's own routes and private addresses are neither read nor able to change the test.
 */
import { afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useStandardFolder } from "../gmail-cli/lib/standard-folder.ts";

export function withoutStandardSettings(): void {
  useStandardFolder(join(tmpdir(), "gmail-commander-no-settings"));
  afterAll(() => useStandardFolder(undefined));
}
