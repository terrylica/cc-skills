// Runs the both-directions probe of gmail-draft-guard.sh in the marketplace unit suite.
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

test("gmail-draft-guard.probe.sh: every case answers as expected", () => {
  const r = Bun.spawnSync(["bash", join(import.meta.dir, "gmail-draft-guard.probe.sh")]);
  const lines = r.stdout.toString().split("\n");
  expect(lines.filter((l) => l.includes("FAIL"))).toEqual([]);
  expect(lines.filter((l) => l.startsWith("  ok")).length).toBeGreaterThan(55);
  expect(r.exitCode).toBe(0);
});
