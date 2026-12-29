// Google's MCP server can leave out mail, or refuse a call, because it wants a person's approval. The programs must never
// pass that off as everything there is. The real programs against a fake server, with made-up mail and answers in the
// form of https://developers.google.com/workspace/guides/mcp-elicitation (read 2026-12-28).
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-partial.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts many programs, and this computer can be busy

const SECRET = "Quiet matter";
const g = startFakeGmail({ subject: SECRET, date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-partial-"));
const list = join(dir, "list.txt");
const out = join(dir, "out.json");
beforeEach(() => {
  g.reset();
  rmSync(list, { force: true });
  rmSync(join(dir, ".claude"), { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const PERSONAL = { route: "google-mcp", mailbox: "personal" };
const WORKSPACE = { route: "google-mcp", mailbox: "workspace" };
/** Accounts that do not say what they are: the plain form, and entries that hold something else. */
const UNSAID: Array<[string, unknown]> = [["the plain form", "google-mcp"], ["an entry with a limit", { route: "google-mcp", requests_a_day: 9000 }]];
const run = async (setting: unknown, ...args: string[]) => {
  writeFileSync(join(dir, "routes.json"), JSON.stringify({ home: setting }));
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", GMAIL_ROUTES_FILE: join(dir, "routes.json"), GMAIL_PRIVATE_ADDRESSES_FILE: list },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};
const CLI = "gmail-cli/cli.ts";
const LISTS: Record<string, string[]> = { list: [CLI, "list"], search: [CLI, "search", "x"], drafts: [CLI, "drafts"] };
const a: Msg = { id: "a", thread: "A", body: "An ordinary answer." };
const b: Msg = { ...a, id: "b", thread: "B" };

/** The two refusals as Google's page shows them. */
const blocked = (id: number, status = 200) =>
  Response.json({ jsonrpc: "2.0", id, error: { code: -32021, message: `Action could not be completed. ${SECRET}`, data: { requiredCapabilities: { elicitation: { form: {} } } } } }, { status });
const ADMIN = "Action could not be completed. Your administrator has blocked third-party agents from performing this action.";
const byAdmin = (id: number, meta: boolean) =>
  Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      isError: true,
      content: [{ type: "text", text: ADMIN }],
      ...(meta ? { _meta: { "google.com/error": { code: 400, message: ADMIN, status: "FAILED_PRECONDITION", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "AdminPolicyBlock", domain: "mcp.googleapis.com" }] } } } : {}),
    },
  });

describe("a list that may not be complete says so in every form", () => {
  test.each(Object.entries(LISTS))("a personal account: complete, in the form it always had: %s", async (_name, args) => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D" } }];
    const plain = await run(PERSONAL, ...args);
    const json = await run(PERSONAL, ...args, "--json");
    expect([plain.code, json.code, Array.isArray(JSON.parse(json.stdout)), /complete/.test(plain.all + json.all)]).toEqual([0, 0, true, false]);
  });

  test.each(Object.entries(LISTS))("a Workspace account: never certain, with results and without any: %s", async (_name, args) => {
    for (const mail of [[a], []]) {
      g.msgs = mail;
      g.drafts = mail.map((m) => ({ id: "r1", msg: { ...m, id: "d", thread: "D" } }));
      const plain = await run(WORKSPACE, ...args);
      expect([plain.code, plain.stdout.includes("not certain that this is complete")]).toEqual([8, true]);
      const json = await run(WORKSPACE, ...args, "--json");
      const said = JSON.parse(json.stdout);
      expect([json.code, said.complete, said.why.length > 0, said.results.length]).toEqual([8, false, true, mail.length]);
      expect(json.stderr).toContain("not certain that this is complete");
    }
  });

  test.each(UNSAID.flatMap(([name, setting]) => (["list", "search"] as const).map((l) => [name, l, setting] as const)))("an account that does not say what it is counts as not certain, and the line names the setting: %s, %s", async (_name, l, setting) => {
    for (const mail of [[a], []]) {
      g.msgs = mail;
      const plain = await run(setting, ...LISTS[l]!);
      expect([plain.code, plain.stdout.includes('"mailbox"'), plain.stdout.includes("gmail-routes.json"), plain.stdout.includes("not certain that this is complete")]).toEqual([8, true, true, true]);
      const json = await run(setting, ...LISTS[l]!, "--json");
      expect([json.code, JSON.parse(json.stdout).complete, JSON.parse(json.stdout).why.includes('"mailbox"')]).toEqual([8, false, true]);
    }
  });
  test("the direct route needs no such setting", async () => {
    g.msgs = [a];
    for (const setting of ["direct", { route: "direct", closed_labels: ["Board Prep"] }]) {
      const r = await run(setting, ...LISTS.list!, "--json");
      expect([r.code, Array.isArray(JSON.parse(r.stdout))]).toEqual([0, true]);
    }
  });

  test("export: the file keeps its form, and the program says it", async () => {
    g.msgs = [a];
    const r = await run(WORKSPACE, CLI, "export", "-q", "x", "-o", out);
    expect([r.code, r.stderr.includes("not certain that this is complete"), JSON.parse(readFileSync(out, "utf-8")).length]).toEqual([8, true, 1]);
  });

  test.each([
    ["with a count", { omittedReasonCounts: [{ omittedCount: 2 }] }, "at least 2"],
    ["without one", {}, "left out"],
  ])("Google names what its filters left out, %s: known to be incomplete, on any account", async (_name, omittedContent, words) => {
    g.msgs = [a];
    g.mcp.change = (tool, _args, r) => (tool === "search_threads" ? { ...r, omittedContent } : r);
    const plain = await run(PERSONAL, ...LISTS.search!);
    expect([plain.code, plain.stdout.includes("ordinary answer"), plain.stdout.includes(words)]).toEqual([8, true, true]);
    const json = await run(PERSONAL, ...LISTS.search!, "--json");
    expect([json.code, JSON.parse(json.stdout).complete]).toEqual([8, false]);
  });
});

describe("a call that Google refuses for want of an approval", () => {
  const refusals: Array<[string, (id: number) => Response, string]> = [
    ["error -32021", (id) => blocked(id), "approval"],
    ["error -32021 with HTTP 400", (id) => blocked(id, 400), "approval"],
    ["a question to a person", (id) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "input_required", inputRequests: {}, requestState: SECRET } }), "approval"],
    ["the administrator's block", (id) => byAdmin(id, true), "administrator"],
    ["the same, without the structured part", (id) => byAdmin(id, false), "administrator"],
  ];
  test.each(refusals)("%s: nothing is called empty, exit 7, and none of Google's words", async (_name, answer, word) => {
    g.msgs = [a];
    g.mcp.change = (_tool, _args, _r, id) => answer(id);
    for (const args of [LISTS.list!, LISTS.search!, LISTS.drafts!, [CLI, "read", "a"], [CLI, "search", "x", "--json"], ["attribution-parse.ts", "--id", "a", "--account", "home"]]) {
      const r = await run(PERSONAL, ...args);
      expect([args[1], r.code, r.stdout, r.stderr.includes(word), r.all.includes(SECRET)]).toEqual([args[1], 7, "", true, false]);
    }
  });

  test("one conversation of a list, with a private list in force: left out, and the list is not called complete", async () => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [a, b];
    g.mcp.change = (tool, args, r, id) => (tool === "get_thread" && args.threadId === "B" ? blocked(id) : r);
    const search = await run(PERSONAL, ...LISTS.search!, "--json");
    const said = JSON.parse(search.stdout);
    expect([search.code, said.complete, said.results.map((m: Msg) => m.id)]).toEqual([8, false, ["a"]]);
    const read = await run(PERSONAL, CLI, "read", "b");
    expect([read.code, read.stderr.includes("approval"), read.stderr.includes("Try again")]).toEqual([7, true, false]);
    expect((await run(PERSONAL, CLI, "read", "a")).code).toBe(0);
  });
});

