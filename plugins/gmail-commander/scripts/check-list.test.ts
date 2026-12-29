// `gmail check-list <file>` checks a candidate for the private-address list by itself: no mail, no sign-in, no network, and
// whatever state the standard list is in. It names lines by their number and never an address.
//
// Run: bun test plugins/gmail-commander/scripts/check-list.test.ts
import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkCandidate, loadPrivateAddresses, parsePrivateAddresses } from "./gmail-cli/lib/private-addresses.ts";
import { useStandardFolder } from "./gmail-cli/lib/standard-folder.ts";

setDefaultTimeout(60_000);
const dir = mkdtempSync(join(tmpdir(), "gmail-check-list-"));
const tools = join(dir, ".claude", "tools");
const candidate = join(dir, "candidate.txt");
const standard = join(tools, "gmail-private-addresses.txt");
const required = `${standard}.required`;
const GOOD = ["# mine", "", "boss@example.com", "visible-address desk@example.com", "old@example.com before 2026-12-01T00:00:00Z", "no-ai-domain corp.example"];
const put = (path: string, lines: string[]) => writeFileSync(path, `${lines.join("\n")}\n`);
beforeEach(() => {
  rmSync(tools, { recursive: true, force: true });
  mkdirSync(tools, { recursive: true });
  put(candidate, GOOD);
});
afterAll(() => {
  useStandardFolder(undefined);
  rmSync(dir, { recursive: true, force: true });
});

/** Without an account, and with a preload that fails on any request and on any look at a sign-in. */
writeFileSync(join(dir, "alone.ts"), `const no = (what: string) => () => { console.log("ASKED " + what); throw new Error(what); };\nObject.assign(globalThis, { fetch: no("the network") });\nconst file = Bun.file.bind(Bun);\nObject.assign(Bun, { spawn: no("another program"), file: (p: unknown) => (String(p).endsWith(".json") ? no("a sign-in")() : file(p as string)) });\n`);
const check = async (args = [candidate], env: Record<string, string> = {}) => {
  const p = Bun.spawn(["bun", "--preload", join(dir, "alone.ts"), join(import.meta.dir, "gmail-cli/cli.ts"), "check-list", ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const all = stdout + stderr;
  expect(all).not.toMatch(/ASKED|@|example\.|\.example|    at /);
  return { code: await p.exited, all, lines: [...all.matchAll(/^line (\d+)/gm)].map((m) => Number(m[1])) };
};

test("a good candidate is said to be good, with what it holds", async () => {
  const r = await check();
  expect([r.code, r.lines]).toEqual([0, []]);
  expect(r.all).toContain("3 addresses");
  expect(r.all).toContain("1 no-ai-domain");
});

test("every line that is wrong is named by its number and by what is wrong with it", async () => {
  put(candidate, [...GOOD, "Boss <boss@example.com>", "ok@example.com", "visible-address", "a@example.com before tomorrow", "no-ai-domain corp", "a@example.com b@example.com", "visible-address c@example.com before 2026-12-01T00:00:00Z"]);
  const r = await check();
  expect([r.code, r.lines]).toEqual([1, [7, 9, 10, 11, 12, 13]]);
  for (const why of ["one bare email address", "after visible-address", "ISO-8601 UTC time", "one domain after no-ai-domain"]) expect(r.all).toContain(why);
});

// The program shows what this function says, and ends with 0 or 1 by it: that is what the first two tests look at.
test("it finds a fault exactly where a program would refuse the list", () => {
  useStandardFolder(tools);
  for (const line of ["boss@example.com", "BOSS@Example.com ", "boss", "@example.com", "boss@example.com,", "'boss@example.com'", "visible-address  desk@example.com", "visible-addresses desk@example.com", "no-ai-domain corp.example.", "no-ai-domain a b.example", "a@example.com before 2026-12-01", "a@example.com before 2026-02-30T00:00:00Z", "a@example.com before 2028-02-29T00:00:00Z", "a@example.com BEFORE 2026-12-01T00:00Z", "  # boss", "\ufeffboss@example.com"]) {
    put(candidate, [line, "more@example.org"]); // a candidate of comments alone is empty, see below
    let good = true;
    try {
      parsePrivateAddresses(line);
    } catch {
      good = false;
    }
    expect([line, checkCandidate(candidate).good]).toEqual([line, good]);
  }
});

test("a cut-off on a day that does not exist is refused, by the check and by the programs", async () => {
  for (const [day, good] of [["2026-02-30T00:00:00Z", false], ["2027-02-29T10:00Z", false], ["2026-04-31T00:00:00.000Z", false], ["2026-12-01T24:00:00Z", false], ["2028-02-29T00:00:00Z", true], ["2026-12-31T23:59:59.999Z", true]] as const) {
    put(candidate, [`a@example.com before ${day}`]);
    expect([day, (await check()).code]).toEqual([day, good ? 0 : 1]);
    if (good) expect(parsePrivateAddresses(`a@example.com before ${day}`).entries).toHaveLength(1);
    else expect(() => parsePrivateAddresses(`a@example.com before ${day}`)).toThrow("line 1");
  }
});

test("the lines that the standard list must hold: each one that the candidate lacks, by its number in the required file", async () => {
  put(required, ["# must be there", "BOSS@example.com", "visible-address   desk@example.com", "desk@example.com", "", "no-ai-domain other.example"]);
  const r = await check();
  expect(r.code).toBe(1);
  expect([...r.all.matchAll(/^required line (\d+)/gm)].map((m) => Number(m[1]))).toEqual([4, 6]);
  put(required, ["boss@example.com"]);
  expect((await check()).code).toBe(0);
  // It says the same as the check of the list in its place.
  put(standard, GOOD);
  expect(loadPrivateAddresses(standard)?.entries).toHaveLength(3);
  // A required file beside the candidate is not the one that counts.
  put(`${candidate}.required`, ["nobody@example.com"]);
  expect((await check()).code).toBe(0);
  rmSync(`${candidate}.required`);
});

test("a required file that names no line or cannot be read is a fault, because every program would refuse then", async () => {
  put(required, ["# nothing"]);
  expect((await check()).code).toBe(1);
  put(required, ["boss@example.com"]);
  chmodSync(required, 0);
  expect((await check()).code).toBe(1);
  chmodSync(required, 0o600);
});

test("it works when the standard list is missing or broken, the routes file too, and whatever the variables name", async () => {
  expect((await check()).code).toBe(0);
  put(standard, ["this is no address"]);
  writeFileSync(join(tools, "gmail-routes.json"), "{ broken");
  expect((await check()).code).toBe(0);
  chmodSync(standard, 0);
  expect((await check([candidate], { GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "nowhere"), GMAIL_ROUTES_FILE: join(dir, "nowhere") })).code).toBe(0);
  chmodSync(standard, 0o600);
});

test("a candidate that is empty is told apart from a good one, and one that is not there is a fault", async () => {
  put(candidate, ["# nothing yet"]);
  const empty = await check();
  expect([empty.code, empty.all.includes("closes nothing")]).toEqual([1, true]);
  for (const args of [[join(dir, "gone")], [dir], [], [candidate, "more"]]) expect([args.length, (await check(args)).code]).toEqual([args.length, 1]);
});
