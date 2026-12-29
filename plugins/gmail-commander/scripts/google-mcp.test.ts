// Google's Gmail MCP server as a second route: the check, the attachment search, drafts and limits, against
// a fake server on localhost with made-up mail. The real programs are started in google-mcp-programs.test.ts.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DAY_STOP, DayCount, McpClient, MinuteLimit, TOOLS, parseReply, type Tool } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox, PLACES, SEARCH_FINDS, type SearchFinds } from "./gmail-cli/lib/google-mcp.ts";
import { headerOf, readMime } from "./gmail-cli/lib/mime.ts";
import { IncompleteAnswerError, REPLY_LINES, RunStoppedError, UncheckedThreadError, assertMessageNotPrivate, parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, RouteConfigError, anyGoogleMcp, routeOf } from "./gmail-cli/lib/route.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

const AT = Date.parse("2026-12-20T12:00:00Z");
const BOSS = "boss@example.com";
const g = startFakeGmail({ subject: "Lunch", date: AT });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-"));
beforeEach(() => g.reset());
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const toFake = ((_url: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch;
let units = 0;
/** As if the live check had proved this much; the real SEARCH_FINDS is empty. */
const PROVED: SearchFinds = { plain: PLACES, plus: [], dots: [], domain: PLACES, namesHitsOnly: true };
const open = (lines = BOSS, more: { finds?: SearchFinds } = {}) => {
  units = 0;
  const client = new McpClient({ token: async () => "made-up", day: { add: (n) => void (units += n) }, minute: limitWithoutWaiting(), fetch: toFake });
  return new McpMailbox({ client, list: parsePrivateAddresses(lines), finds: PROVED, ...more });
};
/** The verdict of the shared rules on one thread. */
const verdict = async (lines = BOSS, thread = "t", mailbox = open(lines)) => {
  const s = await screenThreads(mailbox.source, [{ threadId: thread }], parsePrivateAddresses(lines));
  return s.private.has(thread) ? "private" : s.unchecked.has(thread) ? "unchecked" : "clear";
};
const asked = (tool: string) => g.requests.filter((r) => r.startsWith(`mcp ${tool}`)).length;
const file = { filename: "plan.pdf", type: "application/pdf", content: "%PDF" };
const withFile = (over: Partial<Msg> = {}): Msg => ({ id: "f", files: [file], more: { "Delivered-To": "me@example.net" }, ...over });

describe("the route setting", () => {
  const set = (content: string) => {
    process.env[ROUTES_ENV] = join(dir, "routes.json");
    writeFileSync(process.env[ROUTES_ENV], content);
  };
  afterAll(() => void delete process.env[ROUTES_ENV]);

  test("an account goes where the file says, and any other keeps the direct route", () => {
    set('{"home":"google-mcp","office":"direct"}');
    expect(["home", "office", "other", "toString"].map(routeOf)).toEqual(["google-mcp", "direct", "direct", "direct"]);
    expect(anyGoogleMcp()).toBe(true);
  });
  test("a file that cannot be understood stops everything instead of choosing", () => {
    for (const bad of ["{", "[]", "null", '{"home":"mcp"}', '{"home":"google-mcp","office":1}']) {
      set(bad);
      expect(() => routeOf("office")).toThrow(RouteConfigError);
    }
    process.env[ROUTES_ENV] = join(dir, "gone.json");
    expect(() => routeOf("office")).toThrow(RouteConfigError);
  });
});

describe("the shared rules over Google's connection", () => {
  const cases: Record<string, [Msg[], string]> = {
    "an ordinary thread": [[{ id: "a" }, { id: "b", refs: "<a@mail.example.net>" }], "clear"],
    "a sender": [[{ id: "a" }, { id: "b", from: `Boss <${BOSS}>` }], "private"],
    "a copy to a plus form": [[{ id: "a", cc: "boss+x@example.com" }], "private"],
    "a delivery header, which only the raw message shows": [[{ id: "a", more: { "Delivered-To": BOSS } }], "private"],
    "a mention in the html of a sibling": [[{ id: "a" }, { id: "b", html: `<p>ask <b>boss</b>@example.com</p>` }], "private"],
    "a reply whose older message is not in the mailbox": [[{ id: "a", refs: "<gone@mail.example.net>" }], "clear"],
    "a reply to a private message in another thread": [[{ id: "a", refs: "<p@mail.example.net>" }, { id: "p", thread: "o", from: BOSS }], "private"],
  };
  for (const [what, [msgs, want]] of Object.entries(cases)) {
    test(`${what}: ${want}`, async () => {
      g.msgs = msgs;
      expect(await verdict()).toBe(want);
    });
  }

  test("the NO AI rule and the reply line", async () => {
    const lines = "no-ai-domain corp.example";
    g.msgs = [{ id: "a", from: "x@corp.example", subject: "NO AI plan" }];
    expect(await verdict(lines)).toBe("private");
    g.msgs = [{ id: "a", from: "x@corp.example", body: `> ${REPLY_LINES[0]}` }];
    expect(await verdict(lines)).toBe("private");
    g.msgs = [{ id: "a", from: "x@corp.example" }];
    expect(await verdict(lines)).toBe("clear");
  });

  test("a sender that is private ends it before any text is fetched", async () => {
    g.msgs = [{ id: "a", from: BOSS }, { id: "b" }];
    expect(await verdict()).toBe("private");
    expect(asked("get_message")).toBe(0);
  });

  test("a cut-off needs the received time, and without one the mail counts as earlier", async () => {
    const lines = `${BOSS} before 2026-12-20T00:00:00Z`;
    g.msgs = [{ id: "a", from: BOSS }];
    expect(await verdict(lines)).toBe("clear");
    g.msgs = [{ id: "a", from: BOSS, date: null }];
    expect(await verdict(lines)).toBe("private");
  });

  test("a named text part in a raw message is checked like any text", async () => {
    g.msgs = [{ id: "a" }];
    const raw = `From: a@b.example\r\nContent-Type: text/plain; name="note.txt"\r\n\r\nask ${BOSS}`;
    g.mcp.change = (_tool, a, r) => (a.messageFormat === "RAW" ? { ...r, raw: Buffer.from(raw).toString("base64url") } : r);
    expect(await verdict()).toBe("private");
  });

  test("a draft of the thread is checked too, and counted by Google", async () => {
    g.msgs = [{ id: "a" }];
    g.drafts = [{ id: "r1", msg: { id: "d", from: "me@example.net" } }];
    expect(await verdict()).toBe("clear");
    g.drafts[0]!.msg.more = { Bcc: BOSS };
    expect(await verdict()).toBe("private");
  });

  const holes: Record<string, () => void> = {
    "a message Google holds back": () => (g.mcp.heldBack = ["b"]),
    "no message count": () => (g.mcp.change = (tool, _a, r) => (tool === "get_thread" ? { ...r, messageCount: undefined } : r)),
    "another thread than asked for": () => (g.mcp.change = (tool, _a, r) => (tool === "get_thread" ? { ...r, id: "x" } : r)),
    "another message than asked for": () => (g.mcp.change = (tool, _a, r) => (tool === "get_message" ? { ...r, id: "x" } : r)),
    "a raw message without content": () => (g.mcp.change = (tool, a, r) => (a.messageFormat === "RAW" ? { ...r, raw: undefined } : r)),
    "a raw message that is cut short": () => (g.mcp.change = (tool, a, r) => (a.messageFormat === "RAW" ? { ...r, raw: Buffer.from("From: a@b.example\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nx").toString("base64url") } : r)),
    "a reply link search with omitted content": () => (g.mcp.change = (tool, a, r) => (tool === "search_threads" ? { ...r, omittedContent: { omittedReasonCounts: [] } } : r)),
    "drafts with omitted content": () => (g.mcp.change = (tool, _a, r) => (tool === "list_drafts" ? { ...r, omittedContent: {} } : r)),
    "a refusal that is not about the raw form": () =>
      (g.mcp.change = (_tool, a, _r, id) => (a.messageFormat === "RAW" ? Response.json({ jsonrpc: "2.0", id, result: { isError: true, _meta: { "google.com/error": { code: 403, status: "PERMISSION_DENIED" } } } }) : undefined)),
    "an answer that is not JSON-RPC": () => (g.mcp.change = (tool) => (tool === "get_thread" ? new Response("busy") : undefined)),
    "HTTP 403": () => (g.mcp.change = (tool) => (tool === "get_message" ? new Response("", { status: 403 }) : undefined)),
  };
  for (const [what, make] of Object.entries(holes)) {
    test(`could not be checked: ${what}`, async () => {
      g.msgs = [{ id: "a", refs: "<gone@mail.example.net>" }, { id: "b" }];
      make();
      expect(await verdict()).toBe("unchecked");
    });
  }

  test("a passing fault is asked again, and only that request", async () => {
    g.msgs = [{ id: "a" }, { id: "b" }];
    let failed = 0;
    g.mcp.change = (_tool, a) => (a.messageId === "b" && failed++ === 0 ? new Response("", { status: 503 }) : undefined);
    expect(await verdict()).toBe("clear");
    expect([asked("get_thread"), asked("get_message")]).toEqual([3, 3]); // the thread again too, and once more at the end
  });

  test("a direct read refuses with the shared errors", async () => {
    g.msgs = [{ id: "a" }, { id: "b", body: BOSS }];
    const list = parsePrivateAddresses(BOSS);
    await expect(assertMessageNotPrivate(open().source, "a", list)).rejects.toMatchObject({ exitCode: 5 });
    g.mcp.heldBack = ["b"];
    await expect(assertMessageNotPrivate(open().source, "a", list)).rejects.toBeInstanceOf(UncheckedThreadError);
    await expect(assertMessageNotPrivate(open().source, "nowhere", list)).rejects.toMatchObject({ status: 404 });
  });
});

describe("messages with attachments: Google's search answers for the hidden headers", () => {
  beforeEach(() => void (g.mcp.phraseInHeaders = true));

  test("nothing is proved yet, so none is shown, and no search is spent on it", async () => {
    expect([SEARCH_FINDS.plain, SEARCH_FINDS.plus, SEARCH_FINDS.dots, SEARCH_FINDS.domain, SEARCH_FINDS.namesHitsOnly]).toEqual([[], [], [], [], false]);
    g.msgs = [withFile()];
    expect(await verdict(BOSS, "t", open(BOSS, { finds: SEARCH_FINDS }))).toBe("unchecked");
    expect(asked("search_threads")).toBe(0);
  });

  test("one header place that is not proved is enough to hide it", async () => {
    g.msgs = [withFile()];
    for (const place of PLACES) {
      const others = PLACES.filter((p) => p !== place);
      expect([place, await verdict(BOSS, "t", open(BOSS, { finds: { ...PROVED, plain: others, domain: others } }))]).toEqual([place, "unchecked"]);
    }
    expect(PLACES).toEqual(expect.arrayContaining(["From", "To", "Cc", "Bcc", "Delivered-To", "Reply-To", "Sender", "X-Forwarded-To", "X-Forwarded-For", "List-Id"]));
  });

  test("an address in any header place is found, whichever it is", async () => {
    for (const place of PLACES) {
      g.msgs = [withFile({ more: { "Delivered-To": "me@example.net", [place]: BOSS } })];
      expect([place, await verdict()]).toEqual([place, "private"]);
    }
  });

  test("the phrase search has to know this very message, by an address that only its headers hold", async () => {
    g.msgs = [withFile()];
    g.mcp.indexed = (_m, kind) => kind !== "phrase"; // every other operator works
    expect(await verdict()).toBe("unchecked");
    delete g.mcp.indexed;
    g.msgs = [withFile({ body: "from ann@example.net to me@example.net" })];
    expect(await verdict()).toBe("unchecked");
    // Another message of the thread is no proof, unless a search names only what it found.
    g.msgs = [withFile(), { id: "b" }];
    expect(await verdict(BOSS, "t", open(BOSS, { finds: { ...PROVED, namesHitsOnly: false } }))).toBe("unchecked");
  });

  test("a draft with a file is not shown: no search is proved for drafts", async () => {
    g.msgs = [{ id: "a" }];
    g.drafts = [{ id: "r1", msg: { id: "d", files: [file], more: { "Reply-To": BOSS } } }];
    expect(await verdict()).toBe("unchecked");
    // Not even when a search does name the draft.
    g.drafts[0]!.msg.thread = "u";
    g.mcp.change = (tool, a) => (tool === "search_threads" && a.query.includes("ann@example.net") ? { threads: [{ id: "u", messages: [{ id: "d" }] }] } : undefined);
    expect(await verdict(BOSS, "u")).toBe("unchecked");
  });

  test("an ordinary one is shown, and no file is fetched", async () => {
    g.msgs = [withFile(), { id: "b" }];
    expect(await verdict()).toBe("clear");
    expect(asked("get_message FULL_CONTENT")).toBe(1);
  });

  test("the message must be found by its own search first", async () => {
    g.msgs = [withFile()];
    g.mcp.change = (tool, a, r) => (tool === "search_threads" && a.query.includes("ann@example.net") ? {} : r);
    expect(await verdict()).toBe("unchecked");
    g.mcp.change = (tool, a, r) => (tool === "search_threads" && a.query.includes("ann@example.net") ? { threads: [{ id: "t", messages: [{ id: "another" }] }] } : r);
    expect(await verdict()).toBe("unchecked");
  });

  test("a delivery or list address that only the search knows makes it private", async () => {
    for (const more of [{ "Delivered-To": BOSS }, { "List-Id": `<${BOSS}>` }]) {
      g.msgs = [withFile({ more })];
      expect(await verdict()).toBe("private");
    }
  });

  test("every role and the phrase are asked, for every listed address", async () => {
    const queries: string[] = [];
    g.msgs = [withFile()];
    g.mcp.change = (tool, a) => void (tool === "search_threads" && queries.push(a.query));
    await verdict(`${BOSS}\nsecond@example.com`);
    const q = queries.find((x) => x.includes(`from:${BOSS}`)) ?? "";
    for (const a of [BOSS, "second@example.com"]) for (const term of [`from:${a}`, `to:${a}`, `cc:${a}`, `bcc:${a}`, `deliveredto:${a}`, `list:${a}`, `"${a}"`]) expect(q).toContain(term);
    expect(q).toEndWith("after:2026/12/19 before:2026/12/22");
  });

  test("everything visible still goes through our own rules", async () => {
    for (const over of [{ from: BOSS }, { cc: "boss+x@example.com" }, { body: `see b&#111;ss@example.com` }, { subject: `Fwd: ${BOSS}` }]) {
      g.msgs = [withFile(over)];
      g.mcp.change = (tool, a, r) => (tool === "search_threads" && a.query.includes(BOSS) ? {} : r);
      expect(await verdict()).toBe(over.body ? "unchecked" : "private"); // the text names the domain, so the search stops it first
    }
    g.msgs = [withFile({ from: "x@corp.example", subject: "NO AI" })];
    expect(await verdict("no-ai-domain corp.example")).toBe("private");
    g.msgs = [withFile({ from: "x@corp.example", body: REPLY_LINES[0]! })];
    expect(await verdict("no-ai-domain corp.example")).not.toBe("clear");
  });

  test("NO AI or the reply line where a hidden header could name the company: not checked", async () => {
    for (const over of [{ subject: "NO AI" }, { body: REPLY_LINES[0]! }]) {
      g.msgs = [withFile(over)];
      expect(await verdict("no-ai-domain corp.example")).toBe("unchecked");
    }
  });

  test("a form the search cannot match counts as not checked, until that is proved", async () => {
    g.msgs = [withFile({ more: { "Delivered-To": "boss+x@example.com" } })];
    expect(await verdict()).toBe("unchecked");
    g.mcp.findsForms = true;
    expect(await verdict()).toBe("private");
    g.msgs = [withFile()];
    expect(await verdict("no.such.person.example@gmail.com")).toBe("unchecked");
    const proved = { ...PROVED, plus: PLACES, dots: PLACES, domain: [] };
    for (const missing of ["plain", "plus", "dots"]) {
      expect([missing, await verdict("no.such.person.example@gmail.com", "t", open("no.such.person.example@gmail.com", { finds: { ...proved, domain: PLACES, [missing]: [] } }))]).toEqual([missing, "unchecked"]);
    }
    expect(await verdict("no.such.person.example@gmail.com", "t", open("no.such.person.example@gmail.com", { finds: proved }))).toBe("clear");
  });

  test("a cut-off address is asked about only for mail received before it", async () => {
    g.msgs = [withFile({ more: { "Delivered-To": BOSS } })];
    expect(await verdict(`${BOSS} before 2026-12-20T13:00:00Z`)).toBe("private");
    expect(await verdict(`${BOSS} before 2026-12-20T11:00:00Z`)).toBe("clear");
    g.msgs[0]!.date = null; // received at an unknown time: counts as earlier
    expect(await verdict(`${BOSS} before 2026-12-20T11:00:00Z`)).toBe("private");
  });

  test("omitted content, a page without end and an error: not checked", async () => {
    g.msgs = [withFile()];
    const answers: Array<(r: Record<string, unknown>) => unknown> = [
      (r) => ({ ...r, omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: 1 }] } }),
      (r) => ({ ...r, nextPageToken: "more" }),
      () => new Response("", { status: 400 }),
    ];
    for (const change of answers) {
      g.mcp.change = (tool, a, r) => (tool === "search_threads" && a.query.includes(BOSS) ? change(r) : r);
      expect(await verdict()).toBe("unchecked");
    }
  });

  test("a hit on a later page counts", async () => {
    g.msgs = [withFile({ more: { "Delivered-To": BOSS } })];
    for (let i = 0; i < 60; i++) g.msgs.unshift({ id: `x${i}`, thread: `x${i}`, body: BOSS });
    expect(await verdict()).toBe("private");
  });

  test("a message that starts its thread but is a reply: what it answers is hidden, so not checked", async () => {
    g.msgs = [withFile({ subject: "Re: Lunch" })];
    expect(await verdict()).toBe("unchecked");
    g.msgs = [{ id: "a" }, withFile()]; // nor when it is not the first: it could also answer another conversation
    expect(await verdict()).toBe("unchecked");
  });

  test("a reply to a message with attachments asks about that one's hidden headers too", async () => {
    g.msgs = [{ id: "a", refs: "<f@mail.example.net>" }, withFile({ thread: "o", more: { "Delivered-To": BOSS } })];
    expect(await verdict()).toBe("private");
  });

  test("text that Google announced but did not send: not checked", async () => {
    g.msgs = [withFile()];
    g.mcp.change = (_t, a, r) => (a.messageFormat === "FULL_CONTENT" ? { ...r, plaintextBody: undefined } : r);
    expect(await verdict()).toBe("unchecked");
  });

  test("one search serves all threads of the same days", async () => {
    g.msgs = Array.from({ length: 5 }, (_, i) => withFile({ id: `f${i}`, thread: `t${i}` }));
    const mailbox = open();
    const s = await screenThreads(mailbox.source, g.msgs.map((m) => ({ id: m.id, threadId: m.thread })), parsePrivateAddresses(BOSS));
    expect([s.private.size, s.unchecked.size]).toEqual([0, 0]);
    expect(asked("search_threads")).toBe(3); // the control, the addresses, their domain
  });
});

