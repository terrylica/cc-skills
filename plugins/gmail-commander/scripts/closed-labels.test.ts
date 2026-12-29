// Closed labels: a conversation in which any message carries a label that the owner named is shown on no path, on both
// routes. Fake servers on localhost, made-up mail and a made-up sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/closed-labels.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gmail } from "./gmail-cli/vendor/googleapis-gmail.js";
import { closeLabels, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { listDrafts } from "./gmail-cli/lib/gmail-drafts.ts";
import { ClosedLabelsError, PRIVATE_ADDRESSES_ENV, PrivateMessageError, loadPrivateAddresses, screenThreads, withClosedLabels } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, RouteConfigError, anySpecialAccount, closedLabelsOf, dayLimitOf, routeOf } from "./gmail-cli/lib/route.ts";
import { VerdictStore } from "./gmail-cli/lib/verdict-store.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

withoutStandardSettings();

const CLOSED = "Owner only";
const SECRET = "Quiet matter";
const BOSS = "boss@example.com";
const HOUR = 3_600_000;
const AT = Date.now() - 48 * HOUR;
const g = startFakeGmail({ subject: SECRET, date: AT });
const dir = mkdtempSync(join(tmpdir(), "closed-labels-"));
const env = { list: process.env[PRIVATE_ADDRESSES_ENV], routes: process.env[ROUTES_ENV] };
const routes = join(dir, "routes.json");
const listFile = join(dir, "list.txt");
const verdicts = join(dir, "verdicts");
writeFileSync(join(dir, "body.md"), "Hello there.\n");
const LABELS = [
  { id: "INBOX", name: "INBOX" },
  { id: "L1", name: CLOSED },
  { id: "L2", name: `${CLOSED}/Deep/Er` },
  { id: "L3", name: `${CLOSED} not` },
  { id: "L4", name: CLOSED.toLowerCase() },
  { id: "L5", name: `Other/${CLOSED}` },
];
const forgetVerdicts = () => rmSync(verdicts, { recursive: true, force: true });

