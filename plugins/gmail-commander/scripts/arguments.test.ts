// Every word on the command line is known, or the program stops before any request and names the word: nothing is ever
// ignored in silence, because an ignored recipient, label or draft id changes what is written, read or deleted.
// Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/arguments.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ArgumentError, readArguments } from "./gmail-cli/lib/arguments.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(30_000);
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "gmail-arguments-"));
const out = join(dir, "out.json");
mkdirSync(join(dir, ".claude", "tools"), { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
beforeEach(() => {
  g.reset();
  rmSync(out, { force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const run = async (args: string[]) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};
const cli = (...args: string[]) => ["gmail-cli/cli.ts", ...args];
const NEW = ["--subject", "s", "--body", "b"];
const builder = (...args: string[]) => ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", ...args];
const audit = (...args: string[]) => ["gmail-drafts-audit.ts", "--account", "home", ...args];
const headerOf = (m: Msg, name: string): string => (m.payload!.headers as Array<{ name: string; value: string }>).find((h) => h.name === name)?.value ?? "";

/** The command, and the word that has to stand in the sentence. */
const REFUSED: Array<[string[], string]> = [
  // An extra word.
  [cli("draft", "--to", "ann@example.net", "bob@example.net", ...NEW), "bob@example.net"],
  [cli("draft", "--to", "ann@example.net,", "bob@example.net", ...NEW), "bob@example.net"],
  [cli("draft", "--to", "ann@example.net", "--subject", "Two", "words", "--body", "b"), "words"],
  [cli("draft", "--to", "ann@example.net", ...NEW, "--attach", "a.pdf", "b.pdf"), "b.pdf"],
  [cli("draft-update", "r1", "r2", "--to", "ann@example.net", ...NEW), "r2"],
  [cli("draft-delete", "r1", "r2"), "r2"],
  [cli("drafts", "r1"), "r1"],
  [cli("list", "from:ann@example.net"), "from:ann@example.net"],
  [cli("read", "a", "b"), "b"],
  [cli("export", "label:x", "-o", out), "label:x"],
  [cli("auth", "home"), "home"],
  [builder("--to", "ann@example.net,", "bob@example.net", "--subject", "s"), "bob@example.net"],
  [builder("--to", "ann@example.net", "--cc", "copy@example.net", "more@example.net", "--subject", "s"), "more@example.net"],
  [builder("--to", "ann@example.net", "--subject", "s", "—cc", "copy@example.net"), "—cc"],
  [builder("--to", "ann@example.net", "--subject", "s", "--prune-superseded", "yes"), "yes"],
  [audit("--keep", "r111111111111", "r222222222222", "--prune"), "r222222222222"],
  // An unknown flag.
  [cli("draft", "--to", "ann@example.net", "--cc", "copy@example.net", ...NEW), "--cc"],
  [cli("list", "--account", "work"), "--account"],
  [cli("list", "--account=work"), "--account"],
  [cli("search", "x", "-x"), "-x"],
  [builder("--to", "ann@example.net", "--subject", "s", "--bcc", "copy@example.net"), "--bcc"],
  [builder("--to", "ann@example.net", "--subject", "s", "--bcc=copy@example.net"), "--bcc"],
  [builder("--reply-to", "a", "-to", "ann@example.net"), "-to"],
  [audit("--kep", "r111111111111", "--prune"), "--kep"],
  // A flag that this command does not use.
  [cli("search", "x", "-l", "INBOX"), "--label"],
  [cli("list", "-q", "from:ann@example.net"), "--query"],
  [cli("read", "a", "--to", "ann@example.net"), "--to"],
  [cli("drafts", "--label", "INBOX"), "--label"],
  [cli("draft", "--to", "ann@example.net", ...NEW, "--message-id", "a@example.net"), "--message-id"],
  // A flag that takes one value, given twice.
  [cli("draft", "--to", "ann@example.net", "--to", "bob@example.net", ...NEW), "--to"],
  [cli("draft", "--to", "ann@example.net", ...NEW, "--reply-to", "a", "--reply-to=b"), "--reply-to"],
  [cli("list", "-n", "5", "--number", "10"), "--number"],
  [cli("export", "-q", "x", "-q", "y", "-o", out), "--query"],
  [builder("--to", "ann@example.net", "--subject", "s", "--subject", "t"), "--subject"],
  [builder("--reply-to", "a", "--reply-to", "b"), "--reply-to"],
  [builder("--to", "ann@example.net", "--subject", "s", "--from", "You <you@example.net>"), "--from"],
  [audit("--account", "work"), "--account"],
  // A flag without its value.
  [cli("draft", ...NEW, "--to"), "--to"],
  [cli("draft", "--to", ...NEW), "--to"],
  [cli("draft", "--to", "ann@example.net", ...NEW, "--reply-to", ""), "--reply-to"],
  [cli("draft", "--to", "ann@example.net", ...NEW, "--from="), "--from"],
  [cli("list", "-l", "-n", "5"), "--label"],
  [builder("--to", "ann@example.net", "--subject", "--cc", "copy@example.net"), "--subject"],
  [builder("--to", "ann@example.net", "--subject", "s", "--reply-to"), "--reply-to"],
  [builder("--to", "ann@example.net", "--subject", "s", "--reply-to", ""), "--reply-to"],
  [builder("--to", "ann@example.net", "--subject", "s", "--replace="), "--replace"],
  [builder("--reply-to", "a", "--to="), "--to"],
  // A switch with a value, and a number that is none.
  [cli("list", "--json=no"), "--json"],
  [cli("list", "-n", "ten"), "ten"],
  [cli("list", "-n", "10x"), "10x"],
  [cli("list", "-n", "0"), "0"],
  [cli("send", "x"), "send"],
];
test.each(REFUSED.map(([args, word]) => [args.map((a) => a.replace(dir, "")).join(" "), args, word] as const))("refused: %s", async (_name, args, word) => {
  g.msgs = [{ id: "a", from: "Ann <ann@example.net>", body: "An ordinary answer." }];
  const r = await run(args);
  const said = r.stderr.split("\n")[0]!;
  expect([r.code, said.includes(word), said.includes("    at ")]).toEqual([1, true, false]);
  expect([g.requests, g.drafts, existsSync(out)]).toEqual([[], [], false]);
});

test("the two reading scripts refuse an unknown word too", async () => {
  for (const [args, word] of [[["--account"], "--account"], [["--account", ""], "--account"], [["home"], "home"], [["--acount", "home"], "--acount"]] as const) {
    const r = await run(["gmail-accounts.ts", ...args]);
    expect([args, r.code, r.stderr.includes(word), r.stdout]).toEqual([args, 2, true, ""]);
  }
  for (const [args, word] of [[["--id", "a", "b"], "b"], [["--id", "a", "--acount", "home"], "--acount"], [["--id", "--account", "home"], "--id"]] as const) {
    const r = await run(["attribution-parse.ts", ...args]);
    expect([args, r.code, r.stderr.includes(word), r.stdout]).toEqual([args, 1, true, ""]);
  }
  expect(g.requests).toEqual([]);
  writeFileSync(join(dir, "msg.txt"), "Fine.\n\n> An earlier line.\n");
  const one = await run(["attribution-parse.ts", "--plain", join(dir, "msg.txt"), "--json"]);
  const two = await run(["attribution-parse.ts", `--plain=${join(dir, "msg.txt")}`, "--json"]);
  expect([one.code, one.stdout.includes("An earlier line"), two.stdout]).toEqual([0, true, one.stdout]);
});

test("exists keeps its own exit code for a wrong argument", async () => {
  for (const args of [["exists", "--message-id", "a@example.net", "b@example.net"], ["exists", "a@example.net"], ["exists", "--message-id"]]) expect([args, (await run(cli(...args))).code]).toEqual([args, 2]);
  expect(g.requests).toEqual([]);
});

describe("what stays the same, and --flag=value beside --flag value", () => {
  const answered: Msg = { id: "a", from: "Ann <ann@example.net>", body: "An ordinary answer." };
  test("the builder takes both forms, in a reply too", async () => {
    g.msgs = [answered];
    for (const args of [["--to", "desired@example.net", "--cc", "copy@example.net"], ["--to=desired@example.net", "--cc=copy@example.net"]]) {
      g.drafts = [];
      const r = await run(builder("--reply-to=a", ...args));
      expect([args, r.code]).toEqual([args, 0]);
      expect([headerOf(g.drafts[0]!.msg, "To"), headerOf(g.drafts[0]!.msg, "Cc")]).toEqual(["desired@example.net", "copy@example.net"]);
    }
  });
  test("a value that begins with a dash or holds an equals sign", async () => {
    expect((await run(cli("draft", "--to=ann@example.net", "--subject=--draft a=b", "--body", "- one\n- two"))).code).toBe(0);
    expect(headerOf(g.drafts[0]!.msg, "Subject")).toBe("--draft a=b");
    g.reset();
    expect((await run(builder("--to", "ann@example.net", "--subject", "-5 % off"))).code).toBe(0);
    expect(headerOf(g.drafts[0]!.msg, "Subject")).toBe("-5 % off");
  });
  test("a search in several words without quotes is one search, and -n5, -l twice and --json work as before", async () => {
    g.msgs = [answered];
    const asked = async (...args: string[]) => {
      g.requests.length = 0;
      expect([args, (await run(cli(...args))).code]).toEqual([args, 0]);
      const listed = JSON.stringify(g.requests);
      return listed;
    };
    expect(await asked("search", "from:ann@example.net", "ordinary", "-n", "5", "answer")).toBe(await asked("search", "from:ann@example.net ordinary answer", "-n5"));
    await asked("search", "--", "-label:x", "ordinary");
    await asked("list", "-l", "INBOX", "--label=UNREAD", "--json");
    await asked("export", "-q", "-in:spam x", "-o", out, "--json");
    expect((await run(cli("--help"))).stdout).toContain("USAGE");
    expect((await run(cli("draft", "--help"))).stdout).toContain("USAGE");
  });
});

test("the reader itself", () => {
  const FLAGS = { to: { value: "an address", many: true }, number: { value: "a number", short: "n" }, json: {}, help: { short: "h" } };
  const a = readArguments(["x", "--to=a=b", "-n7", "--to", "c", "-h", "--", "--json"], FLAGS);
  expect([a.words, a.all("to"), a.one("number"), a.has("help"), a.has("json"), a.given]).toEqual([["x", "--json"], ["a=b", "c"], "7", true, false, ["to", "number", "help"]]);
  for (const bad of [["--toString"], ["--constructor", "x"], ["-hn"], ["-n"], ["-", "--to"]]) expect(() => readArguments(bad, FLAGS)).toThrow(ArgumentError);
});
