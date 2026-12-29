// Drop rules: single messages from or to a named address are left out, the rest of their conversation is shown, and the
// output says how many. The real programs on both routes against fake servers, with made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/drop-rules.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DropRules } from "./gmail-cli/lib/drop-rules.ts";
import { fetchRecentEmails, listDrafts, searchEmails } from "./lib/gmail-client.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts many programs, and this computer can be busy

const NEWS = "news@example.com";
const TEAM = "team@example.org";
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "drop-rules-"));
const tools = join(dir, ".claude", "tools");
const out = join(dir, "out.json");
mkdirSync(tools, { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
beforeEach(() => {
  g.reset();
  rmSync(join(tools, "gmail-mcp-verdicts"), { recursive: true, force: true });
  rmSync(join(tools, "gmail-private-addresses.txt"), { force: true });
  rmSync(join(dir, "other.json"), { force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ROUTES = ["direct", "google-mcp"] as const;
type Route = (typeof ROUTES)[number];
const setting = (o: unknown) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify({ home: o }));
const DROP = { from: [NEWS], to: [TEAM] };
const account = (route: Route, drop: unknown = DROP) => setting({ route, drop, ...(route === "google-mcp" ? { mailbox: "personal" } : {}) });
const run = async (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};
const CLI = "gmail-cli/cli.ts";
const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };
/** One conversation: an ordinary mail, one from the named sender, and one to the named recipient. */
const talk = (): Msg[] => [a, { ...a, id: "n", from: `News <${NEWS}>`, body: "Bargains." }, { ...a, id: "t", to: `x@example.net, "Team" <${TEAM}>`, body: "Minutes." }];
const ids = (json: string) => ((v) => (Array.isArray(v) ? v : v.results))(JSON.parse(json)).map((m: Msg) => m.id);

describe.each(ROUTES)("on the route %s", (route) => {
  test("a list leaves out the messages, not the conversation, and says how many in every form", async () => {
    account(route);
    g.msgs = talk();
    for (const args of [[CLI, "list"], [CLI, "search", "x"]]) {
      const plain = await run(args);
      expect([plain.code, plain.stdout.includes("ordinary answer"), /Bargains|Minutes|news@|team@/.test(plain.all), plain.stdout.includes("2 messages left out")]).toEqual([0, true, false, true]);
      const json = await run([...args, "--json"]);
      expect([json.code, ids(json.stdout), JSON.parse(json.stdout).left_out.dropped]).toEqual([0, ["a"], 2]);
      expect(json.stderr).toContain("2 messages left out");
    }
    const file = await run([CLI, "export", "-q", "x", "-o", out]);
    expect([file.code, ids(readFileSync(out, "utf-8")), file.all.includes("2 messages left out")]).toEqual([0, ["a"], true]);
  });
  test("a list from which everything was left out never looks like an empty mailbox", async () => {
    account(route);
    g.msgs = [talk()[1]!];
    const plain = await run([CLI, "list"]);
    expect([plain.code, plain.stdout.includes("1 message left out")]).toEqual([0, true]);
    const json = await run([CLI, "list", "--json"]);
    expect([JSON.parse(json.stdout).results, JSON.parse(json.stdout).left_out.dropped]).toEqual([[], 1]);
    // And with nothing left out the output has the form it always had.
    g.msgs = [];
    expect((await run([CLI, "list", "--json"])).stdout.trim()).toBe("[]");
  });
  test("a direct read of such a message and a reply to it are refused; its neighbours are read", async () => {
    account(route);
    g.msgs = talk();
    const TO = ["--to", "Ann <ann@example.net>", "--subject", "s", "--from", "Me <me@example.net>"];
    const ways = (id: string) => [
      [CLI, "read", id],
      [CLI, "read", id, "--json"],
      [CLI, "draft", ...TO, "--body", "b", "--reply-to", id],
      ["attribution-parse.ts", "--id", id, "--account", "home"],
      ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--reply-to", id],
    ];
    for (const id of ["n", "t"]) {
      for (const args of ways(id)) {
        const r = await run(args);
        expect([id, args[0], args[1], r.code, r.stdout, /Bargains|Minutes|news@|team@/.test(r.all)]).toEqual([id, args[0], args[1], 5, "", false]);
      }
    }
    expect(g.drafts).toEqual([]);
    expect((await run([CLI, "read", "a"])).code).toBe(0);
  });
  test("drafts to such an address are left out of the list and of the draft checks, and counted", async () => {
    account(route);
    const draft = (id: string, to: string) => ({ id, msg: { id: `m${id}`, thread: `T${id}`, from: "me@example.net", to, subject: "The plan", labels: [] } });
    g.drafts = [draft("r1000000000001", "ann@example.net"), draft("r1000000000002", TEAM), draft("r1000000000003", TEAM)];
    const list = await run([CLI, "drafts", "--json"]);
    const said = JSON.parse(list.stdout);
    expect([list.code, said.results.map((d: { draftId: string }) => d.draftId), said.left_out.dropped]).toEqual([0, ["r1000000000001"], 2]);
    const audit = await run(["gmail-drafts-audit.ts", "--account", "home"]);
    expect([audit.code, JSON.parse(audit.stdout).superseded, JSON.parse(audit.stdout).withheld, JSON.parse(audit.stdout).dropped, audit.stderr.includes("2 drafts left out"), audit.all.includes(TEAM)]).toEqual([0, [], 0, 2, true, false]);
  });
  test("a mail with a file is judged too, by the headers that both routes show", async () => {
    account(route);
    const files = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
    g.msgs = [{ ...a, files }, { ...a, id: "c", thread: "C", files, cc: TEAM }, { ...a, id: "n", thread: "N", files, from: NEWS }];
    const r = await run([CLI, "list", "--json"]);
    expect([ids(r.stdout), JSON.parse(r.stdout).left_out.dropped]).toEqual([["a"], 2]);
  });
  test("it stands beside the private list, and a stored verdict changes nothing", async () => {
    account(route);
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "boss@example.com\n");
    g.msgs = [...talk(), { ...a, id: "p", thread: "P", from: "boss@example.com" }];
    for (let i = 0; i < 2; i++) {
      const r = await run([CLI, "list", "--json"]);
      expect([ids(r.stdout), JSON.parse(r.stdout).left_out.dropped, r.all.includes("boss@")]).toEqual([["a"], 2, false]);
      expect((await run([CLI, "read", "p"])).code).toBe(5);
    }
  });
  test("an account without the setting asks and prints what it did before", async () => {
    setting(route === "direct" ? "direct" : { route, mailbox: "personal" });
    g.msgs = talk();
    const r = await run([CLI, "list", "--json"]);
    expect([r.code, Array.isArray(JSON.parse(r.stdout)), ids(r.stdout).length]).toEqual([0, true, 3]);
  });
  test("a second routes file adds rules and takes none away", async () => {
    account(route, { from: [NEWS] });
    writeFileSync(join(dir, "other.json"), JSON.stringify({ home: { route, drop: { to: [TEAM] }, ...(route === "google-mcp" ? { mailbox: "personal" } : {}) } }));
    g.msgs = talk();
    const list = async () => ids((await run([CLI, "list", "--json"], { GMAIL_ROUTES_FILE: join(dir, "other.json") })).stdout).sort();
    expect(await list()).toEqual(["a"]);
    // One that names the account without any rules, or does not name it, leaves those of the standard file in force.
    for (const o of [{ home: route }, {}]) {
      writeFileSync(join(dir, "other.json"), JSON.stringify(o));
      expect(await list()).toEqual(["a", "t"]);
    }
  });
});

test("a draft from or to such an address is not deleted or replaced by its id, as it is not read", async () => {
  account("direct");
  const draft = (id: string, to: string) => ({ id, msg: { id: `m${id}`, thread: `T${id}`, from: "me@example.net", to, subject: "The plan" } });
  g.drafts = [draft("r1000000000001", "ann@example.net"), draft("r1000000000002", TEAM)];
  const ways = (id: string) => [
    [CLI, "draft-delete", id],
    [CLI, "draft-update", id, "--to", "ann@example.net", "--from", "me@example.net", "--subject", "s", "--body", "b"],
    ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--to", "ann@example.net", "--subject", "s", "--replace", id],
  ];
  for (const args of ways("r1000000000002")) {
    const r = await run(args);
    expect([args[1], r.code, r.stderr.includes("drop list"), r.stdout, g.drafts.length]).toEqual([args[1], 5, true, "", 2]);
  }
  expect(g.requests.filter((r) => /^(?:POST|DELETE)/.test(r))).toEqual([]);
  expect((await run([CLI, "draft-delete", "r1000000000001"])).code).toBe(0);
  expect(g.drafts.map((d) => d.id)).toEqual(["r1000000000002"]);
});
test("a message whose headers Gmail left out could not be checked: counted by itself, and a read says so", async () => {
  account("direct");
  g.msgs = [a, { ...a, id: "b" }];
  g.change = (what, answer) => (what === "message" && answer.id === "b" ? { ...answer, payload: { mimeType: "text/plain", body: { size: 0 } } } : answer);
  const json = await run([CLI, "list", "--json"]);
  expect([json.code, JSON.parse(json.stdout).complete, ids(json.stdout), JSON.parse(json.stdout).left_out]).toMatchObject([8, false, ["a"], { dropped: 0, unchecked: 1 }]);
  expect(json.stderr).toContain("could not be checked");
  expect((await run([CLI, "read", "b"])).code).toBe(7);
});

test("what counts as the address", () => {
  const verdict = (headers: Record<string, string>, rules = DROP) => new DropRules(rules).judge({ payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) } });
  const cases: Array<[Record<string, string>, ReturnType<DropRules["judge"]>]> = [
    [{ From: NEWS }, "dropped"],
    [{ from: "News <NEWS+x@Example.com>" }, "dropped"],
    [{ From: "=?UTF-8?Q?N=C3=A9ws?= <news@example.com>" }, "dropped"],
    [{ From: "me@example.net", To: `a@example.net,\r\n <${TEAM}>` }, "dropped"],
    [{ From: "me@example.net", Bcc: TEAM }, "dropped"],
    // Another role, another address, or only a name that mentions it.
    [{ From: TEAM, To: NEWS }, "shown"],
    [{ From: "xnews@example.com" }, "shown"],
    [{ From: "news@example.com.example.net" }, "shown"],
    [{ From: `"${NEWS} via List" <list@example.net>` }, "shown"],
    [{ From: "me@example.net", Subject: TEAM }, "shown"],
    // Marks around an address are none of it.
    [{ From: "'news@example.com' <news@example.com>" }, "dropped"],
    // In angle brackets an address is taken as it stands, and this is none.
    [{ From: "'news@example.com' <'news@example.com'>" }, "unchecked"],
    [{ From: "'news@example.com'" }, "dropped"],
    [{}, "unchecked"],
    // Named limit: an address that stands only in a delivery header.
    [{ From: "me@example.net", "Delivered-To": TEAM }, "shown"],
  ];
  for (const [h, said] of cases) expect([h, verdict(h)]).toEqual([h, said]);
});

test("an address with an apostrophe, or one that begins with #, is an address like any other", () => {
  const judge = (rule: string, From: string) => new DropRules({ from: [rule], to: [] }).judge({ payload: { headers: [{ name: "From", value: From }] } });
  for (const from of ["o'neil@example.com", "O'Neil <o'neil@example.com>", `"O'Neil, Ann" <O'NEIL@example.com>`, "'o'neil@example.com'"]) expect([from, judge("o'neil@example.com", from), judge("neil@example.com", from)]).toEqual([from, "dropped", "shown"]);
  expect([judge("#news@example.com", "<#news@example.com>"), judge("#news@example.com", NEWS)]).toEqual(["dropped", "shown"]);
});

test("on Google's route a draft goes to the whole address, apostrophe included", async () => {
  account("google-mcp");
  const r = await run([CLI, "draft", "--to", "Ann O'Neil <o'neil@example.net>", "--subject", "s", "--body", "b"]);
  expect([r.code, r.stdout.includes("recipients, the subject and the text as asked"), JSON.stringify(g.drafts[0]!.msg.payload)]).toEqual([0, true, expect.stringContaining(`"o'neil@example.net"`)]);
});

test("a draft that Google shows without sender, recipients, date and subject could not be checked: exit 8 on its route too", async () => {
  account("google-mcp");
  g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D", files: [{ filename: "a.pdf", type: "application/pdf", content: "%PDF" }] } }];
  g.mcp.change = (tool, args, r) => {
    if (tool !== "get_draft" || args.messageFormat !== "FULL_CONTENT") return r;
    const { sender: _s, toRecipients: _t, date: _d, subject: _j, ...rest } = r;
    return rest;
  };
  const r = await run([CLI, "drafts", "--json"]);
  expect([r.code, JSON.parse(r.stdout)]).toMatchObject([8, { complete: false, left_out: { dropped: 0, unchecked: 1 }, results: [] }]);
  // The draft checks stop, as they do for any draft that they cannot check.
  const audit = await run(["gmail-drafts-audit.ts", "--account", "home"]);
  expect([audit.code, audit.stdout, audit.stderr.includes("could not be checked for this account's drop list")]).toEqual([2, "", true]);
});

test("the headers that a request names: more only for an account with drop rules, else exactly as in 36.8.0", async () => {
  const TO = ["--to", "Ann <ann@example.net>", "--subject", "s", "--from", "Me <me@example.net>"];
  const ways = [[CLI, "list"], [CLI, "draft", ...TO, "--body", "b", "--reply-to", "a"], ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--reply-to", "a"]];
  const named = async () => {
    const out: string[] = [];
    for (const args of ways) {
      g.msgs = [a];
      g.drafts = [];
      let first = "";
      g.change = (what, answer, url) => {
        if (what === "message") first ||= url.searchParams.getAll("metadataHeaders").join(" ");
        return answer;
      };
      await run(args);
      out.push(first);
    }
    return out;
  };
  setting("direct");
  expect(await named()).toEqual(["From To Cc Subject Date", "Message-ID References To Cc Delivered-To", "Message-ID References Subject From Reply-To"]);
  account("direct");
  for (const headers of await named()) for (const h of ["From", "To", "Cc", "Bcc"]) expect(headers.split(" ")).toContain(h);
});

test("the setting is a list of bare addresses for from, to or both", async () => {
  for (const bad of [{}, { from: [] }, { from: NEWS }, { from: ["News <news@example.com>"] }, { from: ["example.com"] }, { from: ["news@example.com before 2026-12-28T00:00:00Z"] }, { from: ["visible-address news@example.com"] }, { from: ["# x"] }, { from: [1] }, { cc: [TEAM] }, [NEWS], null]) {
    account("direct", bad);
    expect([bad, (await run([CLI, "list"])).code]).toEqual([bad, 1]);
  }
  expect(g.requests).toEqual([]);
});

describe("the bot's calls", () => {
  const cli = join(dir, "gmail");
  const saved = { bin: process.env.GMAIL_CLI_BIN, id: Bun.env.GMAIL_OP_UUID };
  const says = (o: unknown) => {
    writeFileSync(cli, `#!/bin/sh\ncat <<'E'\n${JSON.stringify(o)}\nE\n`);
    chmodSync(cli, 0o755);
    process.env.GMAIL_CLI_BIN = cli;
    process.env.GMAIL_OP_UUID = "home";
  };
  afterAll(() => {
    saved.bin === undefined ? delete process.env.GMAIL_CLI_BIN : (process.env.GMAIL_CLI_BIN = saved.bin);
    saved.id === undefined ? delete process.env.GMAIL_OP_UUID : (process.env.GMAIL_OP_UUID = saved.id);
  });
  test("read the results, and never report nothing when something was left out", async () => {
    says({ left_out: { dropped: 1, unchecked: 0, why: "1 message left out" }, results: [{ id: "a" }] });
    expect([(await searchEmails("x")).length, (await fetchRecentEmails(6)).length, (await listDrafts()).length]).toEqual([1, 1, 1]);
    says({ left_out: { dropped: 1, unchecked: 0, why: "1 message left out" }, results: [] });
    for (const call of [() => searchEmails("x"), () => fetchRecentEmails(6), () => listDrafts()]) await expect(call()).rejects.toThrow("1 message left out");
    says([]);
    expect(await searchEmails("x")).toEqual([]);
  });
});
