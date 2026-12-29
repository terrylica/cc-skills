// An address is taken exactly as it stands, whatever signs it holds: for the recipients of a draft, for drop rules and
// for the private-address check, on both routes. What cannot be read with certainty is refused before a draft is made.
// Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/addresses.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mailboxes, standsIn } from "./gmail-cli/lib/addresses.ts";
import { DropRules } from "./gmail-cli/lib/drop-rules.ts";
import { headersArePrivate, listOf, textIsPrivate } from "./gmail-cli/lib/private-addresses.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(30_000);
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "gmail-addresses-"));
const tools = join(dir, ".claude", "tools");
const listFile = join(tools, "gmail-private-addresses.txt");
mkdirSync(tools, { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
beforeEach(() => {
  g.reset();
  rmSync(listFile, { force: true });
  rmSync(join(tools, "gmail-mcp-verdicts"), { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ROUTES = ["direct", "google-mcp"] as const;
type Route = (typeof ROUTES)[number];
const CLI = "gmail-cli/cli.ts";
const account = (route: Route, more: object = {}) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify({ home: { route, ...(route === "google-mcp" ? { mailbox: "personal" } : { closed_labels: ["Board Prep"] }), ...more } }));
const run = async (args: string[]) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};

/** Every sign that RFC 5322 (section 3.2.3) allows in an atom beside letters and digits, in every place. */
const SIGNS = [..."!#$%&'*+-/=?^_`{|}~"];
const ATEXT = SIGNS.flatMap((c) => [`${c}ab@example.net`, `a${c}b@example.net`, `ab${c}@example.net`]);
const QUOTED = ['"a b"@example.net', '"a,b"@example.net', '"a\\"b"@example.net', '"x@y"@example.net', '"a<b>c"@example.net'];
const FORMS: Array<[string, (a: string) => string]> = [
  ["bare", (a) => a],
  ["in angle brackets", (a) => `<${a}>`],
  ["with a name", (a) => `Test <${a}>`],
  ["with a quoted name that mentions another", (a) => `"O'Neil, x@example.org" <${a}>`],
];

const MAKERS: Record<string, (to: string, cc: string) => string[]> = {
  "gmail draft": (to) => [CLI, "draft", "--to", to, "--from", "Me <me@example.net>", "--subject", "s", "--body", "b"],
  "the draft builder": (to, cc) => ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--subject", "s", "--to", to, "--cc", cc],
};
const headerOf = (m: Msg, name: string): string => (m.payload!.headers as Array<{ name: string; value: string }>).find((h) => h.name === name)?.value ?? "";
const AS_ASKED = "The stored draft has the recipients, the subject and the text as asked.";

describe.each(ROUTES)("a draft on the route %s", (route) => {
  describe.each(Object.entries(MAKERS))("%s", (_maker, args) => {
    test.each(FORMS)("goes to exactly the addresses asked for, every sign in every place, %s", async (_form, write) => {
      account(route);
      const asked = [...ATEXT, ...QUOTED];
      const r = await run(args(asked.map(write).join(", "), "'t.hooft@example.net"));
      expect([r.code, r.stderr.includes("REFUSED")]).toEqual([0, false]);
      expect(g.drafts).toHaveLength(1);
      const stored = headerOf(g.drafts[0]!.msg, "To");
      // Read here by nothing of ours: each stands in the stored header as asked, and there is not one more.
      let rest = stored.replaceAll(`"O'Neil, x@example.org"`, "");
      for (const a of asked.toSorted((x, y) => y.length - x.length)) {
        expect(rest).toContain(a);
        rest = rest.replace(a, "");
      }
      expect(rest).not.toContain("@");
      if (args("", "").includes("--cc")) expect(headerOf(g.drafts[0]!.msg, "Cc")).toBe("'t.hooft@example.net");
      if (route === "google-mcp") expect(r.all).toContain(AS_ASKED);
    });

    test("quotes are taken off only as a pair around a whole bare address", async () => {
      account(route);
      expect((await run(args("'ann@example.net', \"bob@example.net\", 'cat@example.net", "dan@example.net"))).code).toBe(0);
      const stored = headerOf(g.drafts[0]!.msg, "To");
      expect(mailboxes(stored)).toEqual({ addresses: ["ann@example.net", "bob@example.net", "'cat@example.net"], unread: [], certain: true });
    });

    test("an address that cannot be read with certainty is refused before anything is asked or made", async () => {
      account(route);
      const bad = [
        "Ann",
        "Ann <ann@example.net",
        "Ann <>",
        "<'ann@example.net'>",
        "<ann @example.net>",
        "ann b@example.net",
        "ann@example.net bob@example.net",
        "<ann@example.net> bob@example.net",
        "<ann@example.net> <bob@example.net>",
        "ann@example.net; bob@example.net",
        "mailto:ann@example.net",
        "ann@bob@example.net",
        "ann@example..net",
        "@example.net",
        '"Ann <ann@example.net>',
        "ann(at)example.net",
        "ann@example.net (Ann",
        "ann@example.net\r\nBcc: bob@example.net",
      ];
      // All at once in one run each would take long; the good ones around them must not help.
      const results = await Promise.all(bad.map(async (to) => [to, await run(args(`eve@example.net, ${to}`, "dan@example.net"))] as const));
      for (const [to, r] of results) expect([to, r.code, r.stderr.includes("cannot be read with certainty"), r.stdout]).toEqual([to, 1, true, ""]);
      expect([g.requests, g.drafts]).toEqual([[], []]);
    });
  });

  test("a reply goes to the sender's address exactly as it stands, and is refused when that cannot be read", async () => {
    account(route);
    const reply = ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--reply-to", "a"];
    g.msgs = [{ id: "a", thread: "A", from: "Test <'t.hooft@example.net>", body: "An ordinary answer." }];
    expect((await run(reply)).code).toBe(0);
    expect(headerOf(g.drafts[0]!.msg, "To")).toMatch(/(?:^|<)'t\.hooft@example\.net(?:>|$)/);
    if (route === "google-mcp") return; // Google names the sender's address itself there
    g.reset();
    g.msgs = [{ id: "a", thread: "A", from: "Test <'t.hooft@example.net'>", body: "An ordinary answer." }];
    const r = await run(reply);
    expect([r.code, r.stderr.includes("cannot be read with certainty"), g.drafts]).toEqual([1, true, []]);
  });

  test("drop rules leave out each of them, and the private-address list hides each of them", async () => {
    const mail = ATEXT.map((a, i): Msg => ({ id: `m${i}`, thread: `T${i}`, from: `Test <${a}>`, body: "An ordinary answer." }));
    const plain: Msg = { id: "plain", thread: "P", from: "Ann <hooft@example.net>", body: "An ordinary answer." };
    account(route, { drop: { from: ATEXT } });
    g.msgs = [...mail, plain];
    const dropped = JSON.parse((await run([CLI, "list", "-n", "90", "--json"])).stdout);
    expect([dropped.results.map((m: Msg) => m.id), dropped.left_out.dropped]).toEqual([["plain"], ATEXT.length]);
    // In the text file a line that begins with # is a comment, so that one cannot stand there.
    account(route);
    writeFileSync(listFile, `${ATEXT.filter((a) => !a.startsWith("#")).join("\n")}\n`);
    const shown = JSON.parse((await run([CLI, "list", "-n", "90", "--json"])).stdout);
    expect(shown.map((m: Msg) => m.id).toSorted()).toEqual([`m${ATEXT.findIndex((a) => a.startsWith("#"))}`, "plain"].toSorted());
  });
});

const from = (value: string) => [{ name: "From", value }, { name: "To", value: "me@example.org" }];
describe("one address at a time", () => {
  const judge = (rule: string, value: string) => new DropRules({ from: [rule], to: [] }).judge({ payload: { headers: from(value) } });
  test("a rule for it finds it in every form, and no other address", () => {
    for (const a of ATEXT) {
      for (const [form, write] of FORMS) expect([a, form, judge(a, write(a)), headersArePrivate(from(write(a)), listOf([a]))]).toEqual([a, form, "dropped", true]);
      for (const text of [`Write to ${a}.`, `(${a})`, `"${a}"`, `<a href="mailto:${a}">x</a>`, `>${a}<`]) expect([a, text, textIsPrivate(text, listOf([a]))]).toEqual([a, text, true]);
      expect([a, judge("other@example.net", a), headersArePrivate(from(a), listOf(["other@example.net"]))]).toEqual([a, "shown", false]);
      // Without its sign it is somebody else. A plus sign makes a form of the same address, as documented.
      const bare = "ab@example.net";
      if (!a.includes("+")) expect([a, judge(bare, a), judge(a, bare)]).toEqual([a, "shown", "shown"]);
    }
  });
  test("a quoted local part that needs no quotes is the same address", () => {
    expect([judge("boss@example.com", '"boss"@example.com'), judge("boss@example.com", 'Boss <"boss"@example.com>'), judge("boss@example.com", '"b\\oss"@example.com')]).toEqual(["dropped", "dropped", "dropped"]);
    for (const text of ['"boss"@example.com', 'Boss <"boss"@example.com>', '"b\\oss"@example.com', "&quot;boss&quot;@example.com"]) expect([text, textIsPrivate(text, listOf(["boss@example.com"]))]).toEqual([text, true]);
    expect(judge("boss@example.com", '"the boss"@example.com')).toBe("shown");
  });
  test("a listed address inside something that cannot be read makes the message unchecked, not shown", () => {
    for (const v of ["<'boss@example.com'>", "Boss <boss@example.com", "boss@example.com x@example.net"]) expect([v, judge("boss@example.com", v)]).toEqual([v, "unchecked"]);
    for (const v of ["Mailer", "undisclosed-recipients:;", "x y <x@example.net"]) expect([v, judge("boss@example.com", v)]).toEqual([v, "shown"]);
  });
});

test("what a header holds, by RFC 5322", () => {
  const cases: Array<[string, string[], boolean]> = [
    ["", [], true],
    ["a@example.net, , b@example.net,", ["a@example.net", "b@example.net"], true],
    ["Team: a@example.net, B <b@example.net>;, c@example.net", ["a@example.net", "b@example.net", "c@example.net"], true],
    ["undisclosed-recipients:;", [], true],
    ["a@example.net (one, two \\) three (x@example.org)), b@example.net", ["a@example.net", "b@example.net"], true],
    ["(x) Ann (y) <a@example.net> (z)", ["a@example.net"], true],
    ["x@example.org <a@example.net>", ["a@example.net"], true],
    ["Ann\r\n <a@example.net>,\r\n\tb@example.net", ["a@example.net", "b@example.net"], true],
    ["a@[192.0.2.1], <a..b.@example.net>", ["a@[192.0.2.1]", "a..b.@example.net"], true],
    ["jörg@example.net", ["jörg@example.net"], true],
    ["Team: a@example.net", ["a@example.net"], false],
  ];
  for (const [header, addresses, certain] of cases) expect([header, mailboxes(header).addresses, mailboxes(header).certain]).toEqual([header, addresses, certain]);
});

test("the second look at stored recipients goes by the letters asked for, not by how a header is read", () => {
  const asked = "Test <'t.hooft@example.net>, 'ann@example.net', bob@example.net";
  expect(["'t.hooft@example.net", "t.hooft@example.net", "ann@example.net", "'ann@example.net", "bob@example.net", "ob@example.net", "bob@example.ne"].map((a) => standsIn(a, asked))).toEqual([true, false, true, false, true, false, false]);
});

test("on Google's route a stored draft with another recipient is not called as asked", async () => {
  account("google-mcp");
  for (const [asked, stored] of [["Test <'t.hooft@example.net>", "t.hooft@example.net"], ["ann@example.net", "anne@example.net"], ["ann@example.net", ""]] as const) {
    g.reset();
    g.mcp.change = (tool, _args, r) => {
      if (tool === "create_draft") {
        const h = (g.drafts[0]!.msg.payload!.headers as Array<{ name: string; value: string }>).find((x) => x.name === "To")!;
        h.value = stored;
      }
      return r;
    };
    const r = await run(MAKERS["gmail draft"]!(asked, ""));
    expect([asked, r.all.includes(AS_ASKED), r.all.includes("The stored draft is not as asked")]).toEqual([asked, false, true]);
  }
});

test("on the direct route a list with a name in other letters keeps every recipient", async () => {
  account("direct");
  expect((await run(MAKERS["gmail draft"]!("Jörg <a@example.net>, Zoë <b@example.net>, c@example.net", ""))).code).toBe(0);
  expect(mailboxes(headerOf(g.drafts[0]!.msg, "To")).addresses).toEqual(["a@example.net", "b@example.net", "c@example.net"]);
});

test("a draft without headers stops the draft checks, also beside a private-address list", async () => {
  writeFileSync(listFile, "visible-address boss@example.com\n");
  for (const route of ROUTES) {
    g.reset();
    account(route, { drop: { from: ["news@example.com"] } });
    g.drafts = [{ id: "r1000000000001", msg: { id: "d", thread: "D", body: "x", files: [{ filename: "a.pdf", type: "application/pdf", content: "%PDF" }] } }];
    g.change = (_what, answer) => (answer.id === "r1000000000001" ? { ...answer, message: { ...answer.message, payload: {} } } : answer);
    g.mcp.change = (tool, args, r) => {
      if (tool !== "get_draft" || args.draftId !== "r1000000000001" || args.messageFormat !== "FULL_CONTENT") return r;
      const { sender: _s, toRecipients: _t, date: _d, subject: _j, ...rest } = r;
      return rest;
    };
    const audit = await run(["gmail-drafts-audit.ts", "--account", "home"]);
    expect([route, audit.code, audit.stdout]).toEqual([route, 2, ""]);
    const made = await run(MAKERS["the draft builder"]!("ann@example.net", "dan@example.net"));
    expect([route, made.code, made.stderr.includes("could not be checked for this account's drop list")]).toEqual([route, 4, true]);
  }
});
