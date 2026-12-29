// Google's Gmail MCP server as a second route: the check, messages with attachments, and the limits, against
// a fake server on localhost with made-up mail. The real programs are started in google-mcp-programs.test.ts.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DayCount, dayStop, McpClient, MinuteLimit, TOOLS, parseReply, type Tool } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { accessToken } from "./gmail-draft.ts";
import { headerOf, readMime } from "./gmail-cli/lib/mime.ts";
import { IncompleteAnswerError, REPLY_LINES, RunStoppedError, UncheckedThreadError, assertMessageNotPrivate, parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, RouteConfigError, anySpecialAccount, routeOf } from "./gmail-cli/lib/route.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();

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
const open = (lines = BOSS) => {
  units = 0;
  const client = new McpClient({ token: async () => "made-up", day: { add: (n) => void (units += n) }, minute: limitWithoutWaiting(), fetch: toFake });
  return new McpMailbox({ kind: "personal", client, list: parsePrivateAddresses(lines) });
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
    expect(anySpecialAccount()).toBe(true);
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
    "drafts with omitted content": () => (g.drafts.push({ id: "r1", msg: { id: "d", from: "me@example.net" } }), (g.mcp.change = (tool, _a, r) => (tool === "list_drafts" ? { ...r, omittedContent: {} } : r))),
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

describe("messages with attachments: new ones are shown, older ones stay hidden", () => {
  // The owner's kind of list: one address with a cut-off, one company domain.
  const CUT = Date.parse("2026-12-01T00:00:00Z");
  const OWNER = `${BOSS} before 2026-12-01T00:00:00Z\nno-ai-domain corp.example`;
  const day = 86_400_000;
  const pdf = (over: Partial<Msg> = {}) => withFile({ date: CUT + 9 * day, ...over });

  test("a thread that is all newer than the cut-off is shown, Re: included, and no file is fetched", async () => {
    g.msgs = [{ id: "a", date: CUT + day }, pdf({ subject: "Re: Lunch", more: { References: "<gone@mail.example.net>" } }), { id: "b", date: CUT + 10 * day }];
    const mailbox = open(OWNER);
    expect(await verdict(OWNER, "t", mailbox)).toBe("clear");
    expect(JSON.stringify(await mailbox.getMessage("f"))).toContain("plan.pdf");
    expect(asked("search_threads")).toBe(0);
    expect(g.requests.filter((r) => /attachment/i.test(r))).toEqual([]);
    g.msgs = [pdf()];
    expect(await verdict(OWNER)).toBe("clear");
  });

  test("one older message hides the thread, whichever it is", async () => {
    g.msgs = [pdf({ date: CUT - day })];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [{ id: "a", date: CUT - day }, pdf()];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf(), { id: "b", date: CUT - day }];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [{ id: "a", date: CUT - day }]; // without a file: as ever
    expect(await verdict(OWNER)).toBe("clear");
  });

  test("the boundary second itself is not later", async () => {
    for (const [ms, want] of [[-1, "unchecked"], [0, "unchecked"], [999, "unchecked"], [1000, "clear"]] as const) {
      g.msgs = [pdf({ date: CUT + ms })];
      expect([ms, await verdict(OWNER)]).toEqual([ms, want]);
    }
  });

  test("the latest of several cut-offs counts", async () => {
    g.msgs = [pdf()];
    for (const [second, want] of [["2026-12-05T00:00:00Z", "clear"], ["2026-12-15T00:00:00Z", "unchecked"]]) {
      expect(await verdict(`old@example.com before ${second}\n${OWNER}`)).toBe(want!);
    }
  });

  test("a missing or unreadable date hides it", async () => {
    g.msgs = [{ id: "a", date: null }, pdf()];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf({ date: null })];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf()];
    for (const internalDate of ["", "soon", "1e15", 0]) {
      g.mcp.change = (tool, _a, r) => (tool === "get_thread" ? { ...r, messages: r.messages.map((m: object) => ({ ...m, internalDate })) } : tool === "get_message" ? { ...r, internalDate } : r);
      expect([internalDate, await verdict(OWNER)]).toEqual([internalDate, "unchecked"]);
    }
  });

  test("a draft without a file is read whole, so it does not hide a new attachment beside it", async () => {
    g.msgs = [pdf()];
    const draft = (over: Partial<Msg> = {}) => (g.drafts = [{ id: "r1", msg: { id: "d", from: "me@example.net", ...over } }]);
    for (const [over, want] of [
      [{}, "clear"],
      [{ refs: "<f@mail.example.net>" }, "clear"], // it names the message with the attachment
      [{ cc: BOSS }, "private"], // a draft has no received time, so the address counts as before its cut-off
      [{ more: { "Reply-To": BOSS } }, "private"],
      [{ to: "x@corp.example", subject: "NO AI" }, "private"],
      [{ files: [file] }, "unchecked"],
    ] as Array<[Partial<Msg>, string]>) {
      draft(over);
      expect([over, await verdict(OWNER)]).toEqual([over, want]);
    }
    draft();
    g.msgs = [pdf({ date: CUT - day })]; // the received mail is judged by its time as before
    expect(await verdict(OWNER)).toBe("unchecked");
  });

  test("an address without a cut-off hides every one", async () => {
    g.msgs = [pdf()];
    for (const lines of [BOSS, `${BOSS}\n${OWNER.replace("boss", "old")}`]) expect(await verdict(lines)).toBe("unchecked");
  });

  test("with a company domain alone there is no cut-off to pass", async () => {
    g.msgs = [pdf({ date: CUT - 900 * day })];
    expect(await verdict("no-ai-domain corp.example")).toBe("clear");
    g.msgs = [pdf({ date: null })]; // on purpose: there is nothing to compare a date with
    expect(await verdict("no-ai-domain corp.example")).toBe("clear");
  });

  test("what is visible goes through our own rules", async () => {
    const corp = "Ann <ann@corp.example>";
    for (const [over, want] of [[{ from: corp, subject: "NO AI: plan" }, "private"], [{ cc: "x@corp.example", subject: "Re: no-ai" }, "private"], [{ from: corp }, "clear"]] as const) {
      g.msgs = [pdf(over)];
      expect(await verdict(OWNER)).toBe(want);
    }
    g.msgs = [{ id: "a", date: CUT + day }, pdf(), { id: "b", date: CUT + day, from: corp, subject: "NO AI" }];
    expect(await verdict(OWNER)).toBe("private");
  });

  test("NO AI or the reply line, while a header that Google hides could name the company: not shown", async () => {
    g.msgs = [pdf({ subject: "NO AI" })];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf({ body: `> ${REPLY_LINES[0]}` })];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf(), { id: "b", date: CUT + 10 * day, body: `> ${REPLY_LINES[0]}` }];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [{ id: "b", date: CUT + 10 * day, body: `> ${REPLY_LINES[0]}` }]; // every header is known here
    expect(await verdict(OWNER)).toBe("clear");
    g.msgs = [pdf(), { id: "b", date: CUT + 10 * day, subject: "NO AI" }]; // and of this message, which names no company
    expect(await verdict(OWNER)).toBe("clear");
    g.msgs = [pdf({ subject: "NO AI", body: `> ${REPLY_LINES[0]}` })]; // no company is listed
    expect(await verdict(OWNER.split("\n")[0])).toBe("clear");
    // Written with entities and other spaces, as a browser shows them.
    for (const over of [{ subject: "NO&nbsp;AI" }, { subject: "NO\u2003AI" }, { body: REPLY_LINES[0]!.replace("NO AI", "NO&#32;AI") }]) {
      g.msgs = [pdf(over)];
      expect([over, await verdict(OWNER)]).toEqual([over, "unchecked"]);
    }
  });

  test("the reply links that are known are followed, also to a conversation with older attachments", async () => {
    const answer = { id: "a", date: CUT + 10 * day, refs: "<p@mail.example.net>" };
    g.msgs = [pdf(), answer, { id: "p", thread: "o", from: BOSS, date: CUT - day }];
    expect(await verdict(OWNER)).toBe("private");
    g.msgs = [pdf(), answer, withFile({ id: "p", thread: "o", date: CUT - day })];
    expect(await verdict(OWNER)).toBe("unchecked");
    g.msgs = [pdf(), answer, withFile({ id: "p", thread: "o", date: CUT + day })];
    expect(await verdict(OWNER)).toBe("clear");
  });

  test("text that Google announced but did not send: not checked", async () => {
    g.msgs = [pdf()];
    g.mcp.change = (_t, a, r) => (a.messageFormat === "FULL_CONTENT" ? { ...r, plaintextBody: undefined } : r);
    expect(await verdict(OWNER)).toBe("unchecked");
  });
});