describe("a search that finds nothing proves nothing on a Workspace account, or on one that does not say what it is", () => {
  const mails = () => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [{ ...a, refs: "<gone@mail.example.net>" }, b];
  };
  test("a personal account reads a mail that answers one which is not found", async () => {
    mails();
    expect((await run(PERSONAL, CLI, "read", "a")).code).toBe(0);
  });
  test.each([["a Workspace account", WORKSPACE], ["one that does not say what it is", "google-mcp"]].flatMap(([name, setting]) => [["a mail that answers one which is not found stays unchecked", name, "a", 7, setting], ["an ordinary one is read", name, "b", 0, setting]]) as Array<[string, string, string, number, unknown]>)("%s, now and from a stored verdict: %s", async (_says, _name, id, code, setting) => {
    mails();
    for (let i = 0; i < 2; i++) expect([i, (await run(setting, CLI, "read", id)).code]).toEqual([i, code]);
  });
});

describe("whatever a run could not check is missing from the list, and the list says so", () => {
  const HOUR = 3_600_000;
  const parent = "<parent@mail.example.net>";
  /** Each gives one conversation that cannot be checked, B, beside an ordinary one, A. */
  const causes: Array<[string, () => void]> = [
    ["the search for a mail that is answered left something out", () => {
      g.msgs = [a, { ...b, refs: parent }];
      g.mcp.change = (tool, args, r) => (tool === "search_threads" && String(args.query).includes("rfc822msgid:") ? { ...r, omittedContent: { omittedReasonCounts: [{ omittedCount: 1 }] } } : r);
    }],
    ["the list of drafts did, deep inside", () => {
      g.msgs = [a, b];
      g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "B" } }];
      g.mcp.change = (tool, _args, r) => (tool === "list_drafts" ? { drafts: r.drafts.map((d: object) => ({ ...d, omittedContent: {} })) } : r);
    }],
    ["the number of messages does not fit", () => {
      g.msgs = [a, b];
      g.mcp.change = (tool, args, r) => (tool === "get_thread" && args.threadId === "B" ? { ...r, messageCount: 7 } : r);
    }],
    ["one message is refused", () => {
      g.msgs = [a, b];
      g.mcp.change = (tool, args, r, id) => (tool === "get_message" && args.messageId === "b" ? Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: SECRET }], _meta: { "google.com/error": { code: 403, status: "PERMISSION_DENIED" } } } }) : r);
    }],
  ];
  const EACH = causes.flatMap(([name, set]) => (["list", "search"] as const).flatMap((l) => ([false, true] as const).map((json) => [name, l, json ? "with --json" : "as text", json, set] as const)));
  test.each(EACH)("%s: exit 8 with a %s %s", async (_name, l, _form, json, set) => {
    writeFileSync(list, "boss@example.com\n");
    set();
    const r = await run(PERSONAL, ...LISTS[l]!, ...(json ? ["--json"] : []));
    if (json) expect([r.code, JSON.parse(r.stdout).complete, JSON.parse(r.stdout).results.map((m: Msg) => m.id)]).toEqual([8, false, ["a"]]);
    else expect([r.code, r.stdout.includes("ID: a"), r.stdout.includes("ID: b"), r.stdout.includes("could not be checked")]).toEqual([8, true, false, true]);
  });
  test.each(causes)("%s: 7 for a direct read, also after a list", async (_name, set) => {
    writeFileSync(list, "boss@example.com\n");
    set();
    expect([(await run(PERSONAL, ...LISTS.list!)).code, (await run(PERSONAL, CLI, "read", "b")).code]).toEqual([8, 7]);
  });
  test.each(causes)("%s: exit 8 with an export", async (_name, set) => {
    writeFileSync(list, "boss@example.com\n");
    set();
    const file = await run(PERSONAL, CLI, "export", "-q", "x", "-o", out);
    expect([file.code, JSON.parse(readFileSync(out, "utf-8")).length]).toEqual([8, 1]);
  });
  test.each(causes)("%s: with nothing else there the list is empty, and still no \"nothing found\"", async (_name, set) => {
    writeFileSync(list, "boss@example.com\n");
    set();
    g.msgs = g.msgs.filter((m) => m.id !== "a");
    const empty = await run(PERSONAL, ...LISTS.list!, "--json");
    expect([empty.code, JSON.parse(empty.stdout).complete, JSON.parse(empty.stdout).results]).toEqual([8, false, []]);
  });

  test("the drafts too, and the same on the direct route", async () => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D" } }];
    g.mcp.change = (tool, args, r) => (tool === "get_thread" && args.threadId === "D" ? { ...r, messageCount: 7 } : r);
    const drafts = await run(PERSONAL, ...LISTS.drafts!, "--json");
    expect([drafts.code, JSON.parse(drafts.stdout).complete, JSON.parse(drafts.stdout).results]).toEqual([8, false, []]);
    g.failing = { on: "minimal", status: 404 };
    for (const args of Object.values(LISTS)) {
      const r = await run("direct", ...args, "--json");
      expect([args[1], r.code, JSON.parse(r.stdout).complete, JSON.parse(r.stdout).results]).toEqual([args[1], 8, false, []]);
    }
  });

  test("what a rule leaves out stays a complete answer with its count, now and from a stored verdict", async () => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [a, { ...b, from: "boss@example.com" }];
    for (let i = 0; i < 2; i++) {
      const r = await run(PERSONAL, ...LISTS.list!, "--json");
      expect([r.code, JSON.parse(r.stdout).map((m: Msg) => m.id), r.stderr.includes("1 message left out")]).toEqual([0, ["a"], true]);
    }
  });

  test("mail that stays hidden because Google hides its headers is no rule: exit 8, now and from a stored verdict", async () => {
    writeFileSync(list, `boss@example.com before ${new Date(Date.now() - HOUR).toISOString().slice(0, 19)}Z\n`);
    g.msgs = [a, { ...b, files: [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }] }];
    for (let i = 0; i < 2; i++) {
      const r = await run(PERSONAL, ...LISTS.list!, "--json");
      expect([i, r.code, JSON.parse(r.stdout).complete, JSON.parse(r.stdout).results.map((m: Msg) => m.id)]).toEqual([i, 8, false, ["a"]]);
    }
  });

  describe("each cause has a sentence of its own and is counted by itself: only a passing fault says that trying again helps", () => {
    const files = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
    const FILES = "because Google hides headers of mail with files. This lasts, and trying again does not help";
    const PASSING = "Try again in a minute";
    beforeEach(() => {
      writeFileSync(list, "boss@example.com\n");
      g.msgs = [a, { ...b, files }, { ...a, id: "f", thread: "F", files }];
    });
    /** Beside a passing fault, and one that needs an approval. */
    const more = () => {
      g.msgs = [...g.msgs, { ...a, id: "c", thread: "C" }, { ...a, id: "e", thread: "E" }];
      g.mcp.change = (tool, args, r, id) => (tool !== "get_thread" ? r : args.threadId === "C" ? { ...r, messageCount: 7 } : args.threadId === "E" ? blocked(id) : r);
    };
    test("hidden headers, now and from a stored verdict", async () => {
      for (let i = 0; i < 2; i++) {
        const r = await run(PERSONAL, ...LISTS.list!);
        expect([i, r.code, r.stderr.includes(`2 messages left out: could not be checked for private addresses, ${FILES}`), r.stderr.includes("Reading one of them says why"), r.all.includes(PASSING)]).toEqual([i, 8, true, true, false]);
      }
    });
    test("together with the others, after a list without them and from a stored verdict", async () => {
      expect((await run(PERSONAL, ...LISTS.list!)).code).toBe(8);
      more();
      for (let i = 0; i < 2; i++) {
        const { stderr } = await run(PERSONAL, ...LISTS.list!);
        expect([i, stderr.includes(`2 messages left out: could not be checked for private addresses, ${FILES}`), /1 message left out: [^\n]*Gmail did not answer every check\. Try again in a minute/.test(stderr), /1 message left out: [^\n]*approval[^\n]*does not help/.test(stderr)]).toEqual([i, true, true, true]);
      }
    });
    test("a direct read after a list", async () => {
      more();
      expect((await run(PERSONAL, ...LISTS.list!)).code).toBe(8);
      const read = await run(PERSONAL, CLI, "read", "b");
      expect([read.code, read.stderr.includes("Google hides headers of mail with files"), read.stderr.includes("does not help"), read.stderr.includes(PASSING), read.stderr.includes("does not say that it is private")]).toEqual([7, true, true, false, true]);
      expect((await run(PERSONAL, CLI, "read", "c")).stderr).toContain(PASSING);
    });
  });
  test("the same for a draft with a file, for a hidden header that could name the company, and for a draft check", async () => {
    const files = [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }];
    writeFileSync(list, "boss@example.com\nno-ai-domain corp.example\n");
    g.drafts = [1, 2].map((n) => ({ id: `r100000000000${n}`, msg: { ...a, id: `d${n}`, thread: `D${n}`, from: "me@example.net", to: "ann@example.net", date: Date.now() - n * HOUR, files } }));
    const drafts = await run(PERSONAL, ...LISTS.drafts!);
    expect([drafts.code, drafts.stderr.includes("2 drafts left out"), drafts.stderr.includes("does not help"), drafts.all.includes("Try again")]).toEqual([8, true, true, false]);
    const audit = await run(PERSONAL, "gmail-drafts-audit.ts", "--account", "home");
    expect([audit.code, audit.stderr.includes("does not help"), audit.all.includes("Try again")]).toEqual([2, true, false]);
    writeFileSync(list, "no-ai-domain corp.example\n");
    g.drafts = [];
    g.msgs = [{ ...b, subject: "NO AI", files }];
    const r = await run(PERSONAL, ...LISTS.list!);
    expect([r.code, r.stderr.includes("does not help"), r.all.includes("Try again")]).toEqual([8, true, false]);
  });

  test("a mail that answers one which is not found, where that proves nothing: trying again at once does not help either", async () => {
    writeFileSync(list, "boss@example.com\n");
    const WHY = "the mail that it answers was not found";
    const said = (r: { code: number; all: string }) => [r.code, r.all.includes(WHY), r.all.includes("Try again in a minute")];
    g.msgs = [{ ...a, refs: "<gone@mail.example.net>" }];
    for (const args of [LISTS.list!, [CLI, "read", "a"]]) expect([args[1], ...said(await run(WORKSPACE, ...args))]).toEqual([args[1], args[1] === "read" ? 7 : 8, true, false]);
    g.msgs = [{ ...a, refs: "<gone@mail.example.net>", date: Date.now() - 60_000 }];
    expect(said(await run(PERSONAL, ...LISTS.list!))).toEqual([8, true, false]);
  });

  test("something left out deep inside the answer to the list itself", async () => {
    g.msgs = [a];
    g.mcp.change = (tool, _args, r) => (tool === "search_threads" ? { threads: r.threads.map((t: object) => ({ ...t, omittedContent: { omittedReasonCounts: [{ omittedCount: 3 }] } })) } : r);
    const r = await run(PERSONAL, ...LISTS.search!, "--json");
    expect([r.code, JSON.parse(r.stdout).why.includes("at least 3")]).toEqual([8, true]);
  });
});

