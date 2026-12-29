// Google's MCP route shows only what was judged: each message and draft is read once, from one answer, and what
// a command prints is that same object. Here the mail changes at the worst moments.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-judged.test.ts
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listDrafts } from "./gmail-cli/lib/gmail-drafts.ts";
import { exportEmails, listEmails, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { PRIVATE_ADDRESSES_ENV, loadPrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

withoutStandardSettings();

const AT = Date.parse("2026-12-20T12:00:00Z");
const g = startFakeGmail({ subject: "Lunch", date: AT });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-judged-"));
const lines = (text: string) => writeFileSync(join(dir, "list.txt"), text);
const before = process.env[PRIVATE_ADDRESSES_ENV];
beforeEach(() => {
  g.reset();
  process.env[PRIVATE_ADDRESSES_ENV] = join(dir, "list.txt");
  lines("boss@example.com before 2026-12-01T00:00:00Z\nno-ai-domain corp.example\n");
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
  if (before === undefined) delete process.env[PRIVATE_ADDRESSES_ENV];
  else process.env[PRIVATE_ADDRESSES_ENV] = before;
});

const toFake = ((_url: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch;
const open = () => new McpMailbox({ kind: "personal", client: new McpClient({ token: async () => "made-up", day: { add: () => {} }, minute: limitWithoutWaiting(), fetch: toFake }), list: loadPrivateAddresses() });
const quiet = { onWithheld: () => {} };
const out = join(dir, "out.json");
const COMMANDS: Record<string, () => Promise<unknown>> = {
  list: () => listEmails(open().client(), { maxResults: 10, ...quiet }),
  search: () => searchEmails(open().client(), { query: "x", maxResults: 10, ...quiet }),
  read: () => readEmail(open().client(), "a"),
  export: async () => (await exportEmails(open().client(), { query: "x", maxResults: 10, outputPath: out, ...quiet }), readFileSync(out, "utf-8")),
  drafts: () => listDrafts(open().client(), 20, () => {}),
};
const file = { filename: "plan.pdf", type: "application/pdf", content: "%PDF" };
const SECRET: Partial<Msg> = { from: "x@corp.example", subject: "NO AI", body: "Quiet matter" };

for (const [name, run] of Object.entries(COMMANDS)) {
  test(`${name}: nothing is asked for after the verdict, and a change after it is not shown`, async () => {
    g.msgs = [{ id: "a", body: "An ordinary answer." }];
    g.drafts = [{ id: "r1", msg: { id: "d", thread: "o", from: "me@example.net", body: "An ordinary draft." } }];
    // The last question of a verdict is the second look at the thread, or at the drafts when there are any. Everything
    // changes right after it.
    const last = name === "drafts" ? "list_drafts" : "get_thread";
    let looks = 0;
    g.mcp.change = (tool) => {
      if (tool !== last || ++looks < 2) return;
      Object.assign(g.msgs[0]!, SECRET);
      Object.assign(g.drafts[0]!.msg, SECRET);
    };
    const said = JSON.stringify(await run());
    expect(said).toContain("An ordinary");
    expect(said).not.toContain("Quiet matter");
    expect(looks).toBe(2);
    expect(g.requests.at(-1)).toStartWith(`mcp ${last}`);
  });
}

test("a draft with a file that turns into a private one while it is read or shown", async () => {
  lines("no-ai-domain corp.example\n"); // without an address there is no date to ask for
  for (const tool of ["get_draft", "get_thread", "list_drafts"]) {
    for (const nth of [1, 2]) {
      g.msgs = [];
      g.drafts = [{ id: "r1", msg: { id: "d", thread: "o", from: "me@example.net", body: "See the plan.", files: [file] } }];
      let seen = 0;
      g.mcp.change = (t) => {
        if (t === tool && ++seen === nth) g.drafts[0]!.msg = { ...SECRET, id: "d2", thread: "o" };
      };
      expect([tool, nth, JSON.stringify(await COMMANDS.drafts!())]).toEqual([tool, nth, "[]"]);
    }
  }
});

test("a draft that holds or held a file is never cleared, whatever the list", async () => {
  const verdict = async () => (await screenThreads(open().source, [{ threadId: "o" }], loadPrivateAddresses())).unchecked.has("o");
  const mine = (over: Partial<Msg>) => (g.drafts = [{ id: "r1", msg: { id: "d", thread: "o", from: "me@example.net", ...over } }]);
  for (const list of ["boss@example.com\n", "boss@example.com before 2026-12-01T00:00:00Z\n", "no-ai-domain corp.example\n"]) {
    lines(list);
    mine({ files: [file] });
    expect([list, await verdict()]).toEqual([list, true]);
    mine({});
    expect([list, await verdict()]).toEqual([list, false]);
    // The raw form was refused, the next answer failed, and by then the file is gone.
    mine({ files: [file] });
    g.mcp.change = (_t, a) => {
      if (a.messageFormat !== "FULL_CONTENT") return;
      delete g.drafts[0]!.msg.files;
      return new Response("", { status: 503 });
    };
    expect([list, await verdict()]).toEqual([list, true]);
    g.mcp.change = undefined as never;
  }
});

test("the ids of a draft come from the answer that holds its content", async () => {
  g.drafts = [{ id: "r1", msg: { id: "d", thread: "o", from: "me@example.net" } }];
  for (const wrong of [{ id: "r2" }, { messageId: "other" }, { messageId: undefined }, { threadId: "elsewhere" }, { threadId: undefined }]) {
    g.mcp.change = (t, _a, r) => (t === "get_draft" ? { ...r, ...wrong } : r);
    const s = await screenThreads(open().source, [{ threadId: "o" }], loadPrivateAddresses());
    expect([wrong, s.unchecked.has("o"), await COMMANDS.drafts!()]).toEqual([wrong, true, []]);
  }
});

test("without a verdict nothing is shown, and what is shown cannot be changed", async () => {
  g.msgs = [{ id: "a" }];
  const mailbox = open();
  await mailbox.source.headers("t");
  await expect(mailbox.getMessage("a")).rejects.toThrow();
  const list = loadPrivateAddresses();
  await screenThreads(mailbox.source, [{ threadId: "t" }], list);
  const first = JSON.stringify(await mailbox.getMessage("a"));
  const shown = (await mailbox.getMessage("a")) as { payload: { headers: Array<{ value: string }> } };
  try {
    shown.payload.headers[0]!.value = "changed";
  } catch {
    // frozen
  }
  expect(JSON.stringify(await mailbox.getMessage("a"))).toBe(first);
});
