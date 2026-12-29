// Google hides what a mail with a file answers. When such a mail comes under a new subject from somebody who also stands in a
// conversation that a visible-address line closes, it stays closed (google-mcp only). Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/file-sender.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { forReader, parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { VerdictStore } from "./gmail-cli/lib/verdict-store.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();
setDefaultTimeout(30_000);
const HOUR = 3_600_000;
const AT = Date.now() - 48 * HOUR;
const [DESK, LEGAL, ME] = ["desk@example.com", "legal@example.com", "me@example.net"];
const g = startFakeGmail({ subject: "Lunch", date: AT });
const dir = mkdtempSync(join(tmpdir(), "file-sender-"));
const verdicts = join(dir, "verdicts");
beforeEach(() => {
  g.reset();
  rmSync(verdicts, { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const pdf = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
const VISIBLE = `visible-address ${DESK}`;
interface Setting {
  lines?: string[];
  own?: string[] | undefined;
  reads?: string[];
  warn?: (line: string) => void;
}
let searches: string[] = [];
/** What each of these conversations is, in one run. */
const run = async (threads: string[], o: Setting = {}): Promise<string> => {
  const own = "own" in o ? o.own : [ME];
  const list = { ...forReader(parsePrivateAddresses((o.lines ?? [VISIBLE]).join("\n")), o.reads)!, ...(own ? { own } : {}) };
  searches = [];
  const client = new McpClient({
    token: async () => "made-up",
    day: { add: () => {} },
    minute: { spend: async () => {} } as never,
    fetch: ((_u: string, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body));
      if (params.name === "search_threads" && !params.arguments.pageToken) searches.push(params.arguments.query);
      return fetch(`${g.base}/mcp/v1`, init);
    }) as typeof fetch,
  });
  const mailbox = new McpMailbox({ kind: "personal", client, list, reads: o.reads, warn: o.warn, store: new VerdictStore(o.reads ? "reader" : "home", list, undefined, verdicts) });
  await mailbox.listMessages({ q: "x" }); // as a list does, which then uses what an earlier run closed
  const s = await screenThreads(mailbox.source, threads.map((threadId) => ({ threadId })), list);
  return threads.map((t) => (s.private.has(t) || s.hidden.has(t) ? "closed" : s.unchecked.has(t) ? "unchecked" : "open")).join(" ");
};
/** The same twice: the second run uses what the first one stored. */
const says = async (threads: string[], o: Setting = {}) => {
  const first = await run(threads, o);
  expect(await run(threads, o)).toBe(first);
  return first;
};
const mail = (id: string, thread: string, over: Partial<Msg> = {}): Msg => ({ id, thread, from: "Ann <ann@example.net>", to: ME, body: `Words of ${id}.`, ...over });
/** Ann once wrote to the desk. */
const CASE = mail("d", "D", { to: DESK, date: AT - HOUR });

describe("mail with a file from somebody in a closed conversation", () => {
  test("stays closed under a new subject; without a file its links are read, and it is judged as ever", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mail("o", "O"), mail("b", "B", { from: "bob@example.net", files: pdf })];
    expect(await says(["F", "O", "B"])).toBe("closed open open");
    g.msgs = g.msgs.slice(1);
    rmSync(verdicts, { recursive: true, force: true });
    expect(await says(["F", "O", "B"])).toBe("open open open");
  });
  test.each([
    ["who got mail from the address", { from: DESK, to: "ann@example.net" }],
    ["in a copy", { from: DESK, to: "x@example.net", cc: "Ann <ann@example.net>" }],
    ["who only named it in the text", { to: "x@example.net", body: `Please ask ${DESK}.` }],
    ["with other capitals", { from: "ANN@Example.net", to: DESK }],
  ] as Array<[string, Partial<Msg>]>)("a sender %s", async (_name, over) => {
    g.msgs = [{ ...CASE, ...over }, mail("f", "F", { files: pdf })];
    expect(await says(["F"])).toBe("closed");
  });
  test("one search for all senders of a run, none without mail with a file, and none without a visible-address line", async () => {
    g.msgs = [CASE, ...Array.from({ length: 12 }, (_, i) => mail(`f${i}`, `F${i}`, { from: `p${i % 6}@example.net`, files: pdf })), mail("f", "F", { files: pdf })];
    const threads = [...Array.from({ length: 12 }, (_, i) => `F${i}`), "F"];
    for (let i = 0; i < 2; i++) {
      expect(await run(threads)).toBe(`${"open ".repeat(12)}closed`);
      expect(searches.filter((q) => q.includes("from:"))).toHaveLength(1);
    }
    g.msgs = [CASE, mail("o", "O")];
    expect([await run(["O"]), searches]).toEqual(["open", ["x"]]);
    g.msgs = [CASE, mail("f", "F", { files: pdf })];
    expect([await run(["F"], { lines: ["boss@example.com before 2020-01-01T00:00:00Z"] }), searches]).toEqual(["open", ["x"]]);
  });
  describe("a long conversation, of which Google names only five messages", () => {
    const talk = (...last: Array<Partial<Msg>>) => [...Array.from({ length: 6 }, (_, i) => mail(`d${i}`, "D", { from: "x@example.net", to: "y@example.net", date: AT - 9 * HOUR + i })), ...last.map((over, i) => mail(`e${i}`, "D", { date: AT - HOUR + i, ...over }))];
    const files = ["ann", "bob", "cat"].map((who) => mail(who, who.toUpperCase(), { from: `${who}@example.net`, files: pdf }));
    test("closes the mail of those who stand in it, and of nobody else in the same run", async () => {
      g.msgs = [...talk({ to: DESK }), ...files];
      expect(await says(["ANN", "BOB", "CAT"])).toBe("closed open open");
      expect(searches.length).toBeLessThanOrEqual(1 + 4);
    });
    test("also when somebody else of the run is named among the five", async () => {
      g.msgs = [mail("d", "D", { from: "bob@example.net", to: DESK, date: AT - 10 * HOUR }), ...talk({ to: DESK }), ...files];
      expect(await says(["ANN", "BOB", "CAT"])).toBe("closed closed open");
      g.msgs = [...talk({ to: DESK }, { from: "bob@example.net", to: DESK }), ...files];
      rmSync(verdicts, { recursive: true, force: true });
      expect(await says(["ANN", "BOB", "CAT"])).toBe("closed closed open");
    });
    test("for a reader it is its mail only when the address is seen beside the sender", async () => {
      g.msgs = [...talk({ to: DESK }), ...files];
      expect(await says(["ANN", "BOB"], { reads: [DESK] })).toBe("unchecked unchecked");
    });
  });
  test("a sender with more conversations than a search gives is closed, not unchecked", async () => {
    g.msgs = [...Array.from({ length: 230 }, (_, i) => mail(`d${i}`, `D${i}`, { to: DESK })), mail("f", "F", { files: pdf }), mail("b", "B", { from: "bob@example.net", files: pdf })];
    expect(await run(["F", "B"])).toBe("closed open");
  });
  test("a stored verdict does not outlive the sender's first mail to the address", async () => {
    g.msgs = [mail("f", "F", { files: pdf })];
    expect(await says(["F"])).toBe("open");
    g.msgs.push(CASE);
    expect(await says(["F"])).toBe("closed");
  });
  test("a conversation that answers such mail is closed too", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mail("a", "A", { from: "bob@example.net", refs: "<f@mail.example.net>" })];
    g.mcp.change = undefined as never;
    expect(await says(["A"])).toBe("closed");
  });
  test("a search that fails, or does not come to an end, leaves it unchecked", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf })];
    const broken = (answer: unknown) => void (g.mcp.change = (tool, a) => (tool === "search_threads" && String(a.query).includes("from:") ? answer : undefined));
    broken(new Response("", { status: 400 }));
    expect(await run(["F"])).toBe("unchecked");
    broken({ nextPageToken: "1" });
    expect(await run(["F"])).toBe("unchecked");
    broken({ threads: [], omittedContent: {} });
    expect(await run(["F"])).toBe("unchecked");
  });
  test("a sender that cannot be searched for leaves it unchecked", async () => {
    g.msgs = [CASE, mail("f", "F", { from: '"a) OR (b"@example.net', files: pdf })];
    expect(await run(["F"])).toBe("unchecked");
    expect(searches.filter((q) => q.includes("OR (b"))).toEqual([]);
  });
});