describe("what Google says in an error", () => {
  const refusal = (id: number, status: unknown) => Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [], _meta: { "google.com/error": { code: 400, status } } } });
  test("only words of Google's fixed list are printed", async () => {
    g.msgs = [a];
    for (const [status, word] of [["PERMISSION_DENIED", "PERMISSION_DENIED"], ["QUIET_MATTER", "unknown"], [SECRET, "unknown"]]) {
      g.mcp.change = (_tool, _args, _r, id) => refusal(id, status);
      const r = await run(PERSONAL, ...LISTS.list!);
      expect([r.code, r.stdout, r.stderr.includes(`(${word})`), /QUIET|Quiet/.test(r.all)]).toEqual([1, "", true, false]);
    }
  });
  test.each([
    ["error", { error: { code: 403, status: "PERMISSION_DENIED", message: SECRET } }, 1],
    ["errors", { errors: [{ message: SECRET }] }, 1],
    ["a word instead of an object", { error: SECRET }, 1],
    ["the administrator's block", { error: { details: [{ reason: "AdminPolicyBlock" }] } }, 7],
  ])("an error inside the answer is an error, never an empty list: %s", async (_name, content, code) => {
    for (const form of [{ structuredContent: content }, { content: [{ type: "text", text: JSON.stringify(content) }] }]) {
      g.mcp.change = (_tool, _args, _r, id) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...form } });
      for (const args of Object.values(LISTS)) {
        const r = await run(PERSONAL, ...args);
        expect([args[1], r.code, r.stdout, r.all.includes(SECRET)]).toEqual([args[1], code, "", false]);
      }
    }
  });
});

