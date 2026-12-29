// `visible-address` lines: an address that closes a conversation wherever the tool can read it, and that says nothing
// about headers which Google hides. Both routes, on fake servers on localhost with made-up mail.
//
// Run: bun test plugins/gmail-commander/scripts/visible-address.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { PrivateListError, REQUIRED_SUFFIX, forReader, gmailHttpError, gmailJson, headersArePrivate, loadPrivateAddresses, parsePrivateAddresses, restThreadSource, screenThreads, textIsPrivate } from "./gmail-cli/lib/private-addresses.ts";
import { VerdictStore } from "./gmail-cli/lib/verdict-store.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();

const SEEN = "desk@example.com";
const BOSS = "boss@example.com";
const HOUR = 3_600_000;
const AT = Date.now() - 48 * HOUR;
const VISIBLE = `visible-address ${SEEN}`;
const CUT = `${BOSS} before ${new Date(AT - 24 * HOUR).toISOString()}`;
const g = startFakeGmail({ subject: "Lunch", date: AT });
const dir = mkdtempSync(join(tmpdir(), "visible-address-"));
const verdicts = join(dir, "verdicts");
beforeEach(() => {
  g.reset();
  rmSync(verdicts, { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ROUTES = ["direct", "google-mcp"] as const;
type Route = (typeof ROUTES)[number];
const get = async (path: string) => {
  const res = await fetch(`${g.base}/gmail/v1/users/me/${path}`);
  if (!res.ok) throw await gmailHttpError(res);
  return gmailJson(res);
};
/** What the check says about conversation A, with the verdicts of earlier runs. */
const verdict = (route: Route, ...lines: string[]) => verdictFor(undefined, route, ...lines);
/** `reads`: the verdict for a reader of these addresses. */
const verdictFor = async (reads: string[] | undefined, route: Route, ...lines: string[]) => {
  const list = forReader(parsePrivateAddresses(lines.join("\n")), reads);
  const client = new McpClient({ token: async () => "made-up", day: { add: () => {} }, minute: { spend: async () => {} } as never, fetch: ((_u: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch });
  const source = route === "direct" ? restThreadSource(get, undefined, undefined, reads) : new McpMailbox({ kind: "personal", reads, client, list: list!, store: new VerdictStore(reads ? "reader" : "home", list!, undefined, verdicts) }).source;
  const s = await screenThreads(source, [{ threadId: "A" }], list);
  return s.private.has("A") ? "closed" : s.unchecked.has("A") ? "unchecked" : "open";
};
const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };
const mailWith = (over: Partial<Msg>): Msg[] => [a, { ...a, id: "b", date: AT + HOUR, ...over }];
const pdf = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
const long = "An ordinary line that fills the snippet and says nothing. ".repeat(4);

const VISIBLY: Record<string, Partial<Msg>> = {
  To: { to: `Desk <${SEEN}>` },
  Cc: { cc: `x@example.net, ${SEEN}` },
  From: { from: SEEN },
  "a plus form": { to: "desk+news@example.com" },
  "the subject": { subject: `For ${SEEN}` },
  "the text": { body: `${long}\nPlease ask ${SEEN} about it.` },
  "a forwarded copy": { body: `${long}\n\n---------- Forwarded message ---------\nFrom: D <${SEEN}>\nTo: x@example.net` },
  "a quoted reply": { body: `${long}\n\nOn Monday, D <${SEEN}> wrote:\n> fine` },
  "HTML alone": { html: `<p>${long}</p><p>ask <b>desk</b>@example.com</p>` },
};
const HIDDEN: Record<string, Partial<Msg>> = {
  "Reply-To": { more: { "Reply-To": SEEN } },
  "Delivered-To": { more: { "Delivered-To": SEEN } },
};

describe.each([...ROUTES])("an address on a visible-address line closes the whole conversation, %s", (route) => {
  test.each(Object.entries({ ...VISIBLY, ...HIDDEN }))("%s", async (_name, over) => {
    g.msgs = mailWith(over);
    expect(await verdict(route, VISIBLE)).toBe("closed");
    expect(await verdict(route, VISIBLE, CUT)).toBe("closed"); // no cut-off of another line touches it
  });
  test("without the address it stays open", async () => {
    g.msgs = mailWith({ to: "help.desk@example.com, codesk@example.com" });
    expect(await verdict(route, VISIBLE)).toBe("open");
  });
  test("in the conversation that this one answers", async () => {
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "P", to: SEEN }];
    expect(await verdict(route, VISIBLE)).toBe("closed");
  });
  test("a draft to the address", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { id: "d", thread: "A", to: SEEN } }];
    expect(await verdict(route, VISIBLE)).toBe("closed");
  });
});

