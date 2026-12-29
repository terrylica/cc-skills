// The real programs, started as a person starts them, against a fake Gmail: taking the private-address
// check out of any one of them fails a test here. Made-up mail and a made-up sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/private-entry-points.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const BOSS = "boss@example.com";
const SECRET = "Quiet matter";
const AT = Date.parse("2026-12-20T00:00:00Z");
const g = startFakeGmail({ subject: SECRET, date: AT });
const dir = mkdtempSync(join(tmpdir(), "gmail-programs-"));
writeFileSync(join(dir, "list.txt"), `${BOSS}\n`);
writeFileSync(join(dir, "body.md"), "Hello there.\n");
const exported = join(dir, "out.json");

beforeEach(() => g.reset());
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const run = async (args: string[]) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "made-up", GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "list.txt") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};

const NEW = ["--from", "Me <me@example.net>", "--to", "Ann <ann@example.net>"];
const DIRECT: Record<string, string[]> = {
  "gmail read": ["gmail-cli/cli.ts", "read", "a"],
  "gmail read --save-attachments": ["gmail-cli/cli.ts", "read", "a", "--save-attachments", "--attachment-dir", dir],
  "gmail draft --reply-to": ["gmail-cli/cli.ts", "draft", ...NEW, "--subject", "s", "--body", "b", "--reply-to", "a"],
  "gmail draft-update --reply-to": ["gmail-cli/cli.ts", "draft-update", "r1", ...NEW, "--subject", "s", "--body", "b", "--reply-to", "a"],
  "gmail-draft.ts --reply-to": ["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), ...NEW, "--reply-to", "a"],
  "attribution-parse.ts --id": ["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"],
};
const LISTS: Record<string, string[]> = {
  "gmail list": ["gmail-cli/cli.ts", "list"],
  "gmail search": ["gmail-cli/cli.ts", "search", "x"],
  "gmail export": ["gmail-cli/cli.ts", "export", "-q", "x", "-o", exported],
  "gmail drafts": ["gmail-cli/cli.ts", "drafts"],
};
const writes = () => g.requests.filter((r) => /^(POST|DELETE)/.test(r));

/** Start every program at once on the same mail. */
const every = async (programs: Record<string, string[]>) =>
  Object.fromEntries(await Promise.all(Object.entries(programs).map(async ([name, args]) => [name, await run(args)] as const)));
const codes = (r: Record<string, { code: number }>) => Object.fromEntries(Object.entries(r).map(([n, x]) => [n, x.code]));
const all = (programs: Record<string, string[]>, code: number) => Object.fromEntries(Object.keys(programs).map((n) => [n, code]));

const a: Msg = { id: "a", body: "An ordinary answer." };
const mention: Msg = { id: "p", html: `<p>${SECRET}</p><p>ask ${BOSS}</p>` };

describe("every program", () => {
  test("refuses or leaves out a conversation that is private by a mention in the text, and writes nothing", async () => {
    g.msgs = [a, mention];
    g.drafts = [{ id: "r1", msg: a }];
    const direct = await every(DIRECT);
    expect(codes(direct)).toEqual(all(DIRECT, 5));
    const lists = await every(LISTS);
    expect(codes(lists)).toEqual(all(LISTS, 0));
    for (const r of Object.values(lists)) expect(r.stderr).toContain("in a conversation that involves a private address");
    for (const r of [...Object.values(direct), ...Object.values(lists)]) for (const s of [SECRET, BOSS, "ann@example.net", "ordinary answer"]) expect(r.stdout + r.stderr).not.toContain(s);
    expect(readFileSync(exported, "utf-8")).toBe("[]");
    expect(writes()).toEqual([]);
  });

  test("says that a conversation could not be checked, without a word of Gmail's own answer", async () => {
    g.msgs = [{ ...a, refs: "<old@mail.example.net>" }];
    g.drafts = [{ id: "r1", msg: g.msgs[0]! }];
    g.failing = { on: "links", status: 403 };
    const direct = await every(DIRECT);
    expect(codes(direct)).toEqual(all(DIRECT, 7));
    const lists = await every(LISTS);
    expect(codes(lists)).toEqual(all(LISTS, 8));
    for (const r of Object.values(lists)) expect(r.stderr).toContain("could not be checked");
    for (const r of [...Object.values(direct), ...Object.values(lists)]) for (const s of [SECRET, "mail.example.net", "rfc822msgid", "ordinary answer"]) expect(r.stdout + r.stderr).not.toContain(s);
    expect(writes()).toEqual([]);
  });

  test("a refusal of the very first request ends the same way: exit 7, status and fixed words only", async () => {
    g.msgs = [a];
    g.failing = { on: "message", status: 403 };
    const direct = await every(DIRECT);
    expect(codes(direct)).toEqual(all(DIRECT, 7));
    for (const r of Object.values(direct)) {
      expect(r.stderr).toContain("HTTP 403");
      for (const s of [SECRET, "gmail/v1", "no: "]) expect(r.stdout + r.stderr).not.toContain(s);
    }
  });

  test("a failure outside the check does not repeat the request or Gmail's answer either", async () => {
    g.msgs = [a];
    g.change = (what) => (what === "messages" ? `not json ${SECRET}` : undefined);
    const garbled = await run(LISTS["gmail search"]!);
    g.reset();
    const missing = await run(["gmail-cli/cli.ts", "read", "gone"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("HTTP 404 GET: not found");
    for (const r of [garbled, missing]) for (const s of [SECRET, "gmail/v1", "Not Found"]) expect(r.stdout + r.stderr).not.toContain(s);
  });

  test("shows an ordinary conversation and goes on to make the reply", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", subject: "Mine" } }];
    const { "gmail draft-update --reply-to": _update, "gmail-draft.ts --reply-to": _draft, "gmail draft --reply-to": reply, ...calm } = DIRECT;
    expect(codes(await every(calm))).toEqual(all(calm, 0));
    // Alone: its draft joins this conversation, and one that changes during another program's check is rightly exit 7.
    expect((await run(reply!)).code).toBe(0);
    const read = await run(DIRECT["gmail read"]!);
    expect(read.stdout).toContain("ordinary answer");
    const lists = await every(LISTS);
    for (const n of ["gmail list", "gmail search"]) expect(lists[n]!.stdout).toContain(SECRET);
    expect(lists["gmail drafts"]!.stdout).toContain("Mine");
    expect(existsSync(exported) && readFileSync(exported, "utf-8")).toContain("ordinary answer");
  });
});

/** A draft of mine to Ann. */
const draft = (id: string, thread: string, over: Partial<Msg> = {}) => ({ id, msg: { id: `m-${id}`, thread, from: "Me <me@example.net>", to: "Ann <ann@example.net>", body: "Hello there.", ...over } });

describe("the programs that compare and delete drafts", () => {
  const secretThread = { id: "p", thread: "secret", html: `ask ${BOSS}` };

  test("gmail-draft.ts makes the draft, prunes an earlier version, and leaves one in a private conversation alone", async () => {
    g.msgs = [secretThread];
    g.drafts = [draft("r1", "open", { subject: "The plan" }), draft("r2", "secret", { subject: "The plan" })];
    const r = await run(["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), ...NEW, "--subject", "The plan", "--prune-superseded"]);
    expect(r.stderr).toContain("1 draft left out");
    expect(r.code).toBe(0);
    expect(writes()).toEqual(["POST drafts", "DELETE drafts/r1"]);
    expect(r.stdout + r.stderr).not.toContain("r2");
  });

  test("gmail-draft.ts --replace keeps the old draft when Gmail does not name a new one", async () => {
    const make = ["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), ...NEW, "--subject", "The plan"];
    expect((await run(make)).code).toBe(0);
    const old = g.drafts[0]!.id;
    g.change = (what, answer) => (what === "POST" ? { ...answer, id: old } : answer);
    expect((await run([...make, "--replace", old])).code).toBe(1);
    expect(writes()).toEqual(["POST drafts", "POST drafts"]);
  });

  test("gmail-drafts-audit.ts: a kept draft that is private by its text leads to no other draft", async () => {
    g.msgs = [secretThread];
    g.drafts = [draft("r1", "secret"), draft("r2", "open", { subject: "Another matter" })];
    const r = await run(["gmail-drafts-audit.ts", "--account", "made-up", "--keep", "r1", "--prune"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ outOfPlay: [], superseded: [], missingKept: [], pruned: [], withheld: 1 });
    expect(r.code).toBe(0);
    expect(writes()).toEqual([]);
    // The same folder without the mention: the audit does flag and prune.
    g.msgs = [];
    const open = await run(["gmail-drafts-audit.ts", "--account", "made-up", "--keep", "r1", "--prune"]);
    expect(JSON.parse(open.stdout).pruned).toEqual(["r2"]);
  });

  test("both stop when a draft's conversation cannot be checked", async () => {
    g.drafts = [draft("r1", "one", { subject: "The plan" }), draft("r2", "two", { subject: "The plan", date: AT + 9 })];
    g.failing = { on: "full", status: 403 };
    const audit = await run(["gmail-drafts-audit.ts", "--account", "made-up", "--prune"]);
    expect(audit.code).toBe(2);
    expect(writes()).toEqual([]);
    const made = await run(["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), ...NEW, "--subject", "The plan", "--prune-superseded"]);
    expect(made.code).toBe(4);
    expect(writes()).toEqual(["POST drafts"]);
  });
});
