// An address is taken exactly as it stands, whatever signs it holds: for the recipients of a draft, for drop rules and
// for the private-address check, on both routes. What cannot be read with certainty is refused before a draft is made.
// Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/addresses.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildMime, formatAddressHeader } from "./gmail-draft.ts";
import { addressesAsked, mailboxes, standsIn } from "./gmail-cli/lib/addresses.ts";
import { DropRules } from "./gmail-cli/lib/drop-rules.ts";
import { createDraft } from "./gmail-cli/lib/gmail-drafts.ts";
import type { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { headersArePrivate, listOf, textIsPrivate } from "./gmail-cli/lib/private-addresses.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();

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
        "ann@bob@example.net",
        "ann@example..net",
        "@example.net",
        '"Ann <ann@example.net>',
        "ann(at)example.net",
        "ann@example.net (Ann",
        // A forgotten comma: only one of the two would get the draft.
        "ann@example.net Bob <bob@example.net>",
        "Ann ann@example.net Bob <bob@example.net>",
        "'ann@example.net' <bob@example.net>",
        "ann\uff20example.net Bob <bob@example.net>",
        "Bob <bob@example.net> Ann <ann@example.net>",
        "<bob@example.net> Office",
        '<bob@example.net> "Office"',
        "Bob <bob@example.net> (Office) ann@example.net",
        "=?UTF-8?Q?Doe,_Ann?= <ann@example.net>",
        // An empty place in a list: somebody can be missing there.
        "ann@example.net,",
        "ann@example.net, ",
        "Ann <ann@example.net>, (Bob)",
        ", ann@example.net",
        "ann@example.net,, bob@example.net",
      ];
      // All at once in one run each would take long; the good ones around them must not help.
      const results = await Promise.all(bad.map(async (to) => [to, await run(args(`eve@example.net, ${to}`, "dan@example.net"))] as const));
      for (const [to, r] of results) expect([to, r.code, r.stderr.includes("cannot be read with certainty"), r.stdout]).toEqual([to, 1, true, ""]);
      expect([g.requests, g.drafts]).toEqual([[], []]);
    });
  });

  describe.each(Object.entries(MAKERS))("%s, names and lists", (_maker, args) => {
    test("an at sign in quotes, in a comment or in an encoded name is none of a second address, nor is the same address as a name", async () => {
      account(route);
      const asked = `"ann@example.org" <a@example.net>, Bob (bob@example.org) <b@example.net>, =?UTF-8?Q?c@example.org?= <c@example.net>, d@example.net <d@example.net>, <e@example.net> (e@example.org), f@example.net (Office)`;
      const r = await run(args(asked, "dan@example.net"));
      expect([r.code, r.stderr.includes("REFUSED")]).toEqual([0, false]);
      expect(mailboxes(headerOf(g.drafts[0]!.msg, "To")).addresses).toEqual(["a", "b", "c", "d", "e", "f"].map((x) => `${x}@example.net`));
    });
    test("a name in other letters, with a comment or in quotes, keeps its address and its neighbours", async () => {
      account(route);
      const r = await run(args(`Jörg <a@example.net> (Office), b@example.net, "Zoë, X" <c@example.net>, Bo (Büro) <d@example.net>, <e@example.net> (Büro), f@example.net (Büro)`, "dan@example.net"));
      expect([r.code, r.stderr.includes("REFUSED")]).toEqual([0, false]);
      const stored = headerOf(g.drafts[0]!.msg, "To");
      expect(mailboxes(stored)).toMatchObject({ addresses: ["a", "b", "c", "d", "e", "f"].map((x) => `${x}@example.net`), certain: true });
    });
    test("an address with letters outside ASCII is refused with a sentence that says so, never encoded like a name", async () => {
      account(route);
      for (const to of ["jörg@example.net", "ann@bücher.example", "Jörg <jörg@example.net>", "a@example.net, 用户@example.net"]) {
        const r = await run(args(to, "dan@example.net"));
        expect([to, r.code, r.stderr.includes("letters outside ASCII"), r.stderr.includes("read with certainty"), r.stdout]).toEqual([to, 1, true, false, ""]);
      }
      expect([g.requests, g.drafts]).toEqual([[], []]);
      expect((await run(args("ann@xn--bcher-kva.example", "dan@example.net"))).code).toBe(0);
    });
    test("a group, and any other colon outside of quotes, comments and encoded names, is refused with a sentence that says what to do", async () => {
      account(route);
      const groups = ["Team: b@example.net;", "Ann <ann@example.net> Team: b@example.net;", "undisclosed-recipients:;", "ann@example.net, Team: Bob <b@example.net>, c@example.net;", "ann@example.net: Bob <bob@example.net>;", "mailto:ann@example.net", "Re: Ann <ann@example.net>"];
      const results = await Promise.all(groups.map(async (to) => [to, await run(args(to, "dan@example.net"))] as const));
      for (const [to, r] of results) expect([to, r.code, r.stderr.includes("one by one"), r.stdout]).toEqual([to, 1, true, ""]);
      expect([g.requests, g.drafts]).toEqual([[], []]);
      const r = await run(args(`"Team: x" <a@example.net>, Bo (Office: west) <b@example.net>, =?UTF-8?Q?Team:_x?= <c@example.net>`, "dan@example.net"));
      expect([r.code, r.stderr.includes("REFUSED")]).toEqual([0, false]);
      expect(mailboxes(headerOf(g.drafts[0]!.msg, "To")).addresses).toEqual(["a@example.net", "b@example.net", "c@example.net"]);
    });
    test("a folded line is unfolded and the quotes of a name stay; any other line break is refused", async () => {
      account(route);
      for (const to of ['"Doe, Ann"\r\n <ann@example.net>', '"Doe, Ann"\r\n\t<ann@example.net>', '"Doe, Ann"\n <ann@example.net>', '"Doe,\r\n Ann" <ann@example.net>', '"Doe, Ann" <ann@example.net> (B\u00fcro)']) {
        g.reset();
        const r = await run(args(to, "dan@example.net"));
        expect([to, r.code, r.stderr.includes("REFUSED")]).toEqual([to, 0, false]);
        const stored = headerOf(g.drafts[0]!.msg, "To");
        expect(mailboxes(stored)).toEqual({ addresses: ["ann@example.net"], unread: [], certain: true });
        if (route === "direct") expect([to, stored]).toEqual([to, '"Doe, Ann" <ann@example.net>']);
      }
      g.reset();
      const broken = ["ann@example.net\r\nBcc: bob@example.net", "ann@example.net,\nbob@example.net", "ann@example.net\r\n\r\n text", "ann@example.net\rBcc: bob@example.net", "ann@example.net\n", '"Ann\r\nBcc: x" <ann@example.net>'];
      const results = await Promise.all(broken.map(async (to) => [to, await run(args(to, "dan@example.net"))] as const));
      for (const [to, r] of results) expect([to, r.code, r.stderr.includes("line break"), r.stdout]).toEqual([to, 1, true, ""]);
      expect([g.requests, g.drafts]).toEqual([[], []]);
    });
    test("a list that names nobody is refused, and never reported as asked", async () => {
      account(route);
      for (const to of [" ", " \t ", "\r\n ", ", ,", "(nobody)"]) {
        const r = await run(args(to, "dan@example.net"));
        expect([to, r.code, r.stderr.includes("names no recipient"), r.all.includes(AS_ASKED)]).toEqual([to, 1, true, false]);
      }
      expect([g.requests, g.drafts]).toEqual([[], []]);
    });
  });

  test("a copy to nobody is refused too, and a draft with a copy alone is made", async () => {
    account(route);
    const builder = MAKERS["the draft builder"]!;
    for (const [to, cc] of [["ann@example.net", " "], ["ann@example.net", "undisclosed-recipients:;"], [" ", "dan@example.net"], ["", "dan@example.net"]] as const) expect([to, cc, (await run(builder(to, cc))).code]).toEqual([to, cc, 1]);
    expect((await run([...builder("ann@example.net", " "), "--cc", "dan@example.net"])).code).toBe(1);
    const withoutTo = builder("", "dan@example.net").filter((x, i, all) => x !== "--to" && all[i - 1] !== "--to");
    // The flag at the end, without its value.
    expect((await run([...withoutTo, "--to"])).code).toBe(1);
    expect([g.requests, g.drafts]).toEqual([[], []]);
    const r = await run(withoutTo);
    expect([r.code, r.stderr.includes("no recipient in To")]).toEqual([0, true]);
    expect((await run(builder("ann@example.net", "dan@example.net"))).stderr).not.toContain("no recipient in To");
  });

  test("--to given twice loses nobody: the builder takes both, the CLI refuses", async () => {
    account(route);
    const twice = (name: string) => run([...MAKERS[name]!("ann@example.net", "dan@example.net"), "--to", "bob@example.net"]);
    expect([(await twice("gmail draft")).code, g.requests, g.drafts]).toEqual([1, [], []]);
    expect((await twice("the draft builder")).code).toBe(0);
    expect(mailboxes(headerOf(g.drafts[0]!.msg, "To")).addresses).toEqual(["ann@example.net", "bob@example.net"]);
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
const judge = (rule: string, value: string) => new DropRules({ from: [rule], to: [] }).judge({ payload: { headers: from(value) } });
describe("one address at a time", () => {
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

describe("the private-address check reads with the same reader too, and only closes more", () => {
  const BOSS = "boss@example.com";
  const HIDDEN = ["boss(comment)@example.com", "boss@(x)example.com", "boss@example(x).com", "Boss <boss(a (nested) one)@example.com>", "boss @ example.com", "Boss <boss@ example . com>", "(x)boss(y)@(z)example.com(w)", "Team: boss(x)@example.com, a@example.net;"];
  test.each(HIDDEN)("%s", (value) => {
    for (const name of ["From", "To", "Cc", "Bcc", "Reply-To", "Delivered-To", "Resent-To"]) {
      const headers = [{ name: "From", value: "Ann <ann@example.net>" }, { name, value }];
      expect([name, headersArePrivate(headers, listOf([BOSS]))]).toEqual([name, true]);
      expect([name, headersArePrivate(headers, listOf(["other@example.com"]))]).toEqual([name, false]);
    }
    expect(judge(BOSS, value)).not.toBe("shown");
  });
  test("an address in other letters, a company domain with a comment, and a cut-off time", () => {
    expect(headersArePrivate(from("Jörg <jörg@example.com>"), listOf(["jörg@example.com"]))).toBe(true);
    const company = { ...listOf([]), noAiDomains: ["corp.example"] };
    const noAi = (value: string) => headersArePrivate([...from(value), { name: "Subject", value: "NO AI" }], company);
    expect([noAi("it@(x)corp.example"), noAi("it@corp(x).example"), noAi("it@example.net")]).toEqual([true, true, false]);
    const [entry] = listOf([BOSS]).entries;
    const cut = { path: "", entries: [{ ...entry!, before: 1000 }] };
    expect(["500", "2000"].map((at) => headersArePrivate([...from("boss(x)@example.com"), { name: "X-Gmail-Internal-Date", value: at }], cut))).toEqual([true, false]);
  });
  test("whatever the search found before is still found, also where the reader stops at an open quote or comment", () => {
    for (const v of [`Ann ("x <boss@example.com>`, `"Ann <boss@example.com>`, `(boss@example.com`, `"${BOSS} via List" <list@example.net>`, `ann@example.net ${BOSS}`]) expect([v, headersArePrivate(from(v), listOf([BOSS]))]).toEqual([v, true]);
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
    ["x@example.org <a@example.net>", ["a@example.net"], false],
    ["A@example.net <a@example.net>", ["a@example.net"], true],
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

describe("every list built from these names, addresses and separators holds exactly its addresses, or is refused before any request", () => {
  const CODED = "=?UTF-8?Q?Team:_x@example.org?=";
  const NAMES: Array<(a: string) => string> = [
    (a) => a,
    (a) => `<${a}>`,
    (a) => `Ann Doe <${a}>`,
    (a) => `"Doe, Ann" <${a}>`,
    (a) => `"x@example.org" <${a}>`,
    (a) => `Jörg <${a}>`,
    (a) => `"Zoë; X" <${a}> (Büro)`,
    (a) => `🎉 Party <${a}>`,
    (a) => `${CODED} <${a}>`,
    (a) => `"Doe, Ann"\r\n\t<${a}>`,
  ];
  const ADDRESSES = ["ann@example.net", "'t.hooft@example.net", '"a,b"@example.net', "bob+x@mail.example.org"];
  const GOOD = [",", ", ", ",\r\n ", "\n\t, "];
  const BAD = [" ", "; ", ";", "\r\n ", "\n", ",\r\n", ", Team: ", " Team: ", "\r\nBcc: ", " and "];
  const lists = NAMES.flatMap((one, i) =>
    NAMES.flatMap((two, j) =>
      [...GOOD, ...BAD].map((sep, k) => {
        const [a, b, c] = [0, 1, 2].map((n) => ADDRESSES[(i + j + k + n) % ADDRESSES.length]!) as [string, string, string];
        // The third address stands after a good comma, so that a fault in the middle is not saved by its neighbours.
        return { to: `${one(a)}${sep}${two(b)}, ${c}`, holds: [a, b, c], good: GOOD.includes(sep) };
      }),
    ),
  );
  /** The addresses of a header, read by nothing of ours: each is taken out once, and no at sign may be left. */
  const leftOf = (header: string, holds: string[]) => {
    let rest = header.replace(/\r\n(?=[ \t])/g, "").replace(/=\?[^?]+\?[BQ]\?[^?]*\?=/g, "").replaceAll('"x@example.org"', "");
    for (const a of holds) {
      if (!rest.includes(a)) return `without ${a}`;
      rest = rest.replace(a, "");
    }
    return rest.includes("@") ? rest : "";
  };
  type Sent = { header: string } | { args: { to: string[]; cc?: string[] } };
  const outcome = async (make: (sent: Sent[]) => Promise<unknown>) => {
    const sent: Sent[] = [];
    try {
      await make(sent);
      return { sent, refused: false };
    } catch (e) {
      expect((e as Error).message).toStartWith("REFUSED: --to ");
      return { sent, refused: true };
    }
  };
  const headerIn = (raw: string) => Buffer.from(raw, "base64url").toString("utf-8").split(/\r\n(?![ \t])/).filter((l) => /^(?:to|cc|bcc):/i.test(l)).join("|").replace(/^To: /, "");
  type Client = Parameters<typeof createDraft>[0];
  const direct = (sent: Sent[]) => ({ users: { drafts: { create: async (p: { requestBody: { message: { raw: string } } }) => (sent.push({ header: headerIn(p.requestBody.message.raw) }), { data: { id: "r1", message: { id: "m", threadId: "t" } } }) } } }) as unknown as Client;
  const google = (sent: Sent[]) =>
    new McpMailbox({
      kind: "personal",
      list: null,
      client: { call: async (tool: string, args: { to: string[] }) => (tool === "create_draft" && sent.push({ args }), tool === "create_draft" ? { id: "r1", threadId: "t" } : {}) } as unknown as McpClient,
    });
  const mail = (to: string) => ({ to, subject: "s", body: "b" });
  const built = (to: string) => {
    addressesAsked("--to", to, formatAddressHeader);
    return Buffer.from(buildMime({ From: "me@example.net", To: formatAddressHeader(to), Subject: "s" }, "b", "<p>b</p>")).toString("base64url");
  };
  const PATHS: Record<string, (to: string) => (sent: Sent[]) => Promise<unknown>> = {
    "gmail draft, direct": (to) => (sent) => createDraft(direct(sent), mail(to)),
    "gmail draft, google-mcp": (to) => (sent) => createDraft(google(sent).client(), mail(to)),
    "the draft builder, direct": (to) => async (sent) => sent.push({ header: headerIn(built(to)) }),
    "the draft builder, google-mcp": (to) => async (sent) => google(sent).writeDraft({ raw: built(to) }),
  };
  test.each(Object.entries(PATHS))("%s", async (_name, path) => {
    expect(lists.length).toBeGreaterThan(1000);
    for (const { to, holds, good } of lists) {
      const { sent, refused } = await outcome(path(to));
      expect([to, refused, sent.length]).toEqual([to, !good, good ? 1 : 0]);
      for (const s of sent) {
        if ("args" in s) expect([to, s.args.to, s.args.cc]).toEqual([to, holds, undefined]);
        else expect([to, leftOf(s.header, holds)]).toEqual([to, ""]);
      }
    }
  });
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