describe("the owner's own addresses", () => {
  const mine = (over: Partial<Msg> = {}) => mail("m", "M", { from: `Me <${ME}>`, to: "bob@example.net", files: pdf, ...over });
  test("are no such sender, although they stand in every conversation: the recipients count instead", async () => {
    g.msgs = [CASE, mail("d2", "D", { from: ME, to: `ann@example.net, ${DESK}` }), mine()];
    expect(await says(["M"])).toBe("open");
    for (const over of [{ to: "ann@example.net" }, { cc: "Ann <ann@example.net>" }, { to: `${ME}, ann@example.net` }]) {
      g.msgs = [CASE, mine(over)];
      rmSync(verdicts, { recursive: true, force: true });
      expect([over, await says(["M"])]).toEqual([over, "closed"]);
    }
    g.msgs = [CASE, mail("d2", "D", { from: ME, to: DESK }), mine({ to: ME })];
    rmSync(verdicts, { recursive: true, force: true });
    expect(await says(["M"])).toBe("open");
    // A plus form of an own address is the owner's too.
    g.msgs = [CASE, mail("d3", "D", { from: "me+x@example.net", to: DESK }), mine({ from: "me+x@example.net" })];
    expect(await says(["M"])).toBe("open");
  });
  test("when they are not named the check is not done, the output says so once, and nothing is closed for it", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mine()];
    const said: string[] = [];
    expect(await run(["F", "M"], { own: undefined, warn: (l) => void said.push(l) })).toBe("open open");
    expect(searches).toEqual(["x"]);
    expect(said.every((l) => l.includes("own_addresses"))).toBe(true);
    expect(said.length).toBeGreaterThan(0);
    said.length = 0;
    g.msgs = [CASE, mail("o", "O")];
    await run(["O"], { own: undefined, warn: (l) => void said.push(l) });
    expect(said).toEqual([]);
  });
});

