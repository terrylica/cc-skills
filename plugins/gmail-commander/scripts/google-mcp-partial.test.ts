// Google's MCP server can leave out mail, or refuse a call, because it wants a person's approval. The programs must never
// pass that off as everything there is. The real programs against a fake server, with made-up mail and answers in the
// form of https://developers.google.com/workspace/guides/mcp-elicitation (read 2026-12-28).
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-partial.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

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
  test("a personal account: complete, in the form it always had", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d", thread: "D" } }];
    for (const [name, args] of Object.entries(LISTS)) {
      const plain = await run(PERSONAL, ...args);
      const json = await run(PERSONAL, ...args, "--json");
      expect([name, plain.code, json.code, Array.isArray(JSON.parse(json.stdout)), /complete/.test(plain.all + json.all)]).toEqual([name, 0, 0, true, false]);
    }
  });

  test("a Workspace account: never certain, with results and without any", async () => {
    for (const mail of [[a], []]) {
      g.msgs = mail;
      g.drafts = mail.map((m) => ({ id: "r1", msg: { ...m, id: "d", thread: "D" } }));
      for (const [name, args] of Object.entries(LISTS)) {
        const plain = await run(WORKSPACE, ...args);
        expect([name, plain.code, plain.stdout.includes("not certain that this is complete")]).toEqual([name, 8, true]);
        const json = await run(WORKSPACE, ...args, "--json");
        const said = JSON.parse(json.stdout);
        expect([name, json.code, said.complete, said.why.length > 0, said.results.length]).toEqual([name, 8, false, true, mail.length]);
        expect(json.stderr).toContain("not certain that this is complete");
      }
    }
  });

  test.each(UNSAID)("an account that does not say what it is counts as not certain, and the line names the setting: %s", async (_name, setting) => {
    for (const mail of [[a], []]) {
      g.msgs = mail;
      for (const args of [LISTS.list!, LISTS.search!]) {
        const plain = await run(setting, ...args);
        expect([plain.code, plain.stdout.includes('"mailbox"'), plain.stdout.includes("gmail-routes.json"), plain.stdout.includes("not certain that this is complete")]).toEqual([8, true, true, true]);
        const json = await run(setting, ...args, "--json");
        expect([json.code, JSON.parse(json.stdout).complete, JSON.parse(json.stdout).why.includes('"mailbox"')]).toEqual([8, false, true]);
      }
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
  test("a mail that answers one which is not found stays unchecked, and an ordinary one is read", async () => {
    writeFileSync(list, "boss@example.com\n");
    g.msgs = [{ ...a, refs: "<gone@mail.example.net>" }, b];
    expect((await run(PERSONAL, CLI, "read", "a")).code).toBe(0);
    for (const setting of [WORKSPACE, "google-mcp"]) {
      for (let i = 0; i < 2; i++) expect((await run(setting, CLI, "read", "a")).code).toBe(7);
      for (let i = 0; i < 2; i++) expect((await run(setting, CLI, "read", "b")).code).toBe(0);
    }
  });
});

test("the setting belongs to google-mcp and is one of the two words", async () => {
  for (const bad of [{ route: "direct", mailbox: "workspace" }, { route: "google-mcp", mailbox: "Personal" }, { route: "google-mcp", mailbox: true }, { route: "google-mcp", mailbox: null }, { route: "google-mcp", workspace: true }]) {
    const r = await run(bad, ...LISTS.list!);
    expect([r.code, g.requests]).toEqual([1, []]);
  }
});
