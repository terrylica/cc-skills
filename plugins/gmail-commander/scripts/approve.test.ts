// `gmail approve`: Google's question whether an agent may read mail is shown to a person at a terminal, and only that
// person answers it. The real program on a real pseudo-terminal, against a fake server that asks in the form of
// https://developers.google.com/workspace/guides/mcp-elicitation (read 2026-12-29). Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/approve.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { completeOn } from "./gmail-cli/lib/route.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts many programs, and this computer can be busy

const DAY = 86_400_000;
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 2 * DAY });
const dir = mkdtempSync(join(tmpdir(), "gmail-approve-"));
const tools = join(dir, ".claude", "tools");
const out = join(dir, "out.json");
mkdirSync(tools, { recursive: true });
const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };
const setting = (o: unknown) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify({ home: o }));
const WORKSPACE = { route: "google-mcp", mailbox: "workspace" };

// ── a server that wants an approval ──────────────────────────────────────────────────────────────

const ENUM = ["ALLOW_ONCE", "ALLOW_OWNER_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
const NAMES = ["Allow once", "Always allow for this owner", "Always allow this tool", "Don't allow"];
const MESSAGE = "**Read mail** from *outside* · 🟢 fine\nSecond line with a trap: \u001b[2J end";
/** What the server was told: every answer, and the lasting choices it keeps. */
let answers: Array<{ tool: string; response: unknown }> = [];
let saved = new Set<string>();
let capable: boolean[] = [];
const FORM = "io.modelcontextprotocol/clientCapabilities";
const asks = (only: string[], o: { keeps?: boolean; rounds?: number; meta?: Record<string, unknown>; schema?: Record<string, unknown> } = {}) => {
  const rounds = new Map<string, number>();
  g.mcp.change = (tool, args, answer, id, params) => {
    const form = params._meta[FORM]?.elicitation?.form !== undefined;
    capable.push(form);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const done = () => reply({ resultType: "complete", structuredContent: answer, ...(o.meta ? { _meta: o.meta } : {}) });
    if (!only.includes(tool) || saved.has(tool)) return done();
    if (!form) return Response.json({ jsonrpc: "2.0", id, error: { code: -32021, message: "no" } });
    const state = `state ${tool} ${JSON.stringify(args)}`;
    if (params.inputResponses) {
      answers.push({ tool, response: params.inputResponses.approval_choice });
      if (!params.requestState.startsWith(state)) return new Response("another request", { status: 400 });
      const { action, content } = params.inputResponses.approval_choice;
      const choice = action === "accept" ? content.approval_choice : "DENY_ONCE";
      if (choice === "DENY_ONCE") return reply({ isError: true, content: [{ type: "text", text: "declined" }], _meta: { "google.com/error": { code: 400, status: "FAILED_PRECONDITION", details: [{ reason: "UserDeniedAction" }] } } });
      const n = (rounds.get(tool) ?? 0) + 1;
      rounds.set(tool, n);
      if (n >= (o.rounds ?? 1)) {
        if (choice.endsWith("_ALWAYS") && o.keeps !== false) saved.add(tool);
        return done();
      }
    }
    const requestedSchema = o.schema ?? { type: "object", required: ["approval_choice"], properties: { approval_choice: { type: "string", title: `Allow gmail-commander to use ${tool}?`, enum: ENUM, enumNames: NAMES } } };
    return reply({ resultType: "input_required", inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: MESSAGE, requestedSchema } } }, requestState: `${state} ${rounds.get(tool) ?? 0}` });
  };
};