describe("speed and limits", () => {
  /** `size` messages, each naming all before it; `gone`: they also name one that the mailbox does not hold. */
  const talk = (thread: string, size: number, gone = false): Msg[] =>
    Array.from({ length: size }, (_, i) => ({ id: `${thread}-${i}`, thread, refs: [...(gone ? ["gone"] : []), ...Array.from({ length: i }, (_x, j) => `${thread}-${j}`)].map((id) => `<${id}@mail.example.net>`).join(" ") }));

  test("a ten-message conversation needs no search, and a second look asks only whether it changed", async () => {
    g.msgs = talk("t", 10);
    const mailbox = open();
    expect(await verdict(BOSS, "t", mailbox)).toBe("clear");
    expect([asked("search_threads"), asked("get_message"), asked("list_drafts"), units]).toEqual([0, 10, 0, 12]);
    await mailbox.getMessage("t-3");
    expect(units).toBe(12);
    expect(await verdict(BOSS, "t", mailbox)).toBe("clear");
    expect(units).toBe(13);
  });

  test("when its first message is not in the mailbox, one search answers for all ten", async () => {
    g.msgs = talk("t", 10, true);
    expect(await verdict()).toBe("clear");
    expect([asked("search_threads"), units]).toEqual([1, 22]);
  });

  test("a message read in another conversation is searched for all the same: a second copy can be private", async () => {
    g.msgs = [{ id: "a", refs: "<p@mail.example.net>" }, { id: "p", thread: "o" }, { id: "p2", thread: "o2", more: { "Message-ID": "<p@mail.example.net>" }, cc: BOSS }];
    const mailbox = open();
    expect(await verdict(BOSS, "o", mailbox)).toBe("clear");
    expect(await verdict(BOSS, "t", mailbox)).toBe("private");
  });

  test("the youngest answer is the one that the search has to know", async () => {
    g.msgs = talk("t", 3, true).map((m, i) => ({ ...m, date: AT + i * 60_000 }));
    g.mcp.indexed = (m) => m.id !== "t-2";
    expect(await verdict()).toBe("unchecked");
    g.mcp.indexed = (m) => m.id === "t-2";
    expect(await verdict()).toBe("clear");
  });

  test("a list of ten conversations of ten messages needs one search in all", async () => {
    g.msgs = Array.from({ length: 10 }, (_, i) => talk(`t${i}`, 10)).flat();
    const mailbox = open();
    const refs = await mailbox.listMessages({ q: "x", maxResults: 10 });
    const s = await screenThreads(mailbox.source, g.msgs.map((m) => ({ id: m.id, threadId: m.thread })), parsePrivateAddresses(BOSS));
    expect([refs.length, s.private.size, s.unchecked.size, asked("search_threads"), asked("get_message")]).toEqual([10, 0, 0, 1, 100]);
    // Two looks at each thread, and none at the drafts: the numbers say that there are none.
    expect([units, asked("list_drafts")]).toEqual([10 + 100 + 20, 0]);
  });

  test("the day's count is shared by all programs, starts anew each Pacific day and stops before Google does", () => {
    const usage = join(dir, "usage");
    const evening = () => new Date("2026-12-28T07:59:00Z"); // 23:59 on the 27th in California
    const a = new DayCount("home", evening, usage);
    a.add(10);
    new DayCount("home", evening, usage).add(dayStop() - 10);
    expect(a.used).toBe(dayStop());
    expect(() => a.add(1)).toThrow(RunStoppedError);
    expect(() => a.add(1)).toThrow("midnight Pacific time");
    for (const other of ["other", "home.1", "home.2026-12-01"]) new DayCount(other, evening, usage).add(1);
    expect(new DayCount("home", () => new Date("2026-12-28T08:01:00Z"), usage).used).toBe(0);
    expect(readdirSync(usage).sort()).toEqual(["home.1.2026-12-27", "home.2026-12-01.2026-12-27", "other.2026-12-27"]);
  });

  test("a run over midnight counts for the day of each request", () => {
    const usage = join(dir, "usage-night");
    let now = new Date("2026-12-28T07:59:00Z");
    const count = new DayCount("home", () => now, usage);
    count.add(dayStop());
    expect(() => count.add(1)).toThrow(RunStoppedError);
    now = new Date("2026-12-28T08:01:00Z");
    count.add(3);
    expect([count.used, readdirSync(usage).sort()]).toEqual([3, ["home.2026-12-27", "home.2026-12-28"]]);
  });

  test("a sign-in that Google does not answer ends", async () => {
    const [file, network] = [Bun.file, globalThis.fetch];
    const signIn = { client_id: "made-up", client_secret: "made-up", refresh_token: "made-up" };
    try {
      Object.assign(Bun, { file: () => ({ json: () => Promise.resolve(signIn) }) });
      globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
      const ended = await Promise.race([accessToken("home", 20).then(() => "", (e: Error) => e.message), Bun.sleep(1000).then(() => "still waiting")]);
      expect(ended).toContain("no answer");
    } finally {
      Object.assign(Bun, { file });
      globalThis.fetch = network;
    }
  });

  test("a used-up day ends the run in its own words instead of hiding threads", async () => {
    g.msgs = [{ id: "a" }];
    const stop = { add: () => { throw new RunStoppedError("Stopped: made-up"); } };
    const mailbox = new McpMailbox({ kind: "personal", client: new McpClient({ token: async () => "x", day: stop, fetch: toFake }), list: parsePrivateAddresses(BOSS) });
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