describe.each([...ROUTES])("a reader of the address sees exactly the conversations that it closes for the others, %s", (route) => {
  const OPEN: Record<string, Partial<Msg>> = { "no address": {}, "addresses that only look like it": { to: "help.desk@example.com, codesk@example.com" }, "a message id like it": { more: { "Resent-Message-ID": `<${SEEN}>` } } };
  test.each(Object.entries({ ...VISIBLY, ...HIDDEN, ...OPEN }))("%s", async (name, over) => {
    for (const lines of [[VISIBLE], [VISIBLE, CUT]]) {
      g.msgs = mailWith(over);
      const others = await verdict(route, ...lines);
      expect([name, others]).toEqual([name, name in OPEN ? "open" : "closed"]);
      // The second time with what the first check stored.
      for (let i = 0; i < 2; i++) expect([name, i, await verdictFor([SEEN], route, ...lines)]).toEqual([name, i, others === "open" ? "closed" : "open"]);
    }
  });
  test("a conversation that answers its mail, and a draft to the address", async () => {
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "P", to: SEEN }];
    for (let i = 0; i < 2; i++) expect(await verdictFor([SEEN], route, VISIBLE)).toBe("open");
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { id: "d", thread: "A", to: SEEN } }];
    expect(await verdictFor([SEEN], route, VISIBLE)).toBe("open");
  });
  test("every other rule comes first: another address, a cut-off, NO AI, the reply line", async () => {
    const mine = { to: `${SEEN}, it@corp.example` };
    for (const [lines, over] of [
      [[VISIBLE, "visible-address x@example.net"], { cc: "x@example.net" }],
      [[VISIBLE, `${BOSS} before ${new Date(AT + 9 * HOUR).toISOString()}`], { cc: BOSS }],
      [[VISIBLE, "no-ai-domain corp.example"], { subject: "NO AI please" }],
      [[VISIBLE, "no-ai-domain corp.example"], { body: "Please keep NO AI in the subject line" }],
    ] as Array<[string[], Partial<Msg>]>) {
      g.msgs = mailWith({ ...mine, ...over });
      expect([over, await verdictFor([SEEN], route, ...lines)]).toEqual([over, "closed"]);
    }
  });
});

describe("google-mcp: beside a file, where Google hides headers", () => {
  const says = async (...lines: string[]) => {
    const first = await verdict("google-mcp", ...lines);
    expect(await verdict("google-mcp", ...lines)).toBe(first); // and with what the first check stored
    return first;
  };
  test.each(Object.entries(VISIBLY))("visible in %s: closed", async (_name, over) => {
    g.msgs = mailWith({ ...over, files: pdf });
    expect(await says(VISIBLE)).toBe("closed");
  });
  test("not visible: open, however old the mail is", async () => {
    g.msgs = mailWith({ files: pdf, date: AT - 9000 * HOUR });
    expect(await says(VISIBLE)).toBe("open");
    g.msgs = mailWith({ files: pdf, date: null });
    expect(await says(VISIBLE)).toBe("open");
  });
  test.each(Object.entries({ ...HIDDEN, Bcc: { more: { Bcc: SEEN } } }))("the named gap: only in %s", async (name, over) => {
    g.msgs = mailWith({ ...over, files: pdf });
    // Google names Bcc where the message has one, which is so for mail that was sent.
    expect(await says(VISIBLE)).toBe(name === "Bcc" ? "closed" : "open");
  });
  test("a draft with a file: open, and closed when the address is visible in it", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { id: "d", thread: "A", to: "ann@example.net", files: pdf } }];
    expect(await says(VISIBLE)).toBe("open");
    g.drafts = [{ id: "r2", msg: { id: "e", thread: "A", to: SEEN, files: pdf } }];
    expect(await says(VISIBLE)).toBe("closed");
  });
  test("the other lines keep their rules: an ordinary address without a cut-off, the latest cut-off, NO AI", async () => {
    g.msgs = mailWith({ files: pdf });
    expect(await says(VISIBLE, BOSS)).toBe("unchecked");
    expect(await says(VISIBLE, SEEN)).toBe("unchecked"); // the same address on both kinds of line
    expect(await says(VISIBLE, CUT)).toBe("open");
    expect(await says(VISIBLE, `${BOSS} before ${new Date(AT + 9 * HOUR).toISOString()}`)).toBe("unchecked");
    g.msgs = mailWith({ files: pdf, subject: "NO AI please" });
    expect(await says(VISIBLE, "no-ai-domain corp.example")).toBe("unchecked");
  });
});