describe("answers that contradict themselves: any sign of an error wins", () => {
  const text = (v: unknown) => [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }];
  const denied = { code: 403, status: "PERMISSION_DENIED", message: SECRET };
  test.each<[string, Record<string, unknown>]>([
    ["an empty answer with an error in the text", { structuredContent: {}, content: text({ error: denied }) }],
    ["the same in words", { structuredContent: {}, content: text(`Permission denied: ${SECRET}`) }],
    ["the same in the second text", { structuredContent: {}, content: [...text({}), ...text({ error: denied })] }],
    ["an error beside the content", { error: denied, content: text({}) }],
    ["an error beside an empty answer", { error: denied, structuredContent: {} }],
    ["the structured error without isError", { structuredContent: {}, content: text({}), _meta: { "google.com/error": denied } }],
    ["isError beside a full answer", { isError: true, structuredContent: { threads: [] }, content: text({}) }],
    ["isError inside the answer", { structuredContent: { isError: true } }],
    ["a result type that says so", { resultType: "error", structuredContent: {} }],
  ])("%s", async (_name, result) => {
    g.mcp.change = (_tool, _args, _r, id) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
    for (const args of Object.values(LISTS)) {
      const r = await run(PERSONAL, ...args, "--json");
      expect([args[1], r.code, r.stdout, r.all.includes(SECRET)]).toEqual([args[1], 1, "", false]);
    }
  });
  test("mail that speaks of errors is no sign of one, and neither is an empty mailbox", async () => {
    g.msgs = [{ ...a, subject: "Error: access denied", body: '{"error": "denied"}' }];
    expect((await run(PERSONAL, CLI, "read", "a")).stdout).toContain("denied");
    expect((await run(PERSONAL, ...LISTS.list!)).code).toBe(0);
    g.msgs = [];
    for (const none of [{}, { errors: [], isError: false, error: null }]) {
      g.mcp.change = () => none;
      const r = await run(PERSONAL, ...LISTS.list!, "--json");
      expect([r.code, JSON.parse(r.stdout)]).toEqual([0, []]);
    }
  });
});