beforeEach(() => {
  g.reset();
  g.labels = LABELS;
  process.env[PRIVATE_ADDRESSES_ENV] = listFile;
  delete process.env[ROUTES_ENV];
  rmSync(listFile, { force: true });
  forgetVerdicts();
  rmSync(join(dir, ".claude"), { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of [[PRIVATE_ADDRESSES_ENV, env.list], [ROUTES_ENV, env.routes]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const ROUTES = ["direct", "google-mcp"] as const;
type Route = (typeof ROUTES)[number];
const list = (text: string) => writeFileSync(listFile, text);

/** Google's connection to the fake server. */
let counted = 0;
const connection = () =>
  new McpClient({
    token: async () => "made-up",
    day: { add: (n) => void (counted += n) },
    minute: { spend: async () => {} } as never,
    fetch: ((_u: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch,
  });
/** A client of its own, as each program has it, with the same store of verdicts. */
const open = (route: Route, names: readonly string[] = [CLOSED]) => {
  g.forget();
  counted = 0;
  if (route === "direct") return closeLabels(gmail({ version: "v1", rootUrl: `${g.base}/` } as never) as Parameters<typeof readEmail>[0], names);
  const rules = withClosedLabels(loadPrivateAddresses(), names);
  return new McpMailbox({ kind: "personal", client: connection(), list: rules, store: rules ? new VerdictStore("home", rules, undefined, verdicts) : undefined }).client();
};
const search = async (route: Route, names?: readonly string[]) => {
  let left: number[] = [];
  const mail = await searchEmails(open(route, names), { query: "x", maxResults: 50, onWithheld: (...n) => void (left = n) });
  return { ids: mail.map((m) => m.id).sort().join(" "), left };
};
const read = (route: Route, id = "a") => readEmail(open(route), id).then((): string | number | undefined => "shown").catch((e: { exitCode?: number }) => e.exitCode);
const failure = (p: Promise<unknown>): Promise<unknown> => p.then((): unknown => undefined).catch((e: unknown) => e);

const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };
const later = (id: string, over: Partial<Msg> = {}): Msg => ({ ...a, id, date: AT + HOUR, ...over });

// ── the real programs ────────────────────────────────────────────────────────────────────────────

const run = async (route: Route, args: string[]) => {
  writeFileSync(routes, JSON.stringify({ home: { route, closed_labels: [CLOSED], ...(route === "google-mcp" ? { mailbox: "personal" } : {}) } }));
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", GMAIL_ROUTES_FILE: routes, GMAIL_PRIVATE_ADDRESSES_FILE: listFile },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};
const TO = ["--to", "Ann <ann@example.net>"];
const FROM = ["--from", "Me <me@example.net>"];
const BODY = ["--account", "home", "--body", join(dir, "body.md")];
const DIRECT: Record<string, string[]> = {
  read: ["gmail-cli/cli.ts", "read", "a"],
  "draft --reply-to": ["gmail-cli/cli.ts", "draft", ...TO, ...FROM, "--subject", "s", "--body", "b", "--reply-to", "a"],
  "draft-update --reply-to": ["gmail-cli/cli.ts", "draft-update", "r1", ...TO, ...FROM, "--subject", "s", "--body", "b", "--reply-to", "a"],
  "gmail-draft.ts --reply-to": ["gmail-draft.ts", ...BODY, ...FROM, "--reply-to", "a"],
  "attribution-parse.ts": ["attribution-parse.ts", "--id", "a", "--account", "home"],
};
/** Only the direct route can download. */
const FILES: Record<string, string[]> = {
  "read --save-attachments": ["gmail-cli/cli.ts", "read", "a", "--save-attachments", "--attachment-dir", dir],
  "read --save-images": ["gmail-cli/cli.ts", "read", "a", "--save-images", "--image-dir", dir],
};
const LISTS: Record<string, string[]> = {
  list: ["gmail-cli/cli.ts", "list"],
  search: ["gmail-cli/cli.ts", "search", "x"],
  export: ["gmail-cli/cli.ts", "export", "-q", "x", "-o", join(dir, "out.json")],
  drafts: ["gmail-cli/cli.ts", "drafts"],
};
const every = (route: Route, programs: Record<string, string[]>) => Promise.all(Object.entries(programs).map(async ([name, args]) => ({ name, ...(await run(route, args)) })));
const writes = () => g.requests.filter((r) => /create_draft|^POST|^DELETE/.test(r));

describe.each([...ROUTES])("every program, %s", (route) => {
  const direct = route === "direct" ? { ...DIRECT, ...FILES } : DIRECT;
  test("refuses or leaves out a conversation with a closed label on one message, and says only how many", async () => {
    g.msgs = [a, later("b", { labels: ["INBOX", "L1"] }), { ...a, id: "o", thread: "O", subject: "Open", body: "Open words" }];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d" } }];
    const refused = await every(route, direct);
    expect(refused.map((r) => [r.name, r.code])).toEqual(refused.map((r) => [r.name, 5]));
    for (const r of refused) expect(r.stderr).toContain("only the owner reads");
    const lists = await every(route, LISTS);
    expect(lists.map((r) => [r.name, r.code])).toEqual(lists.map((r) => [r.name, 0]));
    for (const r of lists) expect([r.name, r.stderr.includes("1 conversation left out: only the owner reads it.")]).toEqual([r.name, true]);
    for (const r of [...refused, ...lists]) for (const s of [SECRET, CLOSED, "L1", "ordinary answer", "private address"]) expect([r.name, s, r.all.includes(s)]).toEqual([r.name, s, false]);
    expect(lists[1]!.stdout).toContain("Open");
    const exported = readFileSync(join(dir, "out.json"), "utf-8");
    expect([exported.includes("Open words"), exported.includes("ordinary answer")]).toEqual([true, false]);
    expect(writes()).toEqual([]);
  });

  test("a renamed label stops every program with exit 7 and a sentence that names no label", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D" } }];
    g.labels = LABELS.map((l) => (l.id === "L1" ? { ...l, name: "Renamed" } : l));
    for (const r of await every(route, { ...direct, ...LISTS })) {
      expect([r.name, r.code]).toEqual([r.name, 7]);
      expect(r.stderr).toContain("entry 1 of closed_labels");
      for (const s of [CLOSED, "Renamed", SECRET, "ordinary answer"]) expect(r.all).not.toContain(s);
    }
    expect(writes()).toEqual([]);
  });

  test("the checks on drafts: neither the audit nor a new draft names one in a closed conversation", async () => {
    const draft = (id: string, over: Partial<Msg>) => ({ id, msg: { id: `m-${id}`, thread: `t-${id}`, from: "me@example.net", to: "ann@example.net", subject: "The plan", ...over } });
    g.drafts = [draft("r1", { labels: ["L1"], date: AT - HOUR }), draft("r2", {})];
    const audit = await run(route, ["gmail-drafts-audit.ts", "--account", "home"]);
    expect([audit.code, JSON.parse(audit.stdout).superseded, JSON.parse(audit.stdout).withheld]).toEqual([0, [], 1]);
    expect(audit.stderr).toContain("1 draft left out: only the owner reads it.");
    const made = await run(route, ["gmail-draft.ts", ...BODY, ...FROM, ...TO, "--subject", "The plan"]);
    expect(made.code).toBe(3); // r2 lingers, in the open
    expect(JSON.parse(made.stdout).superseded.map((d: { id: string }) => d.id)).toEqual(["r2"]);
    expect(made.all + audit.all).not.toContain("r1");
    g.labels = [];
    const broken = await run(route, ["gmail-drafts-audit.ts", "--account", "home"]);
    expect([broken.code, broken.stdout]).toEqual([2, ""]);
  });
});

test("attribution-parse.ts --token-cmd asks for the account as soon as one has closed labels", async () => {
  g.msgs = [a];
  const r = await run("direct", ["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"]);
  expect([r.code, r.stderr.includes("--account"), g.requests]).toEqual([1, true, []]);
});

// ── what closes a conversation ───────────────────────────────────────────────────────────────────

describe.each([...ROUTES])("what closes a conversation, %s", (route) => {
  const cases: Array<[name: string, mail: Msg[], shown: string]> = [
    ["no label", [a, later("b")], "a b"],
    ["the label on the message itself", [{ ...a, labels: ["L1"] }], ""],
    ["on another received message", [a, later("b", { labels: ["INBOX", "L1"] })], ""],
    ["only on a sent message", [a, later("b", { from: "me@example.net", labels: ["SENT", "L1"] })], ""],
    ["only on an old message", [a, later("z", { date: AT - 9000 * HOUR, labels: ["L1"] })], ""],
    ["on one of nine", [...Array.from({ length: 9 }, (_, i) => later(`m${i}`, i === 3 ? { labels: ["L1"] } : {})), { ...a, thread: "O" }], "a"],
    ["a label below it", [a, later("b", { labels: ["L2"] })], ""],
    ["names that are only similar", [a, later("b", { labels: ["L3", "L4", "L5"] })], "a b"],
    ["a conversation that this one answers", [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "P", labels: ["L1"] }], ""],
    ["a message without labels beside one that has some", [{ ...a, labels: [] }, later("b")], "a b"],
  ];
  test.each(cases)("%s", async (_name, mail, shown) => {
    g.msgs = mail;
    expect((await search(route)).ids).toBe(shown);
    expect((await search(route)).ids).toBe(shown); // with what the first run stored
    expect(await read(route)).toBe(shown.includes("a") ? "shown" : 5);
  });
  test("only on a draft", async () => {
    g.msgs = [a, { ...a, id: "o", thread: "O" }];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", labels: ["L1"] } }];
    for (let i = 0; i < 2; i++) expect((await search(route)).ids).toBe("o");
    expect(await read(route)).toBe(5);
    expect(await listDrafts(open(route), 20, () => {})).toEqual([]);
    g.drafts[0]!.msg.labels = [];
    expect((await search(route)).ids).toBe("a o");
    expect(await listDrafts(open(route), 20, () => {})).toHaveLength(1);
  });
  test("only on the draft of a conversation that this one answers", async () => {
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "P" }];
    g.drafts = [{ id: "r1", msg: { id: "d", thread: "P", labels: ["L1"] } }];
    for (let i = 0; i < 2; i++) expect((await search(route)).ids).toBe("");
    expect(await read(route)).toBe(5);
  });
  test("conversations are counted, not messages, together with those of the private-address list", async () => {
    list(`${BOSS}\n`);
    g.msgs = [{ ...a, labels: ["L1"] }, later("b"), later("c"), { id: "p", thread: "P", from: BOSS }, { id: "o", thread: "O" }];
    expect(await search(route)).toEqual({ ids: "o", left: [2, 0, 0] });
  });
  test("a closed label and an address both close, and neither opens what the other closes", async () => {
    list(`${BOSS}\n`);
    for (const over of [{ from: BOSS, labels: ["L1"] }, { from: BOSS }, { labels: ["L1"] }]) {
      g.msgs = [{ ...a, ...over }];
      expect(await read(route)).toBe(5);
    }
  });
});

// ── time ─────────────────────────────────────────────────────────────────────────────────────────

describe.each([...ROUTES])("a label that comes or goes, %s", (route) => {
  test("between two runs with a filled store", async () => {
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }, later("b"), { id: "p", thread: "P" }, { id: "o", thread: "O" }];
    expect((await search(route)).ids).toBe("a b o p");
    g.msgs[1]!.labels = ["INBOX", "L1"];
    expect((await search(route)).ids).toBe("o p");
    expect(await read(route)).toBe(5);
    // Taken off again: open at the next read. Then on the conversation it answers.
    g.msgs[1]!.labels = ["INBOX"];
    expect((await search(route)).ids).toBe("a b o p");
    g.msgs[2]!.labels = ["L1"];
    expect((await search(route)).ids).toBe("o");
    g.msgs[2]!.labels = ["INBOX"];
    expect((await search(route)).ids).toBe("a b o p");
  });

  test("there from the first run on, then taken off: no list keeps the conversation out", async () => {
    g.msgs = [{ ...a, labels: ["L1"] }, { id: "o", thread: "O" }, { id: "q", thread: "Q", refs: "<a@mail.example.net>" }];
    expect((await search(route)).ids).toBe("o");
    g.msgs[0]!.labels = ["INBOX"];
    expect((await search(route)).ids).toBe("a o q");
  });

  // Every request of a run is a moment at which the owner can set the label.
  test.each([false, true])("during the check, at any request before the last answer about the conversation; filled store: %p", async (stored) => {
    const mail = (): Msg[] => [{ ...a }, later("b")];
    const start = () => {
      Object.assign(g, { msgs: mail(), change: undefined, mcp: {} });
      if (!stored) forgetVerdicts();
    };
    start();
    await search(route);
    start();
    expect((await search(route)).ids).toBe("a b");
    // The names of the labels are read last. Before them, on the direct route, come the two messages at once, and each
    // says its own labels; on google-mcp the conversation as a whole.
    const last = g.requests.length - 2;
    expect(last).toBeGreaterThan(1);
    for (let at = 1; at <= last; at++) {
      start();
      let n = 0;
      // The label is there from the answer after this one on.
      const step = () => void (++n === at && (g.msgs = g.msgs.map((m) => ({ ...m, labels: ["INBOX", "L1"] }))));
      g.change = step;
      g.mcp.change = step;
      expect([at, (await search(route)).ids]).toEqual([at, ""]);
    }
  });
});

// ── labels that cannot be judged ─────────────────────────────────────────────────────────────────

describe.each([...ROUTES])("labels that cannot be judged, %s", (route) => {
  /** Nothing of the account is shown, and what is said about it. */
  const nothingShown = async (names?: readonly string[]) => {
    const e = await failure(search(route, names));
    expect(e).toBeInstanceOf(ClosedLabelsError);
    expect((e as ClosedLabelsError).exitCode).toBe(7);
    if (!names) expect(await read(route)).toBe(7);
    return (e as Error).message;
  };
  test("a deleted label, a renamed one, one whose child alone is left, and an empty answer, also with a filled store", async () => {
    g.msgs = [a];
    expect((await search(route)).ids).toBe("a");
    for (const labels of [LABELS.filter((l) => l.id !== "L1"), LABELS.map((l) => (l.id === "L1" ? { ...l, name: "New" } : l)), LABELS.filter((l) => l.id === "L2"), []]) {
      g.labels = labels;
      await nothingShown();
    }
  });
  test("one of two names is missing: the sentence gives its place, not the name", async () => {
    g.msgs = [a];
    const said = await nothingShown([CLOSED, "Gone name"]);
    expect([said.includes("entry 2"), said.includes("Gone name")]).toEqual([true, false]);
  });
  test.each<[string, (m: Record<string, unknown>) => void]>([
    ["left out of every answer", (m) => void delete m.labelIds],
    ["null", (m) => void (m.labelIds = null)],
    ["a text", (m) => void (m.labelIds = "INBOX")],
    ["a list with something else in it", (m) => void (m.labelIds = ["INBOX", 7])],
  ])("label ids: %s", async (_name, bend) => {
    g.msgs = [a, later("s", { thread: "S", labels: ["SENT"] })];
    expect((await search(route)).ids).toBe("a s");
    const bent = (v: unknown): void => {
      if (typeof v !== "object" || v === null) return;
      if ("labelIds" in v) bend(v as Record<string, unknown>);
      for (const x of Object.values(v)) bent(x);
    };
    g.change = (_what, answer) => (bent(answer), answer);
    g.mcp.change = (_tool, _args, answer) => (bent(answer), answer);
    await nothingShown();
  });
  test("a request for the labels that fails", async () => {
    g.msgs = [a];
    const no = () => new Response("{}", { status: 403 });
    g.change = (what) => (what.startsWith("labels") ? no() : undefined);
    g.mcp.change = (tool) => (tool === "list_labels" ? no() : undefined);
    await nothingShown();
  });
  test("messages without any label are shown once a sent message proves that Gmail gives labels", async () => {
    g.msgs = [{ ...a, labels: [] }, { id: "s", thread: "S", labels: ["SENT"] }];
    expect(await read(route)).toBe("shown");
    g.msgs.pop(); // nothing proves it
    forgetVerdicts();
    expect(await read(route)).toBe(7);
  });
});

// The review of pull request 86: the map of names is a snapshot, and labels can be made and moved while a run goes on.
describe.each([...ROUTES])("the names of the labels change during a run, %s", (route) => {
  const talk = (): Msg[] => [{ ...a, labels: ["INBOX", "L5"] }, { id: "o", thread: "O" }];
  test("a label is moved under a closed one, at any request of the run", async () => {
    g.msgs = talk();
    expect((await search(route)).ids).toBe("a o");
    const requests = g.requests.length;
    const start = () => {
      Object.assign(g, { labels: LABELS, change: undefined, mcp: {} });
      forgetVerdicts();
    };
    for (let at = 1; at < requests; at++) {
      start();
      let n = 0;
      const step = () => {
        if (++n === at) g.labels = LABELS.map((l) => (l.id === "L5" ? { ...l, name: `${CLOSED}/Moved` } : l));
      };
      g.change = step;
      g.mcp.change = step;
      const got = await search(route).then((r) => r.ids).catch((e: { exitCode?: number }) => String(e.exitCode));
      expect([at, got.includes("a")]).toEqual([at, false]);
    }
  });
  test("a label is made below a closed one and set, after the names were read: that conversation is left out, the other is shown", async () => {
    g.msgs = [{ ...a, labels: ["INBOX", "L9"] }, { id: "o", thread: "O" }];
    // The list never names it: made a moment later, or left out of the answer.
    expect(await search(route)).toEqual({ ids: "o", left: [0, 1, 0] });
    expect(await read(route)).toBe(7);
  });
  test("a name that goes away before the end stops the run", async () => {
    g.msgs = talk();
    let lists = 0;
    const gone = () => {
      if (++lists === 1) g.labels = LABELS.filter((l) => l.id !== "L1");
    };
    g.change = (what) => (what.startsWith("labels") ? gone() : undefined);
    g.mcp.change = (tool) => (tool === "list_labels" ? gone() : undefined);
    expect(await failure(search(route))).toBeInstanceOf(ClosedLabelsError);
  });
  test("a message that came with labels and comes without them a moment later is not taken for one without any", async () => {
    g.msgs = talk();
    const seen = new Map<string, number>();
    const strip = (answer: Record<string, any>) => {
      for (const m of [answer, ...(answer.messages ?? [])]) if (m.id === "a" && m.labelIds && seen.set("a", (seen.get("a") ?? 0) + 1).get("a")! > 1) delete m.labelIds;
      return answer;
    };
    g.change = (_what, answer) => strip(answer);
    g.mcp.change = (tool, _args, answer) => (tool === "search_threads" ? answer : strip(answer));
    expect(await search(route)).toEqual({ ids: "o", left: [0, 1, 0] });
  });
});

test("google-mcp: labels that the first lookup showed, and no later answer, leave the message unchecked; an empty list is like none", async () => {
  for (const gone of [undefined, []]) {
    g.msgs = [{ ...a, labels: ["INBOX", "L5"] }, { id: "s", thread: "S", labels: ["SENT"] }];
    g.mcp.change = (tool, args, answer) => {
      if (tool !== "get_thread" || args.threadId !== "A") return;
      for (const m of answer.messages) {
        if (gone) m.labelIds = gone;
        else delete m.labelIds;
      }
    };
    forgetVerdicts();
    expect(await read("google-mcp")).toBe(7);
  }
});
test("direct: the snippet that is shown is checked as well", async () => {
  list(`${BOSS}\n`);
  g.msgs = [a, { id: "o", thread: "O" }];
  g.change = (what, answer) => {
    if (what === "message" && answer.id === "a") answer.snippet = `ask ${BOSS}`;
  };
  for (const names of [[], [CLOSED]]) {
    expect(await search("direct", names)).toEqual({ ids: "o", left: [1, 0, 0] });
    expect(await failure(readEmail(open("direct", names), "a"))).toBeInstanceOf(PrivateMessageError);
  }
});

test("google-mcp: closed labels alone do not hide a conversation for its files, and an address does", async () => {
  const files = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
  g.msgs = [{ ...a, files }];
  g.drafts = [{ id: "r1", msg: { ...a, id: "d", files } }];
  expect((await search("google-mcp")).ids).toBe("a");
  list(`${BOSS}\n`);
  expect(await search("google-mcp")).toEqual({ ids: "", left: [0, 1, 0] });
});

test("google-mcp: a draft whose own answer names no labels, not even DRAFT, stops the run", async () => {
  g.msgs = [a];
  g.drafts = [{ id: "r1", msg: { ...a, id: "d", labels: null } }];
  expect(await failure(search("google-mcp"))).toBeInstanceOf(ClosedLabelsError);
});

// ── the setting, and what it costs ───────────────────────────────────────────────────────────────

describe("the setting", () => {
  const set = (o: unknown) => writeFileSync((process.env[ROUTES_ENV] = routes), JSON.stringify(o));
  test("stands beside the route, and beside the daily limit", () => {
    set({ office: { route: "direct", closed_labels: [CLOSED, "A/B"] }, home: { route: "google-mcp", closed_labels: ["C"], requests_a_day: 50_000 }, plain: "direct" });
    expect(["office", "home", "plain", "other"].map((n) => [routeOf(n), closedLabelsOf(n), dayLimitOf(n)])).toEqual([["direct", [CLOSED, "A/B"], 5000], ["google-mcp", ["C"], 50_000], ["direct", [], 5000], ["direct", [], 5000]]);
    expect(() => closedLabelsOf("OFFICE")).toThrow(RouteConfigError); // the same sign-in, without its labels
    expect(anySpecialAccount()).toBe(true);
    set({ plain: "direct" });
    expect(anySpecialAccount()).toBe(false);
  });
  test("anything else in its place stops every program", () => {
    for (const bad of [{ closed_labels: [CLOSED] }, { route: "direct" }, { route: "direct", closed_labels: [] }, { route: "direct", closed_labels: CLOSED }, { route: "direct", closed_labels: [" "] }, { route: "direct", closed_labels: [1] }, { route: "direct", closed_labels: null }, { route: "direct", closed_labels: [CLOSED], requests_a_day: 5000 }, { route: "direct", closed_label: [CLOSED] }]) {
      set({ office: bad });
      expect(() => routeOf("other")).toThrow(RouteConfigError);
    }
  });
  test("a source brings its closed labels itself, also when a caller hands over no list", async () => {
    g.msgs = [{ ...a, labels: ["L1"] }];
    const s = await screenThreads(new McpMailbox({ kind: "personal", client: connection(), list: withClosedLabels(null, [CLOSED]) }).source, [{ threadId: "A" }], null);
    expect([...s.private]).toEqual([["A", "labels"]]);
    expect(new PrivateMessageError("a", "labels").message).toBe("Refused: message a is in a conversation that only the owner reads.");
  });
});

describe("requests", () => {
  const mail = (): Msg[] => [a, later("b"), { id: "o", thread: "O" }];
  const asked = async (route: Route, names: string[]) => {
    await search(route, names);
    return g.requests.toSorted();
  };
  const times = (n: number, what: string): string[] => Array(n).fill(what);
  test("an account without the setting asks exactly what it asked before", async () => {
    g.msgs = mail();
    // As recorded with version 36.7.0.
    expect(await asked("direct", [])).toEqual([...times(3, "message"), "messages"]);
    expect(await asked("google-mcp", [])).toEqual([...times(3, "mcp get_message RAW"), ...times(2, "mcp get_thread METADATA_ONLY"), "mcp search_threads"]);
    list(`${BOSS}\n`);
    const urls: string[] = [];
    g.change = (_what, _answer, url) => void urls.push(url.search);
    expect(await asked("direct", [])).toEqual([...times(2, "full"), ...times(3, "message"), "messages", ...times(2, "metadata"), ...times(2, "minimal")]);
    expect(urls.filter((u) => u.includes("labelIds"))).toEqual([]);
    expect(await asked("google-mcp", [])).toEqual([...times(3, "mcp get_message RAW"), ...times(2, "mcp get_thread FULL_CONTENT"), ...times(2, "mcp get_thread METADATA_ONLY"), "mcp search_threads"]);
  });
  test("on google-mcp the setting costs two requests a run, one more for each draft, and eleven when no message shows a label", async () => {
    list(`${BOSS}\n`);
    g.msgs = mail();
    const cost = async (names: string[]) => (await search("google-mcp", names), counted);
    const twice = async (names: string[]) => (forgetVerdicts(), [await cost(names), await cost(names)]);
    const [first, again] = await twice([]);
    expect(await twice([CLOSED])).toEqual([first! + 2, again! + 2]);
    g.drafts = [{ id: "r1", msg: { ...a, id: "d" } }];
    const [draft] = await twice([]);
    expect((await twice([CLOSED]))[0]).toBe(draft! + 3);
    g.drafts = [];
    g.msgs = [{ ...a, labels: [] }, { id: "s", thread: "S", labels: ["SENT"], date: AT - 1 }];
    const one = async (names: string[]) => (forgetVerdicts(), await readEmail(open("google-mcp", names), "a"), counted);
    expect(await one([CLOSED])).toBe((await one([])) + 13);
  });
  test("on the direct route it costs three requests a run beside a list that is in force", async () => {
    list(`${BOSS}\n`);
    g.msgs = mail();
    const before = await asked("direct", []);
    expect((await asked("direct", [CLOSED])).filter((r) => !r.startsWith("labels"))).toEqual(before);
    expect(g.requests.length).toBe(before.length + 3);
  });
});