// The review of pull request 86.
const LINES: Record<string, string> = { "a visible-address line": VISIBLE, "an ordinary line": SEEN };
describe.each(Object.entries(LINES))("spellings, %s", (_kind, line) => {
  const Q = (s: string) => `=?UTF-8?Q?${s.replace("@", "=40")}?=`;
  const B = (s: string) => `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`;
  const cases: Array<[string, Partial<Msg>]> = [
    ["two encoded words, white space between them", { subject: `${Q("de")} ${Q("sk@example.com")}` }],
    ["a line end between them", { subject: `${B("de")}\r\n ${Q("sk@example.com")}` }],
    ["three of them in a display name", { from: `${B("de")}  ${B("sk@exam")}\t${B("ple.com")} <x@example.net>` }],
    ["a soft hyphen in the HTML", { html: `<p>${long}</p>de&shy;sk@example.com` }],
    ["the same without its semicolon", { html: `<p>${long}</p>de&shysk@example.com` }],
    ["a zero-width space by its name", { html: `<p>${long}</p>desk&ZeroWidthSpace;@example.com` }],
    ["invisible characters in plain text", { body: `${long} d\u00ADe\u200Bs\u034Fk\uFE0F@example.com` }],
    ["a header that no list names", { more: { "List-Unsubscribe": `<mailto:${SEEN}?subject=stop>` } }],
  ];
  for (const route of ROUTES) {
    test.each(cases)(`${route}: %s`, async (_name, over) => {
      g.msgs = mailWith(over);
      expect(await verdict(route, line)).toBe("closed");
    });
  }
  test.each([...ROUTES])("%s: words with white space of their own stay apart", async (route) => {
    g.msgs = mailWith({ subject: `${Q("de_")} ${Q("sk@example.com")} de sk@example.com` });
    expect(await verdict(route, line)).toBe("open");
  });
});
test.each([...ROUTES])("an address with a cut-off does not count in a header that no list names, %s", async (route) => {
  g.msgs = mailWith({ more: { "List-Unsubscribe": `<mailto:${BOSS}>` }, date: AT - 9000 * HOUR });
  expect(await verdict(route, VISIBLE, CUT)).toBe("open");
});
// The second check of pull request 86: whole classes, not single spellings.
describe("every way to write a character of an address", () => {
  const list = parsePrivateAddresses("visible-address de_sk.a+b@example.com");
  test("by its name in HTML", () => {
    for (const [name, sign] of [["lowbar", "_"], ["UnderBar", "_"], ["period", "."], ["plus", "+"], ["commat", "@"]] as const) {
      expect([name, textIsPrivate(`x de_sk.a+b@example.com`.replace(sign, `&${name};`), list)]).toEqual([name, true]);
    }
    for (const name of ["InvisibleTimes", "it", "InvisibleComma", "ic", "ApplyFunction", "af", "NoBreak", "shy", "zwj", "zwnj", "lrm", "rlm", "ZeroWidthSpace", "NegativeThinSpace", "NegativeVeryThinSpace"]) {
      expect([name, textIsPrivate(`x de_s&${name};k.a+b@example.com`, list)]).toEqual([name, true]);
    }
    // A name that means another character makes another address, and one that nobody knows stays as it is.
    for (const other of ["de&eacute;sk.a+b@example.com", "de&nosuchname;sk.a+b@example.com", "de_sk&nbsp;.a+b@example.com"]) expect([other, textIsPrivate(other, list)]).toEqual([other, false]);
  });
  test("with any character that Unicode says is to be ignored", () => {
    const missed: string[] = [];
    let tried = 0;
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const c = String.fromCodePoint(code);
      if (!/\p{Default_Ignorable_Code_Point}/u.test(c) && !(code >= 0x2061 && code <= 0x2064)) continue;
      tried++;
      if (!textIsPrivate(`de_s${c}k.a+b@exam${c}ple.com`, list)) missed.push(code.toString(16));
    }
    expect(tried).toBeGreaterThan(4000);
    expect(missed).toEqual([]);
  });
  test.each(ROUTES.flatMap((route) => ["lowbar", "InvisibleTimes"].map((name) => [route, name] as const)))("%s: &%s; in a message", async (route, name) => {
    g.msgs = mailWith({ html: `<p>${long}</p>${name === "lowbar" ? "desk&lowbar;team" : "desk&InvisibleTimes;_team"}@example.com` });
    expect(await verdict(route, "visible-address desk_team@example.com")).toBe("closed");
    expect(await verdict(route, "desk_team@example.com")).toBe("closed");
  });
});

