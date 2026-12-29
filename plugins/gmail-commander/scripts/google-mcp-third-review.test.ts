// The findings of the third review of Google's MCP route, each with made-up mail that the route once got wrong.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-third-review.test.ts
import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { getTokensDir } from "./gmail-cli/lib/config.ts";
import { McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, routeOf } from "./gmail-cli/lib/route.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

withoutStandardSettings();

const BOSS = "boss@example.com";
const g = startFakeGmail({ subject: "Lunch", date: Date.parse("2026-12-20T12:00:00Z") });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-third-"));
beforeEach(() => g.reset());
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const toFake = ((_url: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch;
const verdicts = async (lines: string, threads: string[]) => {
  const list = parsePrivateAddresses(lines);
  const client = new McpClient({ token: async () => "made-up", day: { add: () => {} }, minute: limitWithoutWaiting(), fetch: toFake });
  const mailbox = new McpMailbox({ kind: "personal", client, list });
  const s = await screenThreads(mailbox.source, threads.map((threadId) => ({ threadId })), list);
  return threads.map((t) => (s.private.has(t) ? "private" : s.unchecked.has(t) ? "unchecked" : "clear"));
};

for (const program of ["gmail draft-update", "gmail-draft.ts --replace"]) {
  for (const place of ["a thread of its own", "the thread it answers"]) {
    test(`1: ${program} makes a new draft and leaves the old one, in ${place}`, async () => {
      const reply = place === "the thread it answers";
      g.msgs = [{ id: "a", thread: "t" }];
      const old: Msg = { id: "d", thread: reply ? "t" : "o", from: "me@example.net", to: "carol@example.net", subject: "Old words", body: "Old text." };
      g.drafts = [{ id: "r999999999999", msg: { ...old } }];
      writeFileSync(join(dir, "routes.json"), '{"home":{"route":"google-mcp","mailbox":"personal"}}');
      writeFileSync(join(dir, "list.txt"), `${BOSS}\n`);
      writeFileSync(join(dir, "body.md"), "New text.\n");
      const mail = ["--to", "ann@example.net", "--from", "me@example.net", "--subject", "New", ...(reply ? ["--reply-to", "a"] : [])];
      const args = program === "gmail draft-update" ? ["gmail-cli/cli.ts", "draft-update", "r999999999999", ...mail, "--body", "New text."] : ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--replace", "r999999999999", ...mail];
      const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", GMAIL_ROUTES_FILE: join(dir, "routes.json"), GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "list.txt") },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const said = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("");
      // 3 is what gmail-draft.ts says whenever an earlier version still lingers.
      expect(await p.exited).toBe(program === "gmail draft-update" ? 0 : 3);
      expect(g.drafts.map((d) => d.msg.subject ?? "new")).toEqual(["Old words", "new"]);
      expect(g.drafts[0]!.msg).toEqual(old);
      expect(said).toContain("The old draft r999999999999 was not changed. The owner must delete it in Gmail before sending the new one.");
      for (const s of ["Old", "carol"]) expect(said.replace("The old draft", "")).not.toContain(s);
      expect(g.requests.filter((r) => /update_draft|DELETE/.test(r))).toEqual([]);
    });
  }
}

test("3: an old answer does not vouch for another answer to the same message", async () => {
  const answer = (id: string, thread: string, date: number): Msg => ({ id, thread, date, refs: "<p@mail.example.net>" });
  const old = Date.now() - 7_200_000;
  g.msgs = [answer("a", "t1", old), answer("b", "t2", Date.now() - 60_000), answer("c", "t3", old)];
  g.mcp.indexed = (m) => m.id !== "c"; // the third one is old, but the search does not know it
  expect(await verdicts(BOSS, ["t1", "t2", "t3"])).toEqual(["clear", "unchecked", "unchecked"]);
  // Two answers in one conversation: each needs its own proof.
  g.msgs = [answer("a", "t1", old), answer("b", "t1", Date.now() - 60_000)];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
  // Only a draft names the older message: a draft proves nothing about the search.
  g.msgs = [{ id: "a", thread: "t1", date: old }];
  g.drafts = [{ id: "r1", msg: answer("d", "t1", old) }];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
});

const copy = (id: string, more: Partial<Msg> = {}): Msg => ({ id, thread: "t1", date: Date.now() - 7_200_000, refs: "<p@mail.example.net>", more: { "Message-ID": "<same@mail.example.net>" }, ...more });
/** As seen live on 2026-12-28: a search names messages of the whole conversation, up to five, and not only its hits. */
const namesConversations = () => {
  g.mcp.change = (tool, a, r) =>
    tool === "search_threads" && a.view !== "THREAD_VIEW_IDS_ONLY" && r.threads
      ? { ...r, threads: r.threads.map((t: { id: string }) => ({ id: t.id, messages: g.msgs.filter((m) => m.thread === t.id).slice(0, 5).map((m) => ({ id: m.id })) })) }
      : undefined;
};
test("3: an ordinary conversation, all older than an hour, whose first message is not in the mailbox, is shown", async () => {
  namesConversations();
  const ids = Array.from({ length: 8 }, (_, i) => `m${i}`);
  const refs = (i: number) => ["gone", ...ids.slice(0, i)].map((id) => `<${id}@mail.example.net>`).join(" ");
  g.msgs = ids.map((id, i) => ({ id, thread: "t1", date: Date.now() - (20 - i) * 3_700_000, refs: refs(i) }));
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
  // One new answer: hidden, but only until it is an hour old.
  g.msgs[7]!.date = Date.now() - 3_500_000;
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
  g.msgs[7]!.date = Date.now() - 3_700_000;
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
  g.msgs[7]!.date = null; // received at an unknown time
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
  // Found, and private: then it counts, whatever the age.
  g.msgs[7]!.date = Date.now() - 3_700_000;
  g.msgs.push({ id: "gone", thread: "o", from: BOSS });
  expect(await verdicts(BOSS, ["t1"])).toEqual(["private"]);
});

test("3: of two copies with one Message-ID, each has to be an hour old, and the search has to find the conversation", async () => {
  namesConversations();
  g.msgs = [copy("a"), copy("b", { date: Date.now() - 60_000 })];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
  g.msgs = [copy("a"), copy("b")];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
  g.mcp.indexed = () => false;
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
});

test("3: an old answer does not vouch for a draft that answers the same missing message", async () => {
  g.msgs = [copy("a")];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
  g.drafts = [{ id: "r1", msg: copy("d", { more: {} }) }]; // an old draft, too
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
  g.mcp.change = (tool, a) => (tool === "search_threads" && a.query === "rfc822msgid:d@mail.example.net" ? { threads: [{ id: "t1", messages: [{ id: "d" }] }] } : undefined);
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]); // not even when a search names the draft
  delete g.mcp.change;
  g.msgs.push({ id: "p", thread: "o" }); // once the message it answers is found, the draft hides nothing
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
});