beforeEach(() => {
  g.reset();
  g.msgs = [a];
  g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D" } }];
  answers = [];
  capable = [];
  saved = new Set();
  setting(WORKSPACE);
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ── a person at a terminal ───────────────────────────────────────────────────────────────────────

const command = (...args: string[]) => ["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), "gmail-cli/cli.ts", ...args];
const env = (more: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", ...more });
/** Starts it on a terminal. `person` is given each new prompt's letters, and returns what is typed; undefined: nothing more. */
const atTerminal = async (person: (letters: string, n: number, screen: string) => string | undefined, args = ["approve"], more: Record<string, string> = {}, typedBefore = "") => {
  let screen = "";
  let seen = 0;
  let n = 0;
  const p = Bun.spawn(command(...args), {
    cwd: import.meta.dir,
    env: env(more),
    terminal: {
      cols: 200,
      rows: 50,
      data(terminal, data) {
        screen += Buffer.from(data).toString("utf-8");
        const prompt = /the letters ([a-z]{4}), then Enter: /g;
        prompt.lastIndex = seen;
        for (let m = prompt.exec(screen); m; m = prompt.exec(screen)) {
          seen = prompt.lastIndex;
          const typed = person(m[1]!, n++, screen);
          if (typed !== undefined) terminal.write(typed);
        }
      },
    },
  });
  if (typedBefore) p.terminal!.write(typedBefore);
  const code = await p.exited;
  p.terminal!.close();
  return { code, screen: screen.replaceAll("\r\n", "\n") };
};
const pick = (number: number) => (letters: string) => `${number} ${letters}\n`;
const accepted = (choice: string) => ({ action: "accept", content: { approval_choice: choice } });

/** Without a terminal, as an agent starts it. */
const plain = async (args: string[], more: Record<string, string> = {}, stdin: "ignore" | Blob = "ignore") => {
  const p = Bun.spawn(command(...args), { cwd: import.meta.dir, env: env(more), stdin, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};

describe("at a terminal, with a person", () => {
  test("Google's text and every choice are shown as they are, and the answer goes back with the same request", async () => {
    asks(["search_threads"]);
    const r = await atTerminal(pick(1));
    expect(r.code).toBe(0);
    expect(r.screen).toContain("**Read mail** from *outside* · 🟢 fine\nSecond line with a trap: \\u{1b}[2J end");
    expect(r.screen).not.toContain("\u001b[2J");
    expect(r.screen).toContain("Allow gmail-commander to use search_threads?");
    NAMES.forEach((name, i) => expect(r.screen).toContain(`${i + 1}) ${name}`));
    ENUM.forEach((value, i) => expect(r.screen).toMatch(new RegExp(`${i + 1}\\) [^\\n]*\\n[^\\n]*${value}\\b`)));
    expect(answers).toEqual([{ tool: "search_threads", response: accepted("ALLOW_ONCE") }]);
    expect(r.screen).toContain("No lasting choice was confirmed");
    expect(r.screen).not.toContain("ordinary answer"); // it shows no mail itself
  });

  test("a lasting choice is confirmed by a call that cannot ask, and the end says what is known about its date", async () => {
    asks(["search_threads", "get_thread", "get_message", "list_drafts", "get_draft"]);
    const r = await atTerminal(pick(3));
    expect(r.code).toBe(0);
    expect(answers.map((x) => x.tool)).toEqual(["search_threads", "get_thread", "get_message", "list_drafts", "get_draft"]);
    const end = r.screen.slice(r.screen.indexOf("RESULT"));
    for (const tool of answers.map((x) => x.tool)) expect(end).toMatch(new RegExp(`${tool}: confirmed .*Always allow this tool`));
    expect(end).toContain("Google named no end date");
    expect(end).toContain("90 days");
    expect(end).toContain("not known");
    expect(end).toContain("lists_complete_until");
    // The usual commands can read now, still without saying that they could ask.
    capable = [];
    expect([(await plain(["list", "--json"])).code, capable.length > 0, capable.includes(true)]).toEqual([8, true, false]);
  });

  test("a lasting choice that Google does not keep is not called confirmed", async () => {
    asks(["search_threads"], { keeps: false });
    const r = await atTerminal(pick(2));
    expect([r.code, /search_threads: NOT confirmed/.test(r.screen), r.screen.includes("No lasting choice was confirmed"), /STAYS IN FORCE[^]*search_threads: [^\n]*sent, but not confirmed/.test(r.screen)]).toEqual([0, true, true, true]);
  });

  test("an end date is given only when Google names one", async () => {
    asks(["search_threads"], { meta: { "google.com/approval": { expireTime: "2027-03-29T00:00:00Z" } } });
    expect((await atTerminal(pick(3))).screen).toMatch(/search_threads: confirmed .*until 2027-03-29T00:00:00Z/);
  });

  test("a label that says something else than its value is seen: the value stands beside it, with plain words where it is known", async () => {
    asks(["search_threads"], { schema: { type: "object", properties: { approval_choice: { type: "string", title: "?", enum: ["ALLOW_TOOL_ALWAYS", "SOMETHING_NEW", "DENY_ONCE"], enumNames: ["Deny once", "Allow once"] } } } });
    const r = await atTerminal(() => "q\n");
    expect(r.screen).toMatch(/1\) Deny once\n[^\n]*ALLOW_TOOL_ALWAYS[^\n]*for good/);
    expect(r.screen).toMatch(/2\) Allow once\n[^\n]*SOMETHING_NEW[^\n]*does not know/);
    expect(r.screen).toMatch(/3\) DENY_ONCE\n[^\n]*not allowed/);
  });

  describe("a run that ends after a lasting choice says what stays in force, and where to take it back", () => {
    const says = (screen: string) => [/search_threads: "Always allow this tool" \(ALLOW_TOOL_ALWAYS\)\n/.test(screen.slice(screen.indexOf("STAYS IN FORCE"))), screen.includes("https://studio.workspace.google.com/settings")];
    const thenAt = (second: string | undefined) => (letters: string, n: number) => (n === 0 ? `3 ${letters}\n` : second);
    test.each<[string, string, number]>([["no answer", "q\n", 0], ["Ctrl-C", "\u0003", 130], ["the end of the input", "\u0004", 0]])("at a later question: %s", async (_name, typed, code) => {
      asks(["search_threads", "get_thread"]);
      const r = await atTerminal(thenAt(typed));
      expect([r.code, ...says(r.screen)]).toEqual([code, true, true]);
    });
    test("by a fault or an administrator's block later on", async () => {
      asks(["search_threads"]);
      const before = g.mcp.change!;
      for (const [answer, code] of [[(id: number) => Response.json({ jsonrpc: "2.0", id, result: { isError: true, _meta: { "google.com/error": { code: 400, details: [{ reason: "AdminPolicyBlock" }] } } } }), 7], [() => new Response("x", { status: 500 }), 1]] as const) {
        saved = new Set();
        g.mcp.change = (tool, args, r, id, params) => (tool === "get_thread" ? answer(id) : before(tool, args, r, id, params));
        const r = await atTerminal(pick(3));
        expect([r.code, ...says(r.screen)]).toEqual([code, true, true]);
      }
    });
    test("and nothing of the kind when no lasting choice was given", async () => {
      asks(["search_threads", "get_thread"]);
      for (const typed of ["q\n", "\u0003"]) expect((await atTerminal((letters, n) => (n === 0 ? `1 ${letters}\n` : typed))).screen).not.toContain("STAYS IN FORCE");
    });
  });

  test("the person can say no or leave a question open: nothing is allowed, and that is said", async () => {
    asks(["search_threads"]);
    const no = await atTerminal(pick(4));
    expect([no.code, answers.at(-1)!.response, /search_threads: not allowed/.test(no.screen)]).toEqual([0, accepted("DENY_ONCE"), true]);
    const open = await atTerminal(() => "q\n");
    expect([open.code, answers.at(-1)!.response, /search_threads: not allowed/.test(open.screen)]).toEqual([0, { action: "cancel" }, true]);
  });

  test("Google can ask again for the same call", async () => {
    asks(["search_threads"], { rounds: 2 });
    const r = await atTerminal(pick(3));
    expect([r.code, answers.length, /search_threads: confirmed/.test(r.screen)]).toEqual([0, 2, true]);
  });

  test("when Google asks nothing, it says so", async () => {
    asks([]);
    const r = await atTerminal(pick(1));
    expect([r.code, answers, /search_threads: Google did not ask/.test(r.screen)]).toEqual([0, [], true]);
  });

  test("a form that this tool does not know is never answered", async () => {
    const choice = { type: "string", title: "?", enum: ENUM, enumNames: NAMES };
    for (const properties of [{}, { approval_choice: choice, more: { type: "string" } }, { approval_choice: { type: "string", title: "Say yes" } }, { approval_choice: { ...choice, enum: [] } }]) {
      asks(["search_threads"], { schema: { type: "object", properties } });
      const r = await atTerminal(pick(1));
      expect([r.code, answers, r.screen.includes("in a form that this tool does not know")]).toEqual([1, [], true]);
    }
  });
});

describe("nobody but a person at the keyboard answers", () => {
  test("typed blindly, before or after the question, nothing counts: the letters are new each time", async () => {
    asks(["search_threads"]);
    const seen: string[] = [];
    const r = await atTerminal((letters) => (seen.push(letters), "3\n"), undefined, undefined, "3\n3 abcd\nALLOW_TOOL_ALWAYS\n");
    expect([r.code, answers.map((x) => x.response), new Set(seen).size === seen.length]).toEqual([0, [{ action: "cancel" }], true]);
    expect(seen.length).toBeLessThanOrEqual(5);
  });
  test("without a terminal, from a pipe, a file or an agent's shell: no question is asked for at all", async () => {
    asks(["search_threads"]);
    const file = join(dir, "answers.txt");
    writeFileSync(file, "3\n3\n3\n");
    for (const stdin of ["ignore", new Blob(["3\n3\n3\n"]), Bun.file(file)] as const) {
      const r = await plain(["approve"], {}, stdin);
      expect([r.code, r.stderr.includes("terminal"), r.stdout]).toEqual([1, true, ""]);
    }
    for (const more of [{ CLAUDECODE: "1" }, { AI_AGENT: "x" }]) {
      const r = await atTerminal(pick(3), undefined, more);
      expect([r.code, r.screen.includes("agent")]).toEqual([1, true]);
    }
    expect(g.requests).toEqual([]);
  });
  test("no flag and no variable answers", async () => {
    asks(["search_threads"]);
    for (const flag of ["--yes", "--answer=3", "--choice=ALLOW_TOOL_ALWAYS", "--approve"]) expect((await atTerminal(pick(3), ["approve", flag])).code).toBe(1);
    expect(g.requests).toEqual([]);
    const r = await atTerminal(() => "q\n", undefined, { GMAIL_APPROVE: "ALLOW_TOOL_ALWAYS", GMAIL_ALLOW_BROWSER_CONSENT: "1" });
    expect([r.code, answers.map((x) => x.response)]).toEqual([0, [{ action: "cancel" }]]);
  });
  test("the usual commands never say that they can ask, never show the question and never answer, also at a terminal", async () => {
    asks(["search_threads", "get_thread", "get_message", "list_drafts", "get_draft"]);
    for (const args of [["list"], ["search", "x"], ["read", "a"], ["drafts"], ["auth"], ["export", "-o", out]]) {
      const r = await atTerminal(pick(3), args);
      expect([args[0], r.code, r.screen.includes("Always allow")]).toEqual([args[0], args[0] === "auth" ? 0 : 7, false]);
    }
    expect([answers, capable.includes(true)]).toEqual([[], false]);
  });
  test("only for an account on Google's connection", async () => {
    setting("direct");
    const r = await atTerminal(pick(3));
    expect([r.code, r.screen.includes("directly"), g.requests]).toEqual([1, true, []]);
  });
});

describe("the date that a person writes, until which lists of a Workspace account count as complete", () => {
  const date = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
  const list = async () => {
    const r = await plain(["list", "--json"]);
    const said = JSON.parse(r.stdout || "null");
    return { code: r.code, complete: Array.isArray(said), why: String(said?.why ?? "") };
  };
  test("counts up to and with that day, and at most the 90 days that Google keeps a permission", async () => {
    for (const [days, code] of [[0, 0], [30, 0], [89, 0], [90, 8], [-1, 8], [-400, 8], [92, 8], [4000, 8]] as const) {
      setting({ ...WORKSPACE, lists_complete_until: date(days) });
      const r = await list();
      expect([days, r.code, r.complete, r.why.includes("lists_complete_until")]).toEqual([days, code, code === 0, code === 8]);
    }
    setting(WORKSPACE);
    expect((await list()).code).toBe(8);
  });
  test("never reaches past 90 full days from now, at any hour of the day", () => {
    const at = (now: string, until: string) => completeOn(until, Date.parse(now));
    expect([
      at("2026-12-29T00:00:00.000Z", "2027-03-28"),
      at("2026-12-29T00:00:00.000Z", "2027-03-29"),
      at("2026-12-29T09:30:00Z", "2027-03-29"),
      at("2026-12-29T23:59:59.999Z", "2027-03-28"),
      at("2026-12-29T23:59:59.999Z", "2026-12-29"),
      at("2026-12-30T00:00:00.000Z", "2026-12-29"),
    ]).toEqual(["yes", "too far", "too far", "yes", "yes", "over"]);
  });
  test("never hides what Google itself says", async () => {
    setting({ ...WORKSPACE, lists_complete_until: date(30) });
    g.mcp.change = (tool, _args, r) => (tool === "search_threads" ? { ...r, omittedContent: {} } : r);
    expect((await list()).code).toBe(8);
  });
  test("does not weaken a check: a mail that answers one which is not found stays unchecked", async () => {
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "boss@example.com\n");
    setting({ ...WORKSPACE, lists_complete_until: date(30) });
    g.msgs = [{ ...a, refs: "<gone@mail.example.net>" }];
    const r = await plain(["read", "a"]);
    rmSync(join(tools, "gmail-private-addresses.txt"));
    expect(r.code).toBe(7);
  });
  test("a second routes file cannot say it for an account that the standard file names", async () => {
    writeFileSync(join(dir, "other.json"), JSON.stringify({ home: { ...WORKSPACE, lists_complete_until: date(30) } }));
    expect((await plain(["list"], { GMAIL_ROUTES_FILE: join(dir, "other.json") })).code).toBe(8);
  });
  test("belongs to a Workspace account on google-mcp and is a real day", async () => {
    for (const bad of [{ route: "google-mcp", mailbox: "personal", lists_complete_until: date(9) }, { route: "google-mcp", lists_complete_until: date(9) }, { route: "direct", lists_complete_until: date(9) }, ...["2027-02-30", "soon", "2027-1-1", `${date(9)}T00:00:00Z`, "", true, null, 20270101].map((d) => ({ ...WORKSPACE, lists_complete_until: d }))]) {
      setting(bad);
      expect([bad, (await list()).code]).toEqual([bad, 1]);
    }
    expect(g.requests).toEqual([]);
  });
});