describe("for a reader of the address", () => {
  const reader = { reads: [DESK] };
  test("such mail is its mail, and other mail with a file is not known to be", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mail("b", "B", { from: "bob@example.net", files: pdf })];
    expect(await says(["F", "B"], reader)).toBe("open unchecked");
    expect(await says(["F", "B"])).toBe("closed open");
  });
  test("not when the sender also stands beside the address of somebody else, in a header or in the text", async () => {
    const lines = [VISIBLE, `visible-address ${LEGAL}`];
    g.msgs = [CASE, mail("f", "F", { files: pdf })];
    expect(await says(["F"], { ...reader, lines })).toBe("open");
    g.msgs.push(mail("l", "L", { to: LEGAL }));
    rmSync(verdicts, { recursive: true, force: true });
    expect(await says(["F"], { ...reader, lines })).toBe("closed");
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mail("l", "L", { to: "x@example.net", body: `Ask ${LEGAL}.` })];
    rmSync(verdicts, { recursive: true, force: true });
    expect(await says(["F"], { ...reader, lines })).toBe("closed");
  });
  test("without the owner's own addresses nothing is taken for its mail", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf })];
    expect(await says(["F"], { ...reader, own: undefined })).toBe("unchecked");
  });
});

describe("the setting, with the real programs", () => {
  const tools = join(dir, ".claude", "tools");
  mkdirSync(tools, { recursive: true });
  const more = join(dir, "more.json");
  const program = async (routes: object, env: Record<string, string> = {}) => {
    writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify(routes));
    writeFileSync(join(tools, "gmail-private-addresses.txt"), `${VISIBLE}\n`);
    rmSync(join(tools, "gmail-mcp-verdicts"), { recursive: true, force: true });
    const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), join(import.meta.dir, "gmail-cli/cli.ts"), "search", "x", "--json"], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, shown: stdout ? JSON.parse(stdout).map((m: { id: string }) => m.id).sort().join(" ") : "", lines: stderr.split("\n").filter((l) => l.includes("own_addresses")).length };
  };
  const home = (over: object) => ({ home: { route: "google-mcp", mailbox: "personal", ...over } });
  test("closes the mail, says once when it is missing, and is refused in any other form", async () => {
    g.msgs = [CASE, mail("f", "F", { files: pdf }), mail("m", "M", { from: ME, to: "bob@example.net", files: pdf }), mail("o", "O")];
    expect(await program(home({ own_addresses: [ME] }))).toEqual({ code: 0, shown: "m o", lines: 0 });
    expect(await program(home({}))).toEqual({ code: 0, shown: "f m o", lines: 1 });
    for (const own of [[], ["me"], ME, [ME, 5], [`Me <${ME}>`]]) expect([own, (await program(home({ own_addresses: own }))).code]).toEqual([own, 1]);
    expect((await program({ home: { route: "direct", own_addresses: [ME] } })).code).toBe(1);
    // The owner's file says which addresses are the owner's: a file that a variable names cannot add a stranger.
    writeFileSync(more, JSON.stringify(home({ own_addresses: [ME, "ann@example.net"] })));
    expect((await program(home({ own_addresses: [ME] }), { GMAIL_ROUTES_FILE: more })).shown).toBe("m o");
  });
});