test.each([["without a private list", ""], ["with one", "boss@example.com\n"]])("a conversation that is found, but of which Google names no message, makes the list incomplete: %s", async (_name, lines) => {
  if (lines) writeFileSync(list, lines);
  for (const mail of [[b], [a, b]]) {
    g.msgs = mail;
    g.mcp.change = (tool, _args, r) => (tool === "search_threads" && r.threads ? { threads: r.threads.map((t: { id: string }) => (t.id === "B" ? { id: "B", messageCount: 1 } : t)) } : r);
    const r = await run(PERSONAL, ...LISTS.list!, "--json");
    expect([r.code, JSON.parse(r.stdout).complete, JSON.parse(r.stdout).results.map((m: Msg) => m.id), JSON.parse(r.stdout).why.includes("1 conversation")]).toEqual([8, false, mail.length === 1 ? [] : ["a"], true]);
  }
});

describe("a parent that was not found is looked for again in every run, also when the verdict was stored", () => {
  const hiddenParent: Msg = { id: "p", thread: "P", from: "boss@example.com", date: Date.now() - 72 * 3_600_000 };
  beforeEach(() => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }];
  });
  // In Spam: Google's search does not know it. The limit that docs/google-mcp-route.md names.
  const unknown = async (times: number) => {
    for (let i = 0; i < times; i++) expect((await run(PERSONAL, ...LISTS.list!)).code).toBe(0);
    // Out of Spam, or in the Trash, which the search covers.
    g.msgs = [...g.msgs, { ...hiddenParent, labels: ["TRASH"] }];
    g.forget();
  };
  test("by a list", async () => {
    await unknown(2);
    const r = await run(PERSONAL, ...LISTS.list!, "--json");
    expect([r.code, JSON.parse(r.stdout)]).toEqual([0, []]);
  });
  test("by a direct read", async () => {
    await unknown(1);
    expect((await run(PERSONAL, CLI, "read", "a")).code).toBe(5);
  });
});

test("the setting belongs to google-mcp and is one of the two words", async () => {
  for (const bad of [{ route: "direct", mailbox: "workspace" }, { route: "google-mcp", mailbox: "Personal" }, { route: "google-mcp", mailbox: true }, { route: "google-mcp", mailbox: null }, { route: "google-mcp", workspace: true }]) {
    const r = await run(bad, ...LISTS.list!);
    expect([r.code, g.requests]).toEqual([1, []]);
  }
});
