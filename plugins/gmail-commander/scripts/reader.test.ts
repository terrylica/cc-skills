// A reader entry in gmail-routes.json: it uses the sign-in of another account and sees only the conversations in which one of
// its visible addresses can be read, which are exactly those that the address closes for that account. The real programs on
// both routes, against a fake Gmail with made-up mail and a made-up sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/reader.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { signInOf } from "./gmail-cli/lib/route.ts";
import { useStandardFolder } from "./gmail-cli/lib/standard-folder.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000);
const HOUR = 3_600_000;
const AT = Date.now() - 48 * HOUR;
const g = startFakeGmail({ subject: "Quiet matter", date: AT });
const dir = mkdtempSync(join(tmpdir(), "gmail-reader-"));
const tools = join(dir, ".claude", "tools");
const bot = join(dir, "bot");
const verdicts = join(tools, "gmail-mcp-verdicts");
mkdirSync(tools, { recursive: true });
mkdirSync(join(bot, "deep"), { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
const [DESK, PRIVACY, LEGAL, QUIET] = ["desk@example.com", "privacy@example.com", "legal@example.com", "quiet@example.com"];
const LINES = [`visible-address ${DESK}`, `visible-address ${PRIVACY}`, `visible-address ${LEGAL}`, `${QUIET} before ${new Date(AT - 24 * HOUR).toISOString()}`];
const listFile = join(tools, "gmail-private-addresses.txt");
const list = (...lines: string[]) => writeFileSync(listFile, `${lines.join("\n")}\n`);

const ROUTES = ["direct", "google-mcp"] as const;
type Route = (typeof ROUTES)[number];
const work = (route: Route, more: object = {}) => ({ route, ...(route === "google-mcp" ? { mailbox: "personal" } : { closed_labels: ["Board Prep"] }), ...more });
const READER = { sign_in: "work", reads_visible: [DESK, PRIVACY], folders: [bot] };
const routes = (o: object) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify(o));

const run = async (account: string, args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => {
  const [script, ...rest] = args;
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), join(import.meta.dir, script!), ...rest], {
    cwd: o.cwd ?? bot,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: account, ...o.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};
const CLI = "gmail-cli/cli.ts";
/** The ids that a list shows, in alphabetical order. */
const shown = async (account: string, ...args: string[]) => {
  const r = await run(account, [CLI, ...(args.length > 0 ? args : ["search", "x"]), "-n", "50", "--json"]);
  const said = JSON.parse(r.stdout || "null");
  return { ...r, ids: ((Array.isArray(said) ? said : (said?.results ?? [])) as Array<{ id: string }>).map((m) => m.id).sort().join(" ") };
};
const long = "An ordinary line that fills the snippet and says nothing. ".repeat(4);
const pdf = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
const at = (id: string, thread: string, over: Partial<Msg> = {}): Msg => ({ id, thread, from: "Ann <ann@example.net>", subject: `Secret ${id}`, body: `Words of ${id}.`, ...over });
const link = (id: string) => `<${id}@mail.example.net>`;
/** d: to the desk, with an answer that does not name it. t: named in the text. p: a copy to the second address. l: answers d. o: ordinary mail. */
const MINE = [at("d1", "D", { to: `Desk <${DESK}>` }), at("d2", "D", { from: "me@example.net", to: "ann@example.net", date: AT + HOUR }), at("t1", "T", { body: `${long}\nPlease ask ${DESK} about it.` }), at("p1", "P", { cc: PRIVACY }), at("l1", "L", { refs: link("d1") })];
const OTHER = [at("o1", "O"), at("o2", "O", { date: AT + HOUR })];
/** Closed for everybody: beside an address of another reader, below a closed label, and by a line with a cut-off. */
const CLOSED = [at("c1", "C", { to: `${DESK}, ${LEGAL}` }), at("c2", "C2", { to: LEGAL }), at("c3", "C3", { to: `${DESK}, ${QUIET}`, date: AT - 48 * HOUR })];
const LABELLED = at("c4", "C4", { to: DESK, labels: ["Label_7"] });

beforeEach(() => {
  g.reset();
  g.msgs = [...MINE, ...OTHER, ...CLOSED];
  rmSync(verdicts, { recursive: true, force: true });
  list(...LINES);
});
afterAll(() => {
  useStandardFolder(undefined);
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe.each([...ROUTES])("a reader on the route %s", (route) => {
  beforeEach(() => {
    routes({ work: work(route), "work-reader": READER });
    if (route === "direct") g.msgs.push(LABELLED);
  });
  const twice = [1, 2]; // the second run uses what the first one stored

  test("sees what its addresses close for the account, and the account sees the rest", async () => {
    for (const _run of twice) {
      const [mine, others] = [await shown("work-reader"), await shown("work")];
      expect([mine.ids, mine.code, others.ids, others.code]).toEqual(["d1 d2 l1 p1 t1", 0, "o1 o2", 0]);
      expect(mine.all).not.toMatch(/Secret [oc]|Words of [oc]/);
    }
    const one = { ...READER, reads_visible: [PRIVACY] };
    routes({ work: work(route), "work-reader": one });
    expect((await shown("work-reader")).ids).toBe("p1");
  });

  test("what it is told does not depend on other mail: the same words, with none and with much", async () => {
    const says = async () => {
      const lists = await Promise.all([shown("work-reader"), run("work-reader", [CLI, "list"]), run("work-reader", [CLI, "drafts", "--json"]), run("work-reader", ["gmail-drafts-audit.ts", "--account", "work-reader"])]);
      return lists.map(({ code, stdout, stderr }) => ({ code, stdout, stderr }));
    };
    g.msgs = [];
    const none = await says();
    g.msgs = [...OTHER, ...CLOSED];
    g.drafts = [{ id: "r1000000000001", msg: { id: "od", thread: "O", from: "me@example.net", to: "ann@example.net", subject: "Secret draft" } }, { id: "r1000000000002", msg: { id: "cd", thread: "C2", from: "me@example.net", to: LEGAL } }];
    rmSync(verdicts, { recursive: true, force: true });
    for (const _run of twice) expect(await says()).toEqual(none);
    expect(none[0]!.stderr).toContain("Only conversations with the addresses of this reader are shown");
  });

  const programs = (id: string): string[][] => [
    [CLI, "read", id],
    [CLI, "draft", "--to", "ann@example.net", "--from", "me@example.net", "--subject", "s", "--body", "b", "--reply-to", id],
    ["gmail-draft.ts", "--account", "work-reader", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--reply-to", id],
    ["attribution-parse.ts", "--id", id, "--account", "work-reader"],
    ...(route === "direct" ? [[CLI, "read", id, "--save-attachments", "--attachment-dir", join(dir, "out")]] : []),
  ];
  test.each(["o1", "c1", "c2", "c3", ...(route === "direct" ? ["c4"] : [])])("a direct read, a reply, a draft and a file of other mail are refused, with the same sentence for each reason: %s", async (id) => {
    for (const r of await Promise.all(programs(id).map((args) => run("work-reader", args)))) {
      expect([r.code, r.stdout, r.stderr.trim().replace("attribution-parse: ", "")]).toEqual([5, "", `Refused: message ${id} is not one that this reader may read. It reads only conversations with its own addresses.`]);
    }
    expect(g.drafts).toEqual([]);
  });
  test("the same programs work with its own mail, which is closed for the account", async () => {
    for (const args of programs("d2").slice(0, 4)) {
      g.drafts = []; // a second draft in one conversation is refused for another reason
      expect([args[1], (await run("work-reader", args)).code]).toEqual([args[1], 0]);
    }
    expect((await run("work", [CLI, "read", "d2"], { cwd: dir })).code).toBe(5);
  });

  test("drafts: only those in its conversations are listed, and no other is deleted", async () => {
    g.drafts = [{ id: "r1", msg: { id: "md", thread: "D", from: "me@example.net", to: "ann@example.net" } }, { id: "r2", msg: { id: "od", thread: "O", from: "me@example.net", to: "ann@example.net", subject: "Secret draft" } }];
    const r = await run("work-reader", [CLI, "drafts", "--json"]);
    expect([JSON.parse(r.stdout).map((d: { draftId: string }) => d.draftId), r.all.includes("Secret draft")]).toEqual([["r1"], false]);
    if (route === "google-mcp") return; // Google offers no way to delete one
    expect((await run("work-reader", [CLI, "draft-delete", "r2"])).code).toBe(5);
    const replaced = await run("work-reader", ["gmail-draft.ts", "--account", "work-reader", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--to", DESK, "--subject", "s", "--replace", "r2"]);
    expect([replaced.code, g.requests.filter((q) => /^(?:POST|DELETE)/.test(q)), g.drafts.map((d) => d.id)]).toEqual([5, [], ["r1", "r2"]]);
    expect((await run("work-reader", [CLI, "draft-delete", "r1"])).code).toBe(0);
    expect(g.drafts.map((d) => d.id)).toEqual(["r2"]);
  });

  test("whether an id outside its mail exists is not said: a draft to keep, to delete or to replace, and a message", async () => {
    g.drafts = [{ id: "r1000000000001", msg: { id: "md", thread: "D", from: "me@example.net", to: "ann@example.net" } }, { id: "r1000000000002", msg: { id: "od", thread: "O", from: "me@example.net", to: "ann@example.net" } }];
    const says = async (make: (id: string) => string[], there: string, gone: string) => {
      const drafts = [...g.drafts];
      const a = await run("work-reader", make(there));
      g.drafts = [...drafts];
      const b = await run("work-reader", make(gone));
      g.drafts = drafts;
      const without = (r: typeof a, id: string) => [r.code, r.all.replaceAll(id, "ID").replace(/"(?:draftId|threadId)":"[^"]*"/g, "").replace(/n9+\d*|r9+\d*/g, "NEW")];
      expect(without(a, there)).toEqual(without(b, gone));
      return a;
    };
    const [there, gone] = ["r1000000000002", "r1000000000009"];
    const audit = await says((id) => ["gmail-drafts-audit.ts", "--account", "work-reader", "--keep", id], there, gone);
    expect(audit.stdout).toContain(`"missingKept":["${there}"]`);
    if (route === "direct") {
      expect((await says((id) => ["gmail-drafts-audit.ts", "--account", "work-reader", "--keep", id, "--prune"], there, gone)).code).toBe(1);
      expect((await says((id) => [CLI, "draft-delete", id], there, gone)).code).toBe(5);
    }
    await says((id) => ["gmail-draft.ts", "--account", "work-reader", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", "--to", DESK, "--subject", "s", "--replace", id], there, gone);
    expect((await says((id) => [CLI, "read", id], "o1", "zz")).code).toBe(5);
    const own = await run("work-reader", ["gmail-drafts-audit.ts", "--account", "work-reader", "--keep", "r1000000000001"]);
    expect(own.stdout).toContain('"missingKept":[]');
  });

  test("mail to its address that joins another conversation makes that its own, and nothing stored hides it", async () => {
    for (const _run of twice) expect((await shown("work-reader")).ids).not.toContain("o1");
    expect((await shown("work")).ids).toBe("o1 o2");
    g.msgs.push(at("o3", "O", { to: DESK, date: AT + 2 * HOUR }));
    for (const _run of twice) expect([(await shown("work-reader")).ids, (await shown("work")).ids]).toEqual(["d1 d2 l1 o1 o2 o3 p1 t1", ""]);
  });
  test("mail to its address that arrives late makes the mail that answers it its own, and nothing stored hides it", async () => {
    g.msgs = [at("a1", "A", { refs: link("late") })];
    for (const _run of twice) expect([(await shown("work-reader")).ids, (await shown("work")).ids]).toEqual(["", "a1"]);
    g.msgs.push(at("late", "Z", { to: DESK }));
    for (const _run of twice) expect([(await shown("work-reader")).ids, (await shown("work")).ids]).toEqual(["a1 late", ""]);
  });

  test("the drop list and the closed labels of the account count for it too", async () => {
    routes({ work: work(route, { drop: { from: ["news@example.com"] }, closed_labels: ["Board Prep"] }), "work-reader": READER });
    g.msgs = [...MINE, at("n1", "D", { from: "news@example.com", to: DESK }), LABELLED];
    const r = await shown("work-reader");
    expect([r.ids, r.stdout.includes('"dropped": 1')]).toEqual(["d1 d2 l1 p1 t1", true]);
    expect((await run("work-reader", [CLI, "read", "c4"])).code).toBe(5);
  });

  test("works only inside its folder, and not for the programs that would tell about other mail", async () => {
    expect((await run("work-reader", [CLI, "read", "d1"], { cwd: join(bot, "deep") })).code).toBe(0);
    g.forget();
    for (const args of [[CLI, "read", "d1"], [CLI, "list"], ["gmail-drafts-audit.ts", "--account", "work-reader"]]) expect((await run("work-reader", args, { cwd: dir })).code).toBe(1);
    const exists = await run("work-reader", [CLI, "exists", "--message-id", "o1@mail.example.net"]);
    expect([exists.code, exists.stdout, exists.stderr.includes("reader")]).toEqual([1, "", true]);
    const approve = await run("work-reader", [CLI, "approve"]);
    expect([approve.code, approve.stderr.includes("reader")]).toEqual([1, true]);
    expect(g.requests).toEqual([]);
  });

  test.each([
    ["no line", () => list(...LINES.slice(1))],
    ["an ordinary line, which is another one", () => list(DESK, ...LINES.slice(1))],
    ["a line with a cut-off", () => list(`${DESK} before 2026-12-01T00:00:00Z`, ...LINES.slice(1))],
    ["no list", () => rmSync(listFile)],
    ["one name of two", () => routes({ work: work(route), "work-reader": { ...READER, reads_visible: [DESK, "nobody@example.com"] } })],
    ["a plus form", () => routes({ work: work(route), "work-reader": { ...READER, reads_visible: ["desk+news@example.com"] } })],
  ] as Array<[string, () => void]>)("a name without its visible-address line stops it before anything is asked: %s", async (_name, stop) => {
    stop();
    g.forget();
    for (const args of [[CLI, "list"], [CLI, "read", "d1"], ["gmail-drafts-audit.ts", "--account", "work-reader"]]) {
      const r = await run("work-reader", args);
      expect([r.code, r.stdout, r.stderr.includes("visible-address"), /example\.com/.test(r.stderr), g.requests]).toEqual([1, "", true, false, []]);
    }
  });
  test("a second list that a variable names cannot stand in for the standard one", async () => {
    list(...LINES.slice(1));
    writeFileSync(join(dir, "more.txt"), `${LINES[0]}\n`);
    expect((await run("work-reader", [CLI, "list"], { env: { GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "more.txt") } })).code).toBe(1);
  });

  test("another line for the same address still closes: an ordinary one, and one of a list that a variable names", async () => {
    list(...LINES, DESK);
    expect((await shown("work-reader")).ids).toBe("p1");
    list(...LINES);
    writeFileSync(join(dir, "more.txt"), `${LINES[0]}\n`);
    expect((await run("work-reader", [CLI, "read", "d1"], { env: { GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "more.txt") } })).code).toBe(5);
  });
});

describe("a reader on google-mcp", () => {
  beforeEach(() => routes({ work: work("google-mcp"), "work-reader": READER }));

  test("beside a file: its mail where the address is visible; else left out, and the list is not complete", async () => {
    g.msgs = [at("f1", "F", { to: DESK, files: pdf })];
    for (let i = 0; i < 2; i++) expect([(await shown("work-reader")).ids, (await shown("work-reader")).code]).toEqual(["f1", 0]);
    g.msgs.push(at("h1", "H", { files: pdf, more: { "Delivered-To": DESK } }));
    for (let i = 0; i < 2; i++) {
      const r = await shown("work-reader");
      expect([r.ids, r.code, r.stdout.includes('"complete": false'), /\b\d+ (?:item|message|conversation)/.test(r.all)]).toEqual(["f1", 8, true, false]);
    }
    expect((await run("work-reader", [CLI, "read", "h1"])).code).toBe(7);
    // Once the address can be read in the conversation it is its mail.
    g.msgs.push(at("h2", "H", { to: DESK, date: AT + HOUR }));
    expect([(await shown("work-reader")).ids, (await shown("work-reader")).code]).toEqual(["f1 h1 h2", 0]);
  });

  test("the store keeps the reader and the account apart, and the day's requests are counted together", async () => {
    await shown("work");
    const one = readdirSync(verdicts).filter((f) => f.endsWith(".json"));
    await shown("work-reader");
    const two = readdirSync(verdicts).filter((f) => f.endsWith(".json"));
    expect([one.length, two.length]).toEqual([1, 2]);
    // Even the file of the other one, put in its place, says nothing.
    const [mine, others] = [two.find((f) => !one.includes(f))!, one[0]!].map((f) => join(verdicts, f)) as [string, string];
    const [a, b] = [readFileSync(mine), readFileSync(others)];
    writeFileSync(mine, b);
    writeFileSync(others, a);
    expect([(await shown("work-reader")).ids, (await shown("work")).ids]).toEqual(["d1 d2 l1 p1 t1", "o1 o2"]);
    const days = readdirSync(join(tools, "gmail-mcp-usage"));
    expect(days.filter((f) => f.startsWith("work-reader."))).toEqual([]);
  });

  test("other mail costs little when nothing changed", async () => {
    g.msgs = [MINE[0]!, ...Array.from({ length: 12 }, (_, i) => at(`x${i}`, `X${i}`))];
    await shown("work-reader");
    g.forget();
    expect((await shown("work-reader")).ids).toBe("d1");
    expect(g.requests.length).toBeLessThanOrEqual(1 + 13);
  });
});

describe("the entry", () => {
  const refused = async (o: object, env: Record<string, string> = {}) => {
    routes(o);
    g.forget();
    const r = await run("work-reader", [CLI, "list"], { env });
    expect(g.requests).toEqual([]);
    return [r.code, r.stdout];
  };
  const entry = (over: object) => ({ work: "direct", "work-reader": { ...READER, ...over } });
  test("is refused unless it is whole, and names an account and no other entry of its kind", () => {
    useStandardFolder(tools);
    const bad: object[] = [
      entry({ folders: undefined }),
      entry({ folders: [] }),
      entry({ folders: ["bot"] }),
      entry({ reads_visible: undefined }),
      entry({ reads_visible: [] }),
      entry({ reads_visible: ["desk"] }),
      entry({ reads_visible: DESK }),
      entry({ sign_in: undefined }),
      entry({ sign_in: "" }),
      entry({ sign_in: "./work" }),
      entry({ sign_in: 5 }),
      entry({ sign_in: "work-reader" }),
      entry({ sign_in: "Work-Reader" }),
      entry({ route: "direct" }),
      entry({ closed_labels: ["Board Prep"] }),
      { ...entry({ sign_in: "second" }), second: READER },
      { ...entry({ sign_in: "SECOND" }), second: READER },
    ];
    routes(entry({}));
    expect(() => signInOf("work-reader")).toThrow("was started outside the folders");
    for (const o of bad) {
      routes(o);
      // Not just any error: this process stands outside the folder, which is a refusal of its own.
      expect(() => signInOf("work-reader")).toThrow(/the entry for the reader [\w-]+ must be|must name an account, not another reader/);
    }
  });
  test("a program stops at one that is not whole, before it asks anything", async () => {
    expect(await refused(entry({ folders: undefined }))).toEqual([1, ""]);
  });
  test("an account that the file does not name goes the direct way, as always", async () => {
    routes({ "work-reader": READER });
    expect((await shown("work-reader")).ids).toBe("d1 d2 l1 p1 t1");
  });
  test("counts only in the standard file: one that a variable names cannot make, change or widen it", async () => {
    const more = join(dir, "more.json");
    const env = { GMAIL_ROUTES_FILE: more };
    const named = (o: object) => writeFileSync(more, JSON.stringify(o));
    named({ "work-reader": READER });
    expect(await refused({ work: "direct" }, env)).toEqual([1, ""]);
    for (const o of [{ "work-reader": READER }, { "work-reader": "direct" }, { "Work-Reader": "direct" }]) {
      named(o);
      expect(await refused({ work: "direct", "work-reader": READER }, env)).toEqual([1, ""]);
    }
    // The other file can close more for the account, and so for its reader. The route stays that of the standard file.
    routes({ work: work("google-mcp"), "work-reader": READER });
    named({ work: { route: "direct", closed_labels: ["Board Prep"] } });
    g.msgs = [...MINE, LABELLED];
    g.forget();
    const r = await run("work-reader", [CLI, "search", "x", "--json"], { env });
    expect([r.code, JSON.parse(r.stdout).map((m: Msg) => m.id).sort().join(" "), g.requests.every((q) => q.startsWith("mcp "))]).toEqual([0, "d1 d2 l1 p1 t1", true]);
    named({ work: { route: "direct", folders: [join(dir, ".claude")] } });
    expect((await run("work-reader", [CLI, "list"], { env })).code).toBe(1);
  });
  test("another way to write its name is refused, and the account's own folders do not bind it", async () => {
    routes({ work: work("direct"), "work-reader": READER });
    for (const name of ["Work-Reader", "./work-reader"]) expect([name, (await run(name, [CLI, "list"])).code]).toEqual([name, 1]);
    routes({ work: { route: "direct", folders: [join(dir, ".claude")] }, "work-reader": READER });
    expect((await run("work-reader", [CLI, "read", "d1"])).code).toBe(0);
    expect((await run("work", [CLI, "read", "o1"])).code).toBe(1);
  });
});
