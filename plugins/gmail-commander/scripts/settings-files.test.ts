// GMAIL_ROUTES_FILE and GMAIL_PRIVATE_ADDRESSES_FILE name further files. They never switch off what the standard files
// in ~/.claude/tools close. The real programs against a fake Gmail, with made-up mail and a made-up sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/settings-files.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(30_000); // a test here starts many programs, and this computer can be busy

const BOSS = "boss@example.com";
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "settings-files-"));
const tools = join(dir, ".claude", "tools");
const other = join(dir, "other.json");
const otherList = join(dir, "other.txt");
beforeEach(() => {
  g.reset();
  g.labels = [{ id: "L1", name: "Owner only" }, { id: "L2", name: "Also closed" }];
  for (const f of [tools, other, otherList]) rmSync(f, { recursive: true, force: true });
  mkdirSync(tools, { recursive: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const standard = (o: unknown) => writeFileSync(join(tools, "gmail-routes.json"), typeof o === "string" ? o : JSON.stringify(o));
const named = (o: unknown) => writeFileSync(other, JSON.stringify(o));
const list = (text: string) => writeFileSync(join(tools, "gmail-private-addresses.txt"), text);
const run = async (args: string[], env: Record<string, string> = { GMAIL_ROUTES_FILE: other }) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "office", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};
const CLI = "gmail-cli/cli.ts";
/** One program for each way in: the CLI library, and connect() of the scripts. */
const READS: string[][] = [[CLI, "read", "a"], ["attribution-parse.ts", "--id", "a", "--account", "office"]];
const codes = async (env?: Record<string, string>) => {
  const out: number[] = [];
  for (const args of READS) out.push((await run(args, env)).code);
  return out;
};
const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };

describe("the closed labels of the standard routes file always count", () => {
  test.each([
    ["names the account without them", { office: { route: "direct", closed_labels: ["Also closed"] } }],
    ["names it plainly", { office: "direct" }],
    ["does not name it", { home: "direct" }],
    ["is empty", {}],
  ])("the other file %s", async (_name, o) => {
    standard({ office: { route: "direct", closed_labels: ["Owner only"] } });
    named(o);
    g.msgs = [a];
    expect(await codes()).toEqual([0, 0]);
    g.msgs = [{ ...a, labels: ["L1"] }];
    expect(await codes()).toEqual([5, 5]);
  });
  test("those of the other file count too, and the standard file alone is as it was", async () => {
    standard({ office: { route: "direct", closed_labels: ["Owner only"] } });
    named({ office: { route: "direct", closed_labels: ["Also closed"] } });
    g.msgs = [{ ...a, labels: ["L2"] }];
    expect(await codes()).toEqual([5, 5]);
    expect(await codes({})).toEqual([0, 0]);
  });
  test("on Google's route as well, and an account that only the standard file names keeps its route", async () => {
    standard({ office: { route: "google-mcp", mailbox: "personal", closed_labels: ["Owner only"] } });
    g.msgs = [{ ...a, labels: ["L1"] }];
    for (const o of [{ office: { route: "google-mcp", mailbox: "personal" } }, {}]) {
      named(o);
      g.forget();
      expect(await codes()).toEqual([5, 5]);
      expect(g.requests.filter((r) => !r.startsWith("mcp "))).toEqual([]);
    }
  });
  test("whether a list is complete is not for the other file to say when the standard file names the account", async () => {
    standard({ office: { route: "google-mcp", mailbox: "workspace" } });
    named({ office: { route: "google-mcp", mailbox: "personal" } });
    g.msgs = [a];
    expect((await run([CLI, "list"])).code).toBe(8);
  });
  test("a standard file that cannot be understood, and another way to write the account, still stop everything", async () => {
    named({ office: "direct" });
    g.msgs = [a];
    standard("{");
    expect(await codes()).toEqual([1, 1]);
    standard({ OFFICE: { route: "direct", closed_labels: ["Owner only"] } });
    expect(await codes()).toEqual([1, 1]);
    expect(g.requests).toEqual([]);
  });
  test("a token without a name is refused when the standard file has an account with closed labels", async () => {
    standard({ office: { route: "direct", closed_labels: ["Owner only"] } });
    named({});
    const r = await run(["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"]);
    expect([r.code === 0, r.stderr.includes("--account"), g.requests]).toEqual([false, true, []]);
  });
});

describe("the standard private-address list always counts", () => {
  const env = { GMAIL_PRIVATE_ADDRESSES_FILE: otherList };
  test("beside the other list, and when that one is empty or missing", async () => {
    list(`${BOSS}\n`);
    g.msgs = [{ ...a, from: BOSS }];
    expect(await codes(env)).toEqual([5, 5]);
    writeFileSync(otherList, "\n");
    expect(await codes(env)).toEqual([5, 5]);
    writeFileSync(otherList, "ann@example.net\nno-ai-domain example.org\n");
    expect(await codes(env)).toEqual([5, 5]);
    g.msgs = [{ ...a, from: "ann@example.net" }];
    expect(await codes(env)).toEqual([5, 5]);
    g.msgs = [{ ...a, from: "it@example.org", subject: "NO AI" }];
    expect(await codes(env)).toEqual([5, 5]);
    g.msgs = [{ ...a, from: "cat@example.net" }];
    expect(await codes(env)).toEqual([0, 0]);
  });
  test("one that cannot be read, or lacks a required line, refuses every read", async () => {
    writeFileSync(otherList, `${BOSS}\n`);
    g.msgs = [a];
    list("no address\n");
    expect(await codes(env)).toEqual([6, 6]);
    list("\n");
    writeFileSync(join(tools, "gmail-private-addresses.txt.required"), `${BOSS}\n`);
    expect(await codes(env)).toEqual([6, 6]);
    rmSync(join(tools, "gmail-private-addresses.txt"));
    expect(await codes(env)).toEqual([6, 6]);
    expect(g.requests).toEqual([]);
  });
});

describe("a settings file that is there and cannot be followed is not a missing one", () => {
  const gone = join(dir, "gone");
  const file = (name: string) => join(tools, name);
  const both = async (env: Record<string, string> = {}) => {
    g.msgs = [a];
    g.forget();
    const out = await codes(env);
    return [...out, g.requests.length];
  };
  test("a link to nothing: routes, address list and required lines, standard and extra", async () => {
    expect(await both()).toEqual([0, 0, expect.any(Number)]); // nothing by that name
    for (const [name, code] of [["gmail-routes.json", 1], ["gmail-private-addresses.txt", 6], ["gmail-private-addresses.txt.required", 6]] as const) {
      symlinkSync(gone, file(name));
      expect([name, await both()]).toEqual([name, [code, code, 0]]);
      rmSync(file(name));
    }
    symlinkSync(gone, other);
    expect(await both({ GMAIL_ROUTES_FILE: other })).toEqual([1, 1, 0]);
    symlinkSync(gone, otherList);
    expect(await both({ GMAIL_PRIVATE_ADDRESSES_FILE: otherList })).toEqual([6, 6, 0]);
  });
  test("the folder of the settings is a link to nothing, or a file, or closed", async () => {
    for (const [make, undo] of [
      [() => symlinkSync(gone, tools), () => rmSync(tools)],
      [() => writeFileSync(tools, "x"), () => rmSync(tools)],
      [() => mkdirSync(tools, { mode: 0o000 }), () => (chmodSync(tools, 0o700), rmSync(tools, { recursive: true }))],
    ] as const) {
      rmSync(tools, { recursive: true, force: true });
      make();
      const got = await both();
      undo();
      expect([got[0]! > 0, got[1]! > 0, got[2]]).toEqual([true, true, 0]);
    }
  });
  test("a link to a real file works, and no folder at all is nothing by that name", async () => {
    writeFileSync(other, JSON.stringify({ office: { route: "direct", closed_labels: ["Owner only"] } }));
    symlinkSync(other, file("gmail-routes.json"));
    g.msgs = [{ ...a, labels: ["L1"] }];
    expect(await codes({})).toEqual([5, 5]);
    rmSync(join(dir, ".claude"), { recursive: true, force: true });
    g.msgs = [a];
    expect(await codes({})).toEqual([0, 0]);
  });
});