describe("speed and limits", () => {
  test("a ten-message thread needs one search for all its reply links, and a second look asks only whether it changed", async () => {
    g.msgs = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, refs: Array.from({ length: i }, (_x, j) => `<m${j}@mail.example.net>`).join(" ") }));
    const mailbox = open();
    expect(await verdict(BOSS, "t", mailbox)).toBe("clear");
    expect([asked("search_threads"), asked("get_message"), asked("list_drafts"), units]).toEqual([1, 10, 2, 42]);
    await mailbox.getMessage("m3");
    expect(units).toBe(42);
    expect(await verdict(BOSS, "t", mailbox)).toBe("clear");
    expect(units).toBe(53);
  });

  test("the day's count is shared by all programs, starts anew each Pacific day and stops before Google does", () => {
    const usage = join(dir, "usage");
    const evening = new Date("2026-12-28T07:59:00Z"); // 23:59 on the 27th in California
    const a = new DayCount("home", evening, usage);
    a.add(10);
    new DayCount("home", evening, usage).add(DAY_STOP - 10);
    expect(a.used).toBe(DAY_STOP);
    expect(() => a.add(1)).toThrow(RunStoppedError);
    expect(() => a.add(1)).toThrow("midnight Pacific time");
    new DayCount("other", evening, usage).add(1);
    expect(new DayCount("home", new Date("2026-12-28T08:01:00Z"), usage).used).toBe(0);
    expect(readdirSync(usage)).toEqual(["other.2026-12-27"]);
  });

  test("a used-up day ends the run in its own words instead of hiding threads", async () => {
    g.msgs = [{ id: "a" }];
    const stop = { add: () => { throw new RunStoppedError("Stopped: made-up"); } };
    const mailbox = new McpMailbox({ client: new McpClient({ token: async () => "x", day: stop, fetch: toFake }), list: parsePrivateAddresses(BOSS) });
    await expect(verdict(BOSS, "t", mailbox)).rejects.toThrow("Stopped: made-up");
    await expect(assertMessageNotPrivate(mailbox.source, "a", parsePrivateAddresses(BOSS))).rejects.toThrow("Stopped: made-up");
    expect(g.requests).toEqual([]);
  });

  test("the minute's limit makes later calls wait, in order", async () => {
    let clock = 0;
    const slept: number[] = [];
    const limit = new MinuteLimit(() => clock, async (ms) => void (slept.push(ms), (clock += ms)));
    await Promise.all(Array.from({ length: 19 }, () => limit.spend(700)));
    expect(slept).toEqual([60_001]);
  });

  test("a call carries the headers Google asks for, and an error repeats neither the token nor Google's words", async () => {
    const seen: Headers[] = [];
    const call = (answer: Response) =>
      new McpClient({ token: async () => "made-up-token", day: { add: () => {} }, fetch: (async (_u: string, init: RequestInit) => (seen.push(new Headers(init.headers)), answer)) as unknown as typeof fetch })
        .call("get_thread", { threadId: "t" })
        .catch((e: Error) => e);
    const answers = [
      new Response("secret words", { status: 401 }),
      Response.json({ id: 1, result: { isError: true, content: [{ type: "text", text: "secret words" }] } }),
      Response.json({ id: 1, error: { code: -32021, message: "secret words" } }),
      Response.json({ id: 1, result: { resultType: "input_required" } }),
      new Response("secret words"),
    ];
    for (const a of answers) {
      const e = await call(a);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).not.toMatch(/secret|made-up-token/);
    }
    expect([seen[0]!.get("mcp-method"), seen[0]!.get("mcp-name"), seen[0]!.get("mcp-protocol-version")]).toEqual(["tools/call", "get_thread", "2026-07-28"]);
  });

  test("answers also come as server-sent events, or as text alone", async () => {
    expect(parseReply('event: message\ndata: {"id":2,\ndata: "x":1}\n\n', "text/event-stream", 2)).toEqual({ id: 2, x: 1 });
    const client = new McpClient({ token: async () => "x", day: { add: () => {} }, fetch: (async () => Response.json({ id: 1, result: { content: [{ type: "text", text: '{"ok":1}' }] } })) as unknown as typeof fetch });
    expect(await client.call("list_labels", {})).toEqual({ ok: 1 });
  });

  test("no tool that sends, deletes or relabels can be named", () => {
    expect(Object.keys(TOOLS).filter((t) => /send|trash|spam|reply|forward|label_|filter/.test(t as Tool))).toEqual([]);
  });
});