describe.each(Object.entries(LINES))("the reply links, %s", (_kind, line) => {
  const id = "<old@mail.example.net>";
  test.each([...ROUTES])("%s: an address beside the message ids counts, and a message id that looks like it does not", async (route) => {
    for (const [name, value] of [["References", `${id} (${SEEN})`], ["In-Reply-To", `${id} (=?UTF-8?Q?desk=40example.com?=)`], ["In-Reply-To", `Your mail to ${SEEN}, ${id}`]] as const) {
      g.msgs = mailWith({ more: { [name]: value } });
      expect([value, await verdict(route, line)]).toEqual([value, "closed"]);
    }
    for (const more of [{ References: `${id} <${SEEN}>` }, { "In-Reply-To": `<${SEEN}>` }, { "Resent-Message-ID": `<${SEEN}>` }, { "Content-ID": `<${SEEN}>` }]) {
      g.msgs = mailWith({ more });
      expect([more, await verdict(route, line)]).toEqual([more, "open"]);
    }
  });
});
test("a message's own id that looks like the address closes nothing", () => {
  expect(headersArePrivate([{ name: "From", value: "x@example.net" }, { name: "References", value: `<${SEEN}>` }], parsePrivateAddresses(VISIBLE))).toBe(false);
});

test("google-mcp: the snippet of the last answer counts too, on the first run and from the store", async () => {
  g.msgs = mailWith({ html: "<p>plain words</p>" });
  const last = () => {
    g.mcp.change = (tool, args, answer) => {
      if (tool === "get_thread" && args.messageFormat === "FULL_CONTENT") for (const m of answer.messages) if (m.id === "b") m.snippet = `ask ${SEEN}`;
    };
  };
  last();
  expect(await verdict("google-mcp", VISIBLE)).toBe("closed");
  Object.assign(g.mcp, { change: undefined });
  rmSync(verdicts, { recursive: true, force: true });
  expect(await verdict("google-mcp", VISIBLE)).toBe("open");
  last();
  expect(await verdict("google-mcp", VISIBLE)).toBe("closed");
});
test("google-mcp: Google's own snippet is checked beside the text, also for a stored verdict", async () => {
  g.msgs = mailWith({ files: pdf, html: "<p>see the file</p>" });
  expect(await verdict("google-mcp", VISIBLE)).toBe("open");
  g.mcp.change = (_tool, _args, answer) => {
    for (const m of [answer, ...(answer.messages ?? [])]) if (m.id === "b" && "snippet" in m) m.snippet = `ask ${SEEN}`;
  };
  expect(await verdict("google-mcp", VISIBLE)).toBe("closed"); // with the verdict of the first run
  rmSync(verdicts, { recursive: true, force: true });
  expect(await verdict("google-mcp", VISIBLE)).toBe("closed");
});

describe("the line in the list", () => {
  test("capitals and white space do not matter, and anything but one address after it refuses, by its line number", () => {
    for (const line of [`VISIBLE-Address   ${SEEN.toUpperCase()}`, `  visible-address\t${SEEN} `]) expect(parsePrivateAddresses(line).entries).toEqual([{ norm: SEEN, tagged: false, visible: true }]);
    for (const line of ["visible-address", "visible-address desk", `visible-address ${SEEN} ${BOSS}`, `visible-address Desk <${SEEN}>`, `visible-address ${SEEN} before 2026-12-28T00:00:00Z`, `visible-addresses ${SEEN}`]) {
      expect(() => parsePrivateAddresses(`# one\n${line}`)).toThrow(PrivateListError);
      expect(() => parsePrivateAddresses(`# one\n${line}`)).toThrow("line 2");
    }
  });
  test("a parser that does not know the word refuses the line", () => {
    // The three forms that versions up to 36.7.0 know, copied from them: a domain line, an address with a cut-off, one bare address.
    const known = [/^no-ai-domain(?:\s+(.*))?$/i, /^(\S+)\s+before\s+(\S+)$/i, /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/];
    expect(known.filter((form) => form.test(VISIBLE))).toEqual([]);
    expect(known.filter((form) => form.test(BOSS))).toHaveLength(1);
  });
  test("the required-lines file can ask for it", () => {
    const path = join(dir, "list.txt");
    writeFileSync(`${path}${REQUIRED_SUFFIX}`, `${VISIBLE}\n`);
    writeFileSync(path, `Visible-Address  ${SEEN}\n`);
    expect(loadPrivateAddresses(path)?.entries).toHaveLength(1);
    writeFileSync(path, `${SEEN}\n`); // the ordinary line is another line
    expect(() => loadPrivateAddresses(path)).toThrow(PrivateListError);
  });
  test("verdicts found under one kind of line do not count under the other", () => {
    const store = (...lines: string[]) => new VerdictStore("home", parsePrivateAddresses(lines.join("\n")), undefined, verdicts);
    const first = store(VISIBLE);
    first.set("A", "hidden");
    first.save();
    expect([store(VISIBLE).get("A"), store(SEEN).get("A"), store(VISIBLE, BOSS).get("A")]).toEqual(["hidden", undefined, undefined]);
  });
});
