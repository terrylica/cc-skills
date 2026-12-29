// Google's MCP route asks little: what it saves, and that it never shows what a full check would hide. Each case runs
// the same list twice, changes the mailbox in between, and compares the second run with a full check.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-saving.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exportEmails, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { DayCount, McpClient, dayStop } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { PRIVATE_ADDRESSES_ENV, PrivateMessageError, loadPrivateAddresses } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, RouteConfigError, dayLimitOf, routeOf } from "./gmail-cli/lib/route.ts";
import { RULES_VERSION, RULE_FILES } from "./gmail-cli/lib/rules-version.ts";
import { KEEP_DAYS, VerdictStore } from "./gmail-cli/lib/verdict-store.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const QUIET = "quiet@example.com";
const BEFORE_CUT = NOW - 40 * DAY;
const g = startFakeGmail({ subject: "Lunch", date: NOW - DAY });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-saving-"));
const folder = join(dir, "verdicts");
const env = { list: process.env[PRIVATE_ADDRESSES_ENV], routes: process.env[ROUTES_ENV] };
const lines = (text: string) => writeFileSync(join(dir, "list.txt"), text);
beforeEach(() => {
  g.reset();
  rmSync(folder, { recursive: true, force: true });
  process.env[PRIVATE_ADDRESSES_ENV] = join(dir, "list.txt");
  lines(`${QUIET} before ${new Date(NOW - 30 * DAY).toISOString()}\nno-ai-domain corp.example\n`);
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of [[PRIVATE_ADDRESSES_ENV, env.list], [ROUTES_ENV, env.routes]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

/** A run of its own: a new mailbox, as each program has it. */
async function run<T>(what: (client: ReturnType<McpMailbox["client"]>) => Promise<T>, o: { store?: boolean; now?: () => number } = {}) {
  let counted = 0;
  let units = 0;
  const client = new McpClient({
    token: async () => "made-up",
    day: { add: (n) => void (counted += n) },
    minute: { spend: async (n: number) => void (units += n) } as never,
    fetch: ((_u: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch,
  });
  const list = loadPrivateAddresses()!;
  const mailbox = new McpMailbox({ client, list, store: o.store === false ? undefined : new VerdictStore("home", list, o.now, folder) });
  g.forget();
  const out = await what(mailbox.client());
  return { out, counted, units, asked: g.requests.map((r) => r.replace("mcp ", "")) };
}
const left = { withheld: 0, unchecked: 0, hidden: 0 };
const search = (maxResults = 50) => (client: ReturnType<McpMailbox["client"]>) =>
  searchEmails(client, { query: "x", maxResults, onWithheld: (withheld, unchecked, hidden) => void Object.assign(left, { withheld, unchecked, hidden }) });
const ids = (mail: Array<{ id: string }>) => mail.map((m) => m.id).sort().join(" ");

/** `n` conversations of `size` messages; the first `gone` of them answer a mail that the mailbox does not hold. */
const talks = (n: number, size: number, gone = 0, name = "c"): Msg[] =>
  Array.from({ length: n }, (_, i) =>
    Array.from({ length: size }, (_x, j): Msg => ({
      id: `${name}${i}m${j}`,
      thread: `${name}${i}`,
      subject: `Subject ${name}${i}`,
      body: `Text ${i} ${j}`,
      date: NOW - 5 * DAY + i * 60_000 + j * 1000,
      refs: [...(i < gone ? [`gone-${name}${i}`] : []), ...Array.from({ length: j }, (_y, k) => `${name}${i}m${k}`)].map((id) => `<${id}@mail.example.net>`).join(" "),
    })),
  ).flat();
const privateDraftIn = (thread: string) => void g.drafts.push({ id: "r1", msg: { id: "d1", thread, from: "me@example.net", to: QUIET } });
const file = { filename: "a.pdf", type: "application/pdf", content: "%PDF" };

describe("a second run shows what a full check would show, after", () => {
  const drop = (id: string) => void (g.msgs = g.msgs.filter((m) => m.id !== id));
  const privateMail = (over: Partial<Msg>): Msg => ({ id: "p", from: QUIET, date: BEFORE_CUT, ...over });
  const privateDraft = () => privateDraftIn("c0");
  const linked = () => [...talks(1, 3).map((m) => ({ ...m, refs: "<par@mail.example.net>" })), { id: "par", thread: "other", date: NOW - 6 * DAY }];
  const cases: Array<[name: string, mail: () => Msg[], change: () => void, shown: string]> = [
    ["nothing", () => talks(1, 3, 1), () => {}, "c0m0 c0m1 c0m2"],
    ["a private mail joins the conversation", () => talks(1, 3, 1), () => void g.msgs.push(privateMail({ thread: "c0" })), ""],
    ["the missing parent arrives late, private, in another conversation", () => talks(1, 3, 1), () => void g.msgs.push(privateMail({ id: "gone-c0", thread: "z" })), ""],
    ["the same, below the four other conversations of the list", () => talks(5, 2, 5), () => void g.msgs.push(privateMail({ id: "gone-c3", thread: "z" })), "c0m0 c0m1 c1m0 c1m1 c2m0 c2m1 c4m0 c4m1"],
    ["the missing parent arrives late and is an ordinary mail", () => talks(2, 2, 2), () => void g.msgs.push({ id: "gone-c0", thread: "z" }), "c0m0 c0m1 c1m0 c1m1 gone-c0"],
    ["the conversation of the parent turns private", linked, () => void g.msgs.push(privateMail({ thread: "other" })), ""],
    ["a draft to a private address is added", () => talks(1, 3, 1), privateDraft, ""],
    ["a mail is deleted and a private one put in", () => talks(1, 3, 1), () => (drop("c0m2"), void g.msgs.push(privateMail({ thread: "c0" }))), ""],
    ["the same in a conversation of nine", () => talks(1, 9, 1), () => (drop("c0m7"), void g.msgs.push(privateMail({ thread: "c0" }))), ""],
    ["the same, private by a header that the list does not show", () => talks(1, 3, 1), () => (drop("c0m2"), void g.msgs.push({ id: "p", thread: "c0", date: BEFORE_CUT, more: { "Delivered-To": QUIET } })), ""],
    ["the same in one of nine, where the list does not name it", () => talks(1, 9, 1), () => (drop("c0m7"), void g.msgs.push({ id: "p", thread: "c0", date: BEFORE_CUT, more: { "Delivered-To": QUIET } })), ""],
    ["the missing parent arrives late with a file, from before the cut-off", () => talks(2, 2, 1), () => void g.msgs.push({ id: "gone-c0", thread: "z", date: BEFORE_CUT, files: [file] }), "c1m0 c1m1"],
    ["a mail is deleted and a private draft put in, in one of nine", () => talks(1, 9, 1), () => (drop("c0m7"), privateDraft()), ""],
    ["the store is lost", () => talks(1, 3, 1), () => rmSync(folder, { recursive: true, force: true }), "c0m0 c0m1 c0m2"],
    ["Google holds a message back", () => talks(1, 3, 1), () => void (g.mcp.heldBack = ["c0m1"]), ""],
    ["the search knows nothing any more", () => talks(1, 3, 1), () => void (g.mcp.indexed = () => false), ""],
  ];
  test.each(cases)("%s", async (_name, mail, change, shown) => {
    g.msgs = mail();
    const first = await run(search());
    expect(ids(first.out).length).toBeGreaterThan(0);
    change();
    const second = await run(search());
    const full = await run(search(), { store: false });
    expect([ids(second.out), ids(full.out)]).toEqual([shown, shown]);
    // And once more, now from what the second run stored.
    expect(ids((await run(search())).out)).toBe(shown);
  });
});

describe("one search for the links of several conversations", () => {
  /** Google's search, but it reads only some of the terms. */
  const reads = (keep: (terms: string[]) => string[]) =>
    void (g.mcp.change = (tool, a) => {
      if (tool !== "search_threads" || !/ OR /.test(a.query ?? "")) return;
      const names = keep(a.query.split(" OR ")).map((t) => t.slice("rfc822msgid:".length).split("@")[0]);
      const threads = [...new Set(g.msgs.filter((m) => names.includes(m.id)).map((m) => m.thread))];
      return { threads: threads.map((id) => ({ id, messages: g.msgs.filter((m) => m.thread === id).slice(0, 5).map((m) => ({ id: m.id })) })) };
    });
  test("dropped terms: each conversation whose control is not found is looked up alone, on the first run and on the next", async () => {
    const mail = [...talks(4, 2, 4), { id: "gone-c1", thread: "z", from: QUIET, date: BEFORE_CUT }];
    for (const [name, keep] of [["the first half", (t: string[]) => t.slice(0, t.length / 2)], ["the second half", (t: string[]) => t.slice(t.length / 2)], ["nothing", () => []], ["the first three", (t: string[]) => t.slice(0, 3)]] as const) {
      g.reset();
      rmSync(folder, { recursive: true, force: true });
      g.msgs = mail.slice(0, -1);
      reads(keep);
      expect([name, ids((await run(search())).out)]).toEqual([name, "c0m0 c0m1 c1m0 c1m1 c2m0 c2m1 c3m0 c3m1"]);
      g.msgs = mail;
      const again = ids((await run(search())).out);
      // The search that reads only the controls cannot tell that the parent is there now. Google reads every position (measured live).
      if (name !== "the second half") expect([name, again]).toEqual([name, "c0m0 c0m1 c2m0 c2m1 c3m0 c3m1"]);
    }
  });
  test("a private parent hides the conversation that answers it, and no other", async () => {
    g.msgs = [...talks(5, 2, 5), { id: "gone-c2", thread: "z", from: QUIET, date: BEFORE_CUT }];
    for (let i = 0; i < 2; i++) expect(ids((await run(search())).out)).toBe("c0m0 c0m1 c1m0 c1m1 c3m0 c3m1 c4m0 c4m1");
  });
  test("a parent in another conversation of the same list", async () => {
    g.msgs = [...talks(2, 2), { id: "x", thread: "x", refs: "<c0m1@mail.example.net>" }, { id: "y", thread: "y", refs: "<c1m0@mail.example.net> <gone@mail.example.net>" }];
    for (let i = 0; i < 2; i++) expect(ids((await run(search())).out)).toBe("c0m0 c0m1 c1m0 c1m1 x y");
    g.msgs.push({ id: "p", thread: "c0", from: QUIET, date: BEFORE_CUT });
    expect(ids((await run(search())).out)).toBe("c1m0 c1m1 y");
  });
  test("never more terms than were measured, and a Message-ID with signs that mean something goes alone", async () => {
    g.msgs = talks(30, 1, 30);
    const queries: string[] = [];
    g.mcp.change = (tool, a) => void (tool === "search_threads" && a.query !== "x" && queries.push(a.query));
    for (let i = 0; i < 2; i++) expect((await run(search())).out).toHaveLength(30);
    expect(Math.max(...queries.map((q) => q.split(" OR ").length))).toBeLessThanOrEqual(20);
    // Eight conversations that each name six missing mails.
    g.msgs = talks(8, 1).map((m) => ({ ...m, refs: Array.from({ length: 6 }, (_, k) => `<gone${k}-${m.id}@mail.example.net>`).join(" ") }));
    for (let i = 0; i < 2; i++) expect((await run(search())).out).toHaveLength(8);
    expect(Math.max(...queries.map((q) => q.split(" OR ").length))).toBeLessThanOrEqual(20);
    g.reset();
    queries.length = 0;
    g.msgs = [{ id: "a", thread: "a", refs: "<one,two;three@mail.example.net>" }];
    g.mcp.change = (tool, a) => void (tool === "search_threads" && a.query !== "x" && queries.push(a.query));
    for (let i = 0; i < 2; i++) expect(ids((await run(search())).out)).toBe("a");
    expect(queries.filter((q) => q.includes(" OR "))).toEqual([]);
  });
});

describe("what a stored verdict stands for", () => {
  test("what is shown is judged again, from the answer it is shown from", async () => {
    g.msgs = talks(1, 2);
    expect((await run(search())).out).toHaveLength(2);
    for (const over of [{ sender: QUIET, internalDate: String(BEFORE_CUT) }, { subject: "NO AI", sender: "x@corp.example" }, { snippet: "Please keep NO AI in the subject line", sender: "x@corp.example" }, { sender: undefined }]) {
      g.mcp.change = (tool, _a, r) => (tool === "search_threads" && r.threads ? { threads: r.threads.map((t: { messages: object[] }) => ({ ...t, messages: t.messages.map((m) => ({ ...m, ...over })) })) } : tool === "get_message" ? new Response("", { status: 403 }) : undefined);
      expect([over, (await run(search())).out]).toEqual([over, []]); // sent back to the full check, which cannot be finished here
      g.mcp.change = undefined as never;
      expect((await run(search())).out).toHaveLength(2);
    }
  });
  test("a read shows the whole text and all headers, a list what the list holds, an export whole texts", async () => {
    const body = `${"A long text. ".repeat(40)}End.`;
    g.msgs = talks(1, 2).map((m) => ({ ...m, body, more: { "Reply-To": "answers@example.net" } }));
    for (let i = 0; i < 2; i++) {
      const read = await run((c) => readEmail(c, "c0m1"));
      expect(read.out!.body).toBe(body);
      const raw = await run(async (c) => (await readEmail(c, "c0m1"), (await c.users.messages.get({ userId: "me", id: "c0m1", format: "metadata" })).data.payload!.headers!.map((h) => h.name)));
      expect(raw.out).toContain("Reply-To");
      const all = await run((c) => exportEmails(c, { query: "x", maxResults: 9, outputPath: join(dir, "out.json"), onWithheld: () => {} }));
      expect(all.out.map((m) => m.body)).toEqual([body, body]);
      const [one] = (await run(search())).out;
      expect([one!.date, one!.subject, one!.from]).toEqual([new Date(g.msgs[1]!.date!).toUTCString(), "Subject c0", expect.stringContaining("ann@example.net")].map((v, k) => (k === 0 ? expect.stringMatching(/^\w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d (?:GMT|\+0000)$/) : v)));
    }
  });
  test("hidden only leaves out of lists, and a read says why", async () => {
    g.msgs = [{ id: "p", thread: "p", from: QUIET, date: BEFORE_CUT }, { id: "o", thread: "f", date: BEFORE_CUT }, { id: "f", thread: "f", files: [file] }, ...talks(1, 1)];
    await run(search());
    expect(left).toEqual({ withheld: 1, unchecked: 2, hidden: 0 });
    const again = await run(search());
    expect([ids(again.out), left, again.asked]).toEqual(["c0m0", { withheld: 0, unchecked: 0, hidden: 3 }, ["search_threads"]]);
    await expect(run((c) => readEmail(c, "p"))).rejects.toBeInstanceOf(PrivateMessageError);
    await expect(run((c) => readEmail(c, "f"))).rejects.toThrow("could not be checked");
  });
  test("a conversation that is private only through a draft comes back when the draft is gone", async () => {
    g.msgs = [...talks(1, 2), { id: "x", thread: "x", refs: "<c0m1@mail.example.net>" }];
    privateDraftIn("c0");
    expect((await run(search())).out).toEqual([]);
    expect((await run(search())).out).toEqual([]);
    g.drafts = [];
    expect(ids((await run(search())).out)).toBe("c0m0 c0m1 x");
  });
  test("a list's words are never given out as a whole text, and a message that is not in the conversation not at all", async () => {
    g.msgs = talks(1, 2);
    await run(search());
    await expect(run(async (c) => (await search()(c), c.users.messages.get({ userId: "me", id: "c0m1", format: "full" })))).rejects.toThrow("incomplete");
    g.msgs.push({ id: "elsewhere", thread: "e" });
    g.mcp.change = (tool, a, r) => (tool === "get_message" && a.messageId === "elsewhere" ? { ...r, threadId: "c0" } : undefined);
    await expect(run((c) => readEmail(c, "elsewhere"))).rejects.toThrow("could not be checked");
  });
  test("a failure is not stored", async () => {
    g.msgs = talks(1, 2);
    g.mcp.change = (tool) => (tool === "get_message" ? new Response("", { status: 403 }) : undefined);
    expect((await run(search())).out).toEqual([]);
    g.mcp.change = undefined as never;
    expect((await run(search())).out).toHaveLength(2);
  });
});

describe("the store", () => {
  const path = join(folder, "home.json");
  const full = async (o = {}) => (await run(search(), o)).asked.some((r) => r.includes("RAW"));
  beforeEach(async () => {
    g.msgs = [...talks(1, 2), { id: "p", thread: "p", from: QUIET, date: BEFORE_CUT }];
    await run(search());
  });
  test("holds ids, the word hidden and days alone, for the owner of the computer alone, and git ignores it", () => {
    const text = readFileSync(path, "utf-8");
    const { threads } = JSON.parse(text);
    expect(threads).toEqual({ c0: [expect.any(Number), { ids: ["c0m0", "c0m1"], links: [], readers: [] }], p: [expect.any(Number), "hidden"] });
    expect(text).not.toMatch(/@|example|Subject|Text|Lunch/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect([readFileSync(join(folder, ".gitignore"), "utf-8"), readdirSync(folder).sort()]).toEqual(["*\n", [".gitignore", "home.json"]]);
  });
  test("unchanged, it saves the full check", async () => expect(await full()).toBe(false));
  test("damaged in any way, it counts as empty", async () => {
    const good = readFileSync(path, "utf-8");
    const edit = (f: (o: { key: string; sum: string; threads: Record<string, unknown> }) => void, resum = false) => {
      const o = JSON.parse(good);
      f(o);
      if (resum) o.sum = createHash("sha256").update(JSON.stringify(o.threads)).digest("hex");
      return JSON.stringify(o);
    };
    const bad = ["", "{", "null", "[]", good.slice(0, -9), good.replace("c0m1", "c0m2"), edit((o) => void (o.key = "x")), edit((o) => void (o.threads.c0 = [1])), edit((o) => void (o.threads.c0 = [1e9, "clear"]), true), edit((o) => void (o.threads.c0 = ["x", "hidden"]), true), edit((o) => void ((o.threads.c0 as unknown[])[1] = { ids: [], links: [], readers: [] }), true)];
    for (const text of bad) {
      writeFileSync(path, text);
      const store = new VerdictStore("home", loadPrivateAddresses()!, undefined, folder);
      expect([text.slice(0, 40), store.get("c0"), store.get("p")]).toEqual([text.slice(0, 40), undefined, undefined]);
      expect([text.slice(0, 40), await full()]).toEqual([text.slice(0, 40), true]);
      expect(await full()).toBe(false); // and it was written anew
    }
  });
  test("another list or a later day: a full check", async () => {
    expect(await full({ now: () => Date.now() + (KEEP_DAYS - 1) * DAY })).toBe(false);
    expect(await full({ now: () => Date.now() + KEEP_DAYS * DAY })).toBe(true);
    const list = loadPrivateAddresses()!;
    expect(JSON.parse(readFileSync(path, "utf-8")).key).toBe(createHash("sha256").update(JSON.stringify([RULES_VERSION, list])).digest("hex"));
    lines(readFileSync(join(dir, "list.txt"), "utf-8") + `ann@example.net\n`);
    expect(new VerdictStore("home", loadPrivateAddresses()!, undefined, folder).get("p")).toBeUndefined();
    expect((await run(search())).out).toEqual([]);
  });
  test("a stored clear is not made younger by being used", async () => {
    const soon = () => Date.now() + 20 * DAY;
    expect(await full({ now: soon })).toBe(false);
    expect(await full({ now: () => Date.now() + 31 * DAY })).toBe(true);
  });
  test("two runs at the same time both keep what they found", () => {
    const list = loadPrivateAddresses()!;
    const [a, b] = [new VerdictStore("home", list, undefined, folder), new VerdictStore("home", list, undefined, folder)];
    a.set("x1", "hidden");
    b.set("x2", "hidden");
    a.save();
    b.save();
    const c = new VerdictStore("home", list, undefined, folder);
    expect(["c0", "p", "x1", "x2"].map((t) => c.get(t) !== undefined)).toEqual([true, true, true, true]);
  });
  test("a changed rule file needs a new version", () => {
    const now = createHash("sha256").update(RULE_FILES.map((f) => readFileSync(join(import.meta.dir, "gmail-cli/lib", f), "utf-8")).join("\0")).digest("hex").slice(0, 16);
    // A failure here: set RULES_VERSION in gmail-cli/lib/rules-version.ts to the received value.
    expect(now).toBe(RULES_VERSION);
  });
});

describe("what a run costs, in requests that count toward the day", () => {
  const old = (m: Msg): Msg => (m.id.endsWith("m0") ? { ...m, date: BEFORE_CUT } : m);
  const last = (m: Msg): Msg => (m.id.endsWith("m1") ? { ...m, files: [file] } : m);
  const read = (id: string) => (c: ReturnType<McpMailbox["client"]>) => readEmail(c, id);
  // Upper limits: a change that needs more has to say so here and in docs/google-mcp-route.md.
  const table: Array<[name: string, mail: () => Msg[], what: (c: ReturnType<McpMailbox["client"]>) => Promise<unknown>, first: number, repeated: number]> = [
    ["5 results, 3 with a missing parent", () => talks(5, 3, 3), search(15), 45, 23],
    ["10 single mails, 5 with a missing parent", () => talks(10, 1, 5), search(10), 50, 25],
    ["10 conversations of 3, all with a missing parent", () => talks(10, 3, 10), search(30), 80, 40],
    ["10 conversations of 4, no foreign link", () => talks(10, 4), search(40), 70, 10],
    ["5 conversations of 12, one missing parent", () => talks(5, 12, 1), search(25), 90, 26],
    ["15 conversations with files, 7 below old mail", () => [...talks(7, 2, 0, "o").map(old).map(last), ...talks(8, 2, 0, "f").map(last)], search(30), 78, 10],
    ["5 conversations of 2 with files, 2 with a missing parent", () => talks(5, 2, 2).map(last), search(), 55, 22],
    ["read one message, missing parent", () => talks(5, 3, 3), read("c0m1"), 16, 14],
    ["read one message, no foreign link", () => talks(5, 3), read("c4m1"), 6, 3],
  ];
  test.each(table)("%s", async (_name, mail, what, first, repeated) => {
    g.msgs = mail();
    const [a, b] = [await run(what), await run(what)];
    expect(a.counted).toBeLessThanOrEqual(first);
    expect(b.counted).toBeLessThanOrEqual(repeated);
    expect(JSON.stringify(b.out).length > 2).toBe(JSON.stringify(a.out).length > 2);
    expect(Math.max(a.units, b.units)).toBeLessThan(13_000); // and no waiting for the minute's limit
  });
  test("one conversation with a draft, and one new mail", async () => {
    g.msgs = talks(5, 3);
    g.drafts = [{ id: "r1", msg: { id: "d1", thread: "c0", from: "me@example.net", to: "ann@example.net" } }];
    expect((await run(search())).counted).toBeLessThanOrEqual(57);
    expect((await run(search())).counted).toBeLessThanOrEqual(37);
    g.drafts = [];
    await run(search());
    g.msgs.push({ id: "new", thread: "c4", date: NOW - DAY, refs: "<c4m2@mail.example.net>" });
    const next = await run(search());
    expect(next.out.some((m) => m.id === "new")).toBe(true);
    expect(next.counted).toBeLessThanOrEqual(16);
  });
});

describe("the day's limit of an account", () => {
  const set = (o: unknown) => writeFileSync((process.env[ROUTES_ENV] = join(dir, "routes.json")), JSON.stringify(o));
  test("is Google's 5,000 when nothing is set, and the number in the routes file else", () => {
    set({ home: "google-mcp", paid: { route: "google-mcp", requests_a_day: 50_000 }, office: "direct" });
    expect(["home", "paid", "office", "other"].map((a) => [routeOf(a), dayLimitOf(a)])).toEqual([["google-mcp", 5000], ["google-mcp", 50_000], ["direct", 5000], ["direct", 5000]]);
    expect([dayStop(), dayStop(50_000)]).toEqual([4900, 49_000]);
    writeFileSync(process.env[ROUTES_ENV]!, '{"__proto__":"google-mcp"}');
    expect(routeOf("__proto__")).toBe("google-mcp");
    set({ paid: { route: "google-mcp", requests_a_day: 50_000 } });
    expect(() => routeOf("PAID")).toThrow(RouteConfigError); // another way to write a routed account is still refused
  });
  test("anything else in its place stops every program", () => {
    for (const bad of [{ route: "google-mcp" }, { route: "direct", requests_a_day: 5000 }, { requests_a_day: 5000 }, { route: "google-mcp", requests_a_day: "5000" }, { route: "google-mcp", requests_a_day: 999 }, { route: "google-mcp", requests_a_day: 5000.5 }, { route: "google-mcp", requests_a_day: 1e99 }, { route: "google-mcp", requests_a_day: 5000, more: 1 }, ["google-mcp"], null, 5000]) {
      set({ paid: bad });
      expect(() => routeOf("other")).toThrow(RouteConfigError);
      expect(() => dayLimitOf("other")).toThrow(RouteConfigError);
    }
  });
  test("the count stops 2 % below it, in its own words", () => {
    const count = new DayCount("paid", undefined, join(dir, "usage"), 50_000);
    count.add(49_000);
    expect(() => count.add(1)).toThrow("used 49,000 of the 50,000 requests");
  });
});