describe("the raw message reader", () => {
  const read = (s: string) => readMime(Buffer.from(s, "latin1").toString("base64url"));
  test("unfolds headers and reads every text, an attached message included", () => {
    const m = read(`From: a@b.example\r\nSubject: =?UTF-8?Q?N?=\r\n =?UTF-8?Q?O_AI?=\r\nContent-Type: multipart/mixed; boundary="x"\r\n\r\n--x\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 bo=\r\nss\r\n--x\r\nContent-Type: message/rfc822\r\n\r\nFrom: ${BOSS}\r\n\r\ninner\r\n--x\r\nContent-Type: application/pdf; name=p.pdf\r\n\r\n%\r\n--x--`);
    expect(headerOf(m.headers, "subject")).toBe("=?UTF-8?Q?N?==?UTF-8?Q?O_AI?=");
    expect(m.texts.map((t) => t.text)).toEqual(["Café boss", "inner", `From: ${BOSS}`]);
    expect(m.files.map((f) => f.filename)).toEqual(["p.pdf"]);
  });
  test("does not guess", () => {
    for (const bad of ["", "Content-Type: text/plain; charset=made-up\r\nFrom: a@b.example\r\n\r\nx", "From: a@b.example\r\nContent-Transfer-Encoding: uuencode\r\n\r\nx", "From: a@b.example\r\nContent-Type: multipart/mixed\r\n\r\nx", "no header here"]) {
      expect(() => read(bad)).toThrow(IncompleteAnswerError);
    }
  });
});