test("3: only a Message-ID that no message of the thread carries is searched for, once in a run, on every page", async () => {
  const mail = (id: string, thread: string, ...refs: string[]): Msg => ({ id, thread, refs: refs.map((r) => `<${r}@mail.example.net>`).join(" ") });
  g.msgs = [mail("a", "t1", "p"), mail("b", "t1", "p", "a"), { id: "p", thread: "o" }];
  const queries: string[] = [];
  g.mcp.change = (tool, a) => void (tool === "search_threads" && queries.push(a.query));
  expect(await verdicts(BOSS, ["t1"])).toEqual(["clear"]);
  expect(queries).toEqual(["rfc822msgid:p@mail.example.net OR rfc822msgid:a@mail.example.net"]); // a is the control: the youngest answer, here the first of two
  // A private copy on the second page counts.
  g.msgs.push({ id: "p2", thread: "o2", from: BOSS });
  g.mcp.change = (tool, a, r) => {
    if (tool !== "search_threads" || !a.query.includes("p@")) return;
    return a.pageToken ? { threads: [{ id: "o2", messages: [{ id: "p2" }] }] } : { ...r, nextPageToken: "2" };
  };
  expect(await verdicts(BOSS, ["t1"])).toEqual(["private"]);
  delete g.mcp.change;
  // The Message-ID of a message with an attachment is hidden, so it is searched for, and found in the thread itself.
  g.msgs = [{ ...mail("a", "t1"), files: [{ filename: "f", type: "x/y", content: "" }] }, mail("b", "t1", "a")];
  g.forget();
  expect(await verdicts("no-ai-domain corp.example", ["t1"])).toEqual(["clear"]);
  expect(g.requests.filter((r) => r === "mcp search_threads")).toHaveLength(1);
  // Braces group words in a search, so a search for such an id proves nothing.
  g.msgs = [mail("a", "t1", "{p}")];
  expect(await verdicts(BOSS, ["t1"])).toEqual(["unchecked"]);
});

test("5: only an account on Google's route needs a plain name; any other is as before", () => {
  const set = (routes: string) => writeFileSync((process.env[ROUTES_ENV] = join(dir, "routes5.json")), routes);
  try {
    set('{"home":"google-mcp","office":"direct"}');
    const folder = getTokensDir();
    const names = ["my office", "büro", "./office", "OFFICE", "other", "home2"];
    expect(names.map((n) => [n, routeOf(n)])).toEqual(names.map((n) => [n, "direct"]));
    for (const n of ["./home", "x/../home", "HOME", `../${relative(join(folder, ".."), folder)}/Home`, "/home", "//home", "/./HOME"]) expect(() => routeOf(n)).toThrow();
    for (const bad of ['{"my home":"google-mcp"}', '{"./home":"direct"}', '{"home":"google-mcp","Home":"direct"}', '{"home":"direct","HOME":"direct"}']) {
      set(bad);
      expect(() => routeOf("other")).toThrow();
    }
  } finally {
    delete process.env[ROUTES_ENV];
  }
});
