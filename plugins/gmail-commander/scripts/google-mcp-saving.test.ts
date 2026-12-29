// Google's MCP route asks little: what it saves, and that it never shows what a full check would hide. Each case runs
// the same list twice, changes the mailbox in between, and compares the second run with a full check.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-saving.test.ts
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exportEmails, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { DayCount, McpClient, dayStop } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox, mailboxOf } from "./gmail-cli/lib/google-mcp.ts";
import { PRIVATE_ADDRESSES_ENV, PrivateMessageError, loadPrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, RouteConfigError, dayLimitOf, routeOf } from "./gmail-cli/lib/route.ts";
import { RULES_VERSION, RULE_FILES } from "./gmail-cli/lib/rules-version.ts";
import { KEEP_DAYS, VerdictStore } from "./gmail-cli/lib/verdict-store.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();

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

/** Told of each request when it starts. */
let started: (body: string) => void = () => {};
/** A run of its own: a new mailbox, as each program has it. */
async function run<T>(what: (client: ReturnType<McpMailbox["client"]>) => Promise<T>, o: { store?: boolean; now?: () => number } = {}) {
  let counted = 0;
  let units = 0;
  const client = new McpClient({
    token: async () => "made-up",
    day: { add: (n) => void (counted += n) },
    minute: { spend: async (n: number) => void (units += n) } as never,
    fetch: ((_u: string, init?: RequestInit) => (started(String(init?.body)), g.askMcp(init))) as typeof fetch,
  });
  const list = loadPrivateAddresses()!;
  const mailbox = new McpMailbox({ kind: "personal", client, list, store: o.store === false ? undefined : new VerdictStore("home", list, o.now, folder) });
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
    for (const over of [{ sender: QUIET, internalDate: String(BEFORE_CUT) }, { subject: "NO AI", sender: "x@corp.example" }, { plaintextBody: "Please keep NO AI in the subject line", sender: "x@corp.example" }, { sender: undefined }]) {
      g.mcp.change = (tool, a, r) => (tool === "get_thread" && a.messageFormat === "FULL_CONTENT" ? { ...r, messages: r.messages.map((m: object) => ({ ...m, ...over })) } : tool === "get_message" ? new Response("", { status: 403 }) : undefined);
      expect([over, (await run(search())).out]).toEqual([over, []]); // sent back to the full check, which cannot be finished here
      g.mcp.change = undefined as never;
      expect((await run(search())).out).toHaveLength(2);
    }
  });
  test("a read shows the whole text and all headers, a list its lines, an export whole texts", async () => {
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
    expect([ids(again.out), left, again.asked]).toEqual(["c0m0", { withheld: 0, unchecked: 0, hidden: 3 }, ["search_threads", "get_thread FULL_CONTENT"]]);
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
  test("a message that is not in the conversation is not given out", async () => {
    g.msgs = talks(1, 2);
    await run(search());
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
  const name = `${createHash("sha256").update("home").digest("hex").slice(0, 32)}.json`;
  const path = join(folder, name);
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
    expect([readFileSync(join(folder, ".gitignore"), "utf-8"), readdirSync(folder).sort()]).toEqual(["*\n", [".gitignore", "CACHEDIR.TAG", name].sort()]);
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
  test("a clear that did not find the mail it answers counts on its own day only; any other for 30", async () => {
    g.msgs = [...talks(1, 2, 1, "gone"), ...talks(1, 2, 0, "whole")];
    await run(search());
    const { threads } = JSON.parse(readFileSync(join(folder, readdirSync(folder).find((f) => f.endsWith(".json"))!), "utf-8"));
    expect([threads.gone0[1].gone, threads.whole0[1].gone]).toEqual([true, undefined]);
    const later = (days: number) => new VerdictStore("home", loadPrivateAddresses()!, () => Date.now() + days * DAY, folder);
    expect([0, 1, 29, 30].map((d) => [!!later(d).get("gone0"), !!later(d).get("whole0")])).toEqual([[true, true], [false, true], [false, true], [false, false]]);
  });
  test("one of two named mails is found, and its file hides its Message-ID: nobody knows which, so the verdict counts for one day", async () => {
    const parent: Msg = { id: "x", thread: "px", date: NOW - 6 * DAY, files: [file] };
    const answer = (refs: string): Msg => ({ id: "m", thread: "m", date: NOW - 5 * DAY, refs });
    const gone = async (mail: Msg[]) => {
      rmSync(folder, { recursive: true, force: true });
      g.msgs = mail;
      expect(ids((await run(search())).out)).toContain("m");
      return new VerdictStore("home", loadPrivateAddresses()!, undefined, folder).get("m");
    };
    // As Google's: the search finds it by its Message-ID, and the answer shows none.
    expect(await gone([answer("<x@mail.example.net> <lost@mail.example.net>"), parent])).toMatchObject({ gone: true });
    expect(await gone([answer("<x@mail.example.net> <lost@mail.example.net>"), { ...parent, files: [] }])).toMatchObject({ gone: true });
    expect(await gone([answer("<x@mail.example.net>"), { ...parent, files: [] }])).not.toHaveProperty("gone");
  });
  test("a stored clear is not made younger by being used", async () => {
    const soon = () => Date.now() + 20 * DAY;
    expect(await full({ now: soon })).toBe(false);
    expect(await full({ now: () => Date.now() + 31 * DAY })).toBe(true);
  });
  test("30 days count from the check that wrote an entry, however often it is used, for hidden ones too", async () => {
    const days = () => Object.values(JSON.parse(readFileSync(path, "utf-8")).threads as Record<string, [number, unknown]>).map(([day]) => day);
    const written = days();
    for (const d of [1, 10, 29]) expect(await full({ now: () => Date.now() + d * DAY })).toBe(false);
    expect(days()).toEqual(written);
    const last = new VerdictStore("home", loadPrivateAddresses()!, () => Date.now() + KEEP_DAYS * DAY, folder);
    expect(["c0", "p"].map((t) => last.get(t))).toEqual([undefined, undefined]);
  });
  test("backups leave the folder out: it carries a valid CACHEDIR.TAG when it is made, and gets one when it is used without", async () => {
    const tag = join(folder, "CACHEDIR.TAG");
    const signed = () => readFileSync(tag, "utf-8").startsWith("Signature: 8a477f597d28d172789f06886806bc55");
    expect([signed(), statSync(tag).mode & 0o777]).toEqual([true, 0o600]);
    const use: Array<() => unknown> = [() => new VerdictStore("home", loadPrivateAddresses()!, undefined, folder), () => run(search()), () => new VerdictStore("another", loadPrivateAddresses()!, undefined, folder)];
    for (const again of use) {
      for (const spoil of [() => rmSync(tag), () => writeFileSync(tag, ""), () => writeFileSync(tag, "signature: 8A477F597D28D172789F06886806BC55")]) {
        spoil();
        await again();
        expect(signed()).toBe(true);
      }
    }
    // One that is valid stays as it is, and looking makes no folder.
    writeFileSync(tag, "Signature: 8a477f597d28d172789f06886806bc55\n# mine");
    await run(search());
    expect(readFileSync(tag, "utf-8")).toEndWith("# mine");
    new VerdictStore("home", loadPrivateAddresses()!, undefined, join(dir, "none"));
    expect(existsSync(join(dir, "none"))).toBe(false);
  });
  test("an entry ends by its own date when it is used, also when the clock goes back", () => {
    let now = Date.now();
    const store = new VerdictStore("home", loadPrivateAddresses()!, () => now, folder);
    store.set("new", "hidden");
    const both = () => ["c0", "new"].map((t) => store.get(t) !== undefined);
    expect(both()).toEqual([true, true]);
    now += KEEP_DAYS * DAY;
    expect(both()).toEqual([false, false]);
    now -= (KEEP_DAYS + 1) * DAY;
    expect(both()).toEqual([false, false]);
  });
  test("the file name does not show the account", () => {
    const store = new VerdictStore("somebody@example.net", loadPrivateAddresses()!, undefined, folder);
    store.set("x", "hidden");
    store.save();
    expect(readdirSync(folder).join()).not.toMatch(/somebody|example/);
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

/** A case with a time limit of its own: Bun's five seconds are too few for hundreds of runs on a busy computer. */
const within30s = (name: string, what: () => void | Promise<void>) => test(name, what, 30_000);

describe("a change during the run", () => {
  const test = within30s;
  /** A private draft, or a private mail that just arrived. */
  const secrets = { "a draft": privateDraftIn, "a mail": (thread: string) => void g.msgs.push({ id: "p1", thread, from: QUIET, date: BEFORE_CUT }) };
  const refs = (...ids: string[]) => ids.map((id) => `<${id}@mail.example.net>`).join(" ");
  for (const [what, add] of Object.entries(secrets)) {
    test(`${what} during the raw re-read of a reply to an absent parent`, async () => {
      g.msgs = talks(1, 1, 1);
      expect(ids((await run(search())).out)).toBe("c0m0");
      let done = false;
      g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && !done && ((done = true), add("c0")));
      expect(ids((await run(search())).out)).toBe("");
    });
    test(`${what} in B while it is read raw: A answers B, and B an absent parent`, async () => {
      g.msgs = [{ id: "a", thread: "A", refs: refs("b") }, { id: "b", thread: "B", refs: refs("gone") }];
      let raw = 0;
      g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && ++raw === 2 && add("B"));
      expect(ids((await run(search())).out)).toBe("");
    });
  }
  test("a private mail arrives during the raw re-read, and Google counts it without naming it", async () => {
    g.msgs = talks(1, 1, 1);
    await run(search());
    g.mcp.heldBack = ["p1"];
    let done = false;
    g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && !done && ((done = true), secrets["a mail"]("c0")));
    expect((await run(search())).out).toEqual([]);
    expect(left).toEqual({ withheld: 0, unchecked: 1, hidden: 0 });
  });
  // A search can lag behind: here it repeats what it knew, while get_thread is up to date.
  for (const [what, add] of Object.entries(secrets))
    for (const again of [false, true])
      for (const early of again ? [false, true] : [false])
        for (const [how, shows] of Object.entries({ list: async (c: ReturnType<McpMailbox["client"]>) => ids(await search()(c)), read: async (c: ReturnType<McpMailbox["client"]>) => (await readEmail(c, "c0m0"))!.id }))
          test(`the search does not know ${what} yet that came ${early ? "before the run" : "before the joint search"}: ${how}${again ? ", below a stored verdict" : ""}`, async () => {
            g.msgs = talks(1, 1, 1);
            if (again) await run(search());
            g.mcp.searchSees = { msgs: [...g.msgs], drafts: [] };
            expect((await run(shows, { store: again })).out).toBe("c0m0");
            let done = early;
            if (early) add("c0");
            g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && !done && ((done = true), add("c0")));
            expect((await run((c) => shows(c).catch(() => ""))).out).toBe("");
          });
  const inbox = (c: ReturnType<McpMailbox["client"]>) => searchEmails(c, { query: "in:inbox", maxResults: 50, onWithheld: () => {} });
  const chain = (thread: string, n: number, first: string) => Array.from({ length: n }, (_, i): Msg => ({ id: `${thread}m${i}`, thread, refs: refs(first) }));
  test("a second change, first below a stored verdict and then in the fresh check, ends as could not be checked", async () => {
    g.msgs = talks(1, 1, 1);
    await run(search());
    let n = 0;
    g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && n < 2 && g.msgs.push({ id: `n${n++}`, thread: "c0" }));
    expect((await run(search())).out).toEqual([]);
    expect(left).toEqual({ withheld: 0, unchecked: 1, hidden: 0 });
  });
  for (const size of [1, 6])
    for (const [what, grown, shown] of [["ordinary", {}, "Am0"], ["private", { from: QUIET, date: BEFORE_CUT }, ""]] as const)
      test(`a conversation of ${size} with a stored verdict got one more mail, ${what}, and a new mail answers it`, async () => {
        g.msgs = chain("P", size, "Pm0");
        await run(search());
        g.msgs = [...g.msgs, { id: "Pm9", thread: "P", ...grown }].map((m) => ({ ...m, labels: ["SENT"] }));
        g.msgs.push(...chain("A", 1, "Pm0"));
        expect(ids((await run(inbox)).out)).toBe(shown);
      });
  test("the late parent of a new mail lies, private, in a long conversation with a stored verdict", async () => {
    g.msgs = chain("C", 7, "gone-c");
    await run(search());
    g.msgs.push({ id: "gone-a", thread: "C", from: QUIET, date: BEFORE_CUT }, ...chain("A", 1, "gone-a"));
    expect(ids((await run(search())).out)).toBe("");
  });
  test("the late parent arrives in another conversation of the list after that one was read", async () => {
    g.msgs = talks(2, 1, 2);
    let raw = 0;
    g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && ++raw === 2 && g.msgs.push({ id: "gone-c0", thread: "c1", from: QUIET, date: BEFORE_CUT }));
    expect(ids((await run(search())).out)).toBe("");
  });
  for (const again of [false, true])
    test(`a draft in a linked conversation while that is read, after the joint search${again ? ", below a stored verdict" : ""}`, async () => {
      g.msgs = [...chain("A", 1, "Pm0"), ...chain("B", 1, "Pm0")];
      if (again) await run(inbox);
      g.msgs.push(...chain("P", 2, "Pm0").map((m) => ({ ...m, labels: ["SENT"] })));
      g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && a.messageId === "Pm1" && g.drafts.length === 0 && privateDraftIn("P"));
      expect(ids((await run(inbox)).out)).toBe("");
    });
  test("a joint search of two pages is not the last look", async () => {
    g.msgs = talks(1, 1, 1);
    let done = false;
    g.mcp.change = (_t, a, r) => (/ OR /.test(a.query ?? "") && !a.pageToken && !done ? ((done = true), privateDraftIn("c0"), { ...r, nextPageToken: "9" }) : undefined);
    expect((await run(search())).out).toEqual([]);
  });
  test("a stored verdict whose message is read after the thread gets a last look too", async () => {
    g.msgs = talks(1, 1);
    await run(search());
    g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && g.drafts.length === 0 && privateDraftIn("c0"));
    const s = (await run((c) => screenThreads(mailboxOf(c)!.source, [{ id: "c0m0", threadId: "c0" }], loadPrivateAddresses()))).out;
    expect([...s.private.keys()]).toEqual(["c0"]);
  });
  test("a draft that arrives between the last look at the thread and at the drafts leads to a fresh check", async () => {
    g.msgs = talks(1, 1);
    const draft = (id: string) => void g.drafts.push({ id: `r${id}`, msg: { id: `d${id}`, thread: "c0", from: "me@example.net", to: "ann@example.net" } });
    draft("1");
    g.mcp.change = (tool, a) => void (tool === "get_thread" && a.messageFormat === "FULL_CONTENT" && g.drafts.length === 1 && draft("2"));
    expect(ids((await run(search())).out)).toBe("c0m0");
  });
  test("a draft in a conversation whose Message-ID had to be searched for alone, while that is read", async () => {
    g.msgs = [{ id: "a", thread: "A", refs: "<odd,id@mail.example.net>" }, { id: "p", thread: "P", labels: ["SENT"], more: { "Message-ID": "<odd,id@mail.example.net>" } }];
    expect(ids((await run(inbox, { store: false })).out)).toBe("a");
    g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && a.messageId === "p" && g.drafts.length === 0 && privateDraftIn("P"));
    expect(ids((await run(inbox)).out)).toBe("");
  });
  test("a read after a list looks again, and shows all headers", async () => {
    g.msgs = talks(1, 2).map((m) => ({ ...m, more: { "Reply-To": "answers@example.net" } }));
    await run(search());
    expect((await run(async (c) => (await search()(c), readEmail(c, "c0m1")))).out!.body).toBe("Text 0 1");
    const read = await run(async (c) => (await search()(c), await readEmail(c, "c0m1"), (await c.users.messages.get({ userId: "me", id: "c0m1" })).data.payload!.headers!.map((h) => h.name)));
    expect(read.out).toContain("Reply-To");
    await expect(run(async (c) => (await search()(c), privateDraftIn("c0"), readEmail(c, "c0m1")))).rejects.toBeInstanceOf(PrivateMessageError);
  });
  test("a conversation that leads to a draft is checked in full each time", async () => {
    g.msgs = [...chain("A", 1, "Pm0"), ...chain("P", 1, "Pm0").map((m) => ({ ...m, labels: ["SENT"] }))];
    g.drafts = [{ id: "r1", msg: { id: "d1", thread: "P", from: "me@example.net", to: "ann@example.net" } }];
    for (let i = 0; i < 2; i++) {
      const { out, asked } = await run(inbox);
      expect([ids(out), asked.filter((r) => r.includes("RAW")).length]).toEqual(["Am0", 3]);
    }
  });
  test("the late parent arrives in a conversation that asks in the same search", async () => {
    g.msgs = talks(2, 2, 2);
    await run(search());
    g.msgs.push({ id: "gone-c0", thread: "c1", from: QUIET, date: BEFORE_CUT });
    expect(ids((await run(search())).out)).toBe("");
  });
  test("a second change ends as could not be checked, and one change is checked anew", async () => {
    g.msgs = talks(1, 1, 1);
    let n = 0;
    const often = (times: number) => (g.mcp.change = (_t, a) => void (a.messageFormat === "RAW" && n < times && g.msgs.push({ id: `n${n++}`, thread: "c0" })));
    often(1);
    expect(ids((await run(search())).out)).toBe("c0m0");
    g.msgs = talks(1, 1, 1);
    n = 0;
    often(99);
    expect((await run(search(), { store: false })).out).toEqual([]);
    expect([left.withheld, left.unchecked]).toEqual([0, 1]);
  });
  test("the clock went back: a reply that is not an hour old by now is not cleared by a stored verdict", async () => {
    const noon = Math.floor(NOW / DAY) * DAY + DAY / 2;
    try {
      setSystemTime(new Date(noon));
      g.msgs = talks(1, 1, 1).map((m) => ({ ...m, date: noon - 2 * 3_600_000 }));
      expect((await run(search())).out).toHaveLength(1);
      setSystemTime(new Date(noon - 1.5 * 3_600_000));
      expect((await run(search())).out).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  // After each request in turn, something private is put into each conversation. What a fresh check would then hide may
  // be shown only when nothing was asked about that conversation any more: then its last look came before the change.
  const long = (thread: string, n: number, first: string) => Array.from({ length: n }, (_, i): Msg => ({ id: `${thread}m${i}`, thread, refs: refs(first) }));
  const boxes: Record<string, () => Msg[]> = {
    "a reply to an absent parent": () => long("A", 2, "gone"),
    "a long one": () => long("A", 7, "gone"),
    "A answers B, B an absent parent": () => [...long("A", 1, "Bm0"), ...long("B", 1, "gone")],
    "the same, B long": () => [...long("A", 2, "Bm0"), ...long("B", 7, "gone")],
    "A and B answer absent parents": () => [...long("A", 1, "gone-a"), ...long("B", 1, "gone-b")],
    "A and B answer a mail that the list does not name": () => [...long("A", 1, "Pm0"), ...long("B", 1, "Pm0"), ...long("P", 2, "gone").map((m) => ({ ...m, labels: ["SENT"] }))],
    "B answers a mail that is private by a header no list shows": () => [...long("A", 1, "gone-a"), ...long("B", 1, "Pm0"), ...long("P", 1, "").map((m) => ({ ...m, date: BEFORE_CUT, more: { "Delivered-To": QUIET } }))],
    "no link": () => long("A", 2, "Am0"),
  };
  const look: Record<string, (c: ReturnType<McpMailbox["client"]>) => Promise<string[]>> = {
    list: async (c) => [...new Set((await searchEmails(c, { query: "in:inbox", maxResults: 50, onWithheld: () => {} })).map((m) => m.threadId))],
    read: async (c) => [(await readEmail(c, "Am0"))!.threadId],
  };
  for (const [box, mail] of Object.entries(boxes))
    for (const [how, shows] of Object.entries(look))
      for (const [again, lags] of [[false, false], [true, false], [false, true], [true, true]] as const)
        for (const [what, add] of Object.entries(secrets))
          test(`after each request: ${what}, ${box}, ${how}${again ? ", repeated" : ""}${lags ? ", the search lags" : ""}`, async () => {
            let hidden = 0;
            for (const target of new Set(mail().map((m) => m.thread!))) {
              // What a fresh check shows of the mailbox with the change in it. It is the same after whichever request the
              // change came, so it is asked once.
              let changed: string[] | undefined;
              for (let k = 1, more = true; more; k++) {
                g.reset();
                rmSync(folder, { recursive: true, force: true });
                g.msgs = mail();
                if (again) await run(shows);
                if (lags) g.mcp.searchSees = { msgs: [...g.msgs], drafts: [] };
                let n = 0;
                const later: string[] = [];
                g.mcp.change = () => void (++n === k && add(target));
                started = (body) => void (n >= k && later.push(body));
                const { out } = await run((c) => shows(c).catch((): string[] => [])).finally(() => (started = () => {}));
                more = n >= k;
                g.mcp.change = undefined as never;
                const check = async () => (await run((c) => shows(c).catch((): string[] => []), { store: false })).out;
                const fresh = more ? (changed ??= await check()) : await check();
                const early = out.filter((t) => !fresh.includes(t));
                for (const t of early) {
                  const asked = later.filter((b) => !(lags && b.includes("search_threads")) && new RegExp(`\\b${t}(?:m\\d+)?\\b`).test(b));
                  expect({ target, k, t, asked: asked.length }).toEqual({ target, k, t, asked: 0 });
                }
                if (more && early.length === 0) hidden++;
              }
            }
            expect(hidden).toBeGreaterThan(0);
          });
});

describe("what a run costs, in requests that count toward the day", () => {
  const old = (m: Msg): Msg => (m.id.endsWith("m0") ? { ...m, date: BEFORE_CUT } : m);
  const last = (m: Msg): Msg => (m.id.endsWith("m1") ? { ...m, files: [file] } : m);
  const read = (id: string) => (c: ReturnType<McpMailbox["client"]>) => readEmail(c, id);
  // Upper limits: a change that needs more has to say so here and in docs/google-mcp-route.md.
  const table: Array<[name: string, mail: () => Msg[], what: (c: ReturnType<McpMailbox["client"]>) => Promise<unknown>, first: number, repeated: number]> = [
    ["5 results, 3 with a missing parent", () => talks(5, 3, 3), search(15), 45, 28],
    ["10 single mails, 5 with a missing parent", () => talks(10, 1, 5), search(10), 50, 35],
    ["10 conversations of 3, all with a missing parent", () => talks(10, 3, 10), search(30), 70, 40],
    ["10 conversations of 4, no foreign link", () => talks(10, 4), search(40), 70, 20],
    ["5 conversations of 12, one missing parent", () => talks(5, 12, 1), search(25), 90, 26],
    ["15 conversations with files, 7 below old mail", () => [...talks(7, 2, 0, "o").map(old).map(last), ...talks(8, 2, 0, "f").map(last)], search(30), 78, 18],
    ["5 conversations of 2 with files, 2 with a missing parent", () => talks(5, 2, 2).map(last), search(), 55, 27],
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
    expect((await run(search())).counted).toBeLessThanOrEqual(41);
    g.drafts = [];
    await run(search());
    g.msgs.push({ id: "new", thread: "c4", date: NOW - DAY, refs: "<c4m2@mail.example.net>" });
    const next = await run(search());
    expect(next.out.some((m) => m.id === "new")).toBe(true);
    expect(next.counted).toBeLessThanOrEqual(20);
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
