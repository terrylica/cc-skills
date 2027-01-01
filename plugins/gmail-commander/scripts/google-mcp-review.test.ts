// The findings of the second review of Google's MCP route, each with made-up mail that the route once got wrong. Findings that
// are missing here went away with what they were about, or are in google-mcp-third-review.test.ts.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-review.test.ts
import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DayCount, dayStop, McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { useStandardFolder } from "./gmail-cli/lib/standard-folder.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const BOSS = "boss@example.com";
const g = startFakeGmail({ subject: "Lunch", date: Date.parse("2026-12-20T12:00:00Z") });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-review-"));
beforeEach(() => {
  g.reset();
  useStandardFolder(dir); // not the settings of the person who runs the tests
});
afterAll(() => {
  useStandardFolder(undefined);
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const toFake = ((_url: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch;
const list = parsePrivateAddresses(BOSS);
const open = () => new McpMailbox({ kind: "personal", client: new McpClient({ token: async () => "made-up", day: { add: () => {} }, minute: limitWithoutWaiting(), fetch: toFake }), list });
const verdict = async (mailbox = open()) => {
  const s = await screenThreads(mailbox.source, [{ threadId: "t" }], list);
  return s.private.has("t") ? "private" : s.unchecked.has("t") ? "unchecked" : "clear";
};
const file = { filename: "plan.pdf", type: "application/pdf", content: "%PDF" };
const withFile = (more: Record<string, string>): Msg => ({ id: "f", files: [file], more });

test("1: a listed address only in Reply-To of a message with a file", async () => {
  g.msgs = [withFile({ "Delivered-To": "me@example.net", "Reply-To": BOSS })];
  expect(await verdict()).not.toBe("clear");
});

test("3: the answered message is there, but not in the search index yet", async () => {
  g.msgs = [{ id: "a", refs: "<p@mail.example.net>" }, { id: "p", thread: "o", from: BOSS }];
  g.mcp.indexed = (m) => m.id !== "p";
  expect(await verdict()).toBe("clear"); // the answer itself is known and old, so the other one would be too
  g.mcp.indexed = () => false;
  expect(await verdict()).toBe("unchecked");
  g.mcp.indexed = (m) => m.id !== "p";
  g.msgs[0]!.date = Date.now() - 60_000;
  expect(await verdict()).toBe("unchecked");
});

test("4: get_thread reports omitted content although the count fits", async () => {
  g.msgs = [{ id: "a" }];
  g.mcp.change = (tool, _a, r) => (tool === "get_thread" ? { ...r, omittedContent: { omittedReasonCounts: [] } } : r);
  expect(await verdict()).toBe("unchecked");
});

test("5: a draft made during the check makes the count fit although a message is held back", async () => {
  g.msgs = [{ id: "a" }, { id: "b", from: BOSS }];
  g.mcp.heldBack = ["b"];
  g.mcp.change = (tool) => {
    if (tool === "get_thread" && g.drafts.length === 0) g.drafts = [{ id: "r1", msg: { id: "d", from: "me@example.net" } }];
  };
  expect(await verdict()).toBe("unchecked");
});

test("6: a private answer arrives while the thread is checked", async () => {
  g.msgs = [{ id: "a" }];
  g.mcp.change = (tool) => {
    if (tool === "get_message" && g.msgs.length === 1) g.msgs.push({ id: "b", from: BOSS });
  };
  expect(await verdict()).toBe("private");
});

test("6: a private message arrives in the conversation that a reply link leads to", async () => {
  g.msgs = [{ id: "a", refs: "<p@mail.example.net>" }, { id: "p", thread: "o" }];
  let read = 0;
  g.mcp.change = (tool, a) => {
    if (tool === "get_thread" && a.threadId === "o" && ++read === 1) g.msgs.push({ id: "q", thread: "o", from: BOSS });
  };
  expect(await verdict()).toBe("private");
});

test("9: a list of empty pages ends", async () => {
  let page = 0;
  g.mcp.change = (tool) => (tool === "search_threads" ? (page++ < 100 ? { nextPageToken: `p${page}` } : new Response("", { status: 400 })) : undefined);
  await open().listMessages({ q: "x", maxResults: 10 }).catch(() => []);
  expect(page).toBeLessThan(10);
});

test("7: nothing of a new draft that somebody changed at once is said, whatever they changed", async () => {
  const as = (...more: Array<[string, string]>) => ({ payload: { headers: [["From", "me@example.net"], ["To", "ann@example.net"], ["Subject", "New"], ...more].map(([name, value]) => ({ name, value })) } });
  const changes: Array<Partial<Msg>> = [as(["Cc", BOSS]), as(["Cc", "carol@example.net"]), as(["Bcc", "carol@example.net"]), { ...as(), payload: { headers: [{ name: "From", value: "carol@example.net" }, { name: "To", value: "dave@example.net" }, { name: "Subject", value: "Quiet matter" }] } }, { payload: { headers: [["From", "me@example.net"], ["To", "ann@example.net"], ["Subject", "Quiet matter"]].map(([name, value]) => ({ name, value })) } }, { thread: "quiet-thread" }, { body: "Quiet words", html: "" }];
  for (const change of [undefined, ...changes]) {
    g.reset();
    g.mcp.change = (tool) => void (tool === "create_draft" && change && Object.assign(g.drafts[0]!.msg, change));
    const mailbox = open();
    const made = await mailbox.writeDraft({ raw: Buffer.from("From: me@example.net\r\nTo: ann@example.net\r\nSubject: New\r\nContent-Type: text/plain\r\n\r\nNew text.").toString("base64url") });
    const said = JSON.stringify([made, mailbox.notes]);
    expect(said).not.toMatch(/@|quiet/i);
    expect([change, said.includes("text as asked"), said.includes("changed since")]).toEqual([change, !change, !!change]);
  }
});

test("7: as asked means the whole text; only below a reply may more stand", async () => {
  const note = async (body: string, stored: string | undefined, reply: boolean) => {
    g.reset();
    g.msgs = [{ id: "a", from: "ann@example.net", to: "me@example.net", subject: "New", body: "Shall I approve?" }];
    g.mcp.change = (tool) => void (tool === "create_draft" && stored !== undefined && Object.assign(g.drafts[0]!.msg, { body: stored }));
    const mailbox = open();
    if (reply) {
      expect(await verdict(mailbox)).toBe("clear");
      mailbox.answering("a");
    }
    await mailbox.writeDraft({ raw: Buffer.from(`From: me@example.net\r\nTo: ann@example.net\r\nSubject: New\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`).toString("base64url"), ...(reply ? { threadId: "t" } : {}) });
    return mailbox.notes[0]!.includes("text as asked");
  };
  const quote = "\n\nOn Monday Ann wrote:\n> Shall I approve?";
  const long = "One long line that Google folds.\r\n\r\nAnd a second.";
  for (const reply of [false, true]) {
    for (const same of [undefined, "approve.", "approve.\r\n", "approve.  \n\n"]) expect([reply, same, await note("approve.", same, reply)]).toEqual([reply, same, true]);
    expect(await note(long, "One long line that\nGoogle folds.  \n\nAnd a second.\n", reply)).toBe(true);
    for (const other of ["Do not approve.", "Do not\napprove.", "approve", "ap prove.", "approve.d", "", `> Shall I?\n\napprove.`]) expect([reply, other, await note("approve.", other, reply)]).toEqual([reply, other, false]);
    expect([reply, await note("approve.", `approve.${quote}`, reply)]).toEqual([reply, reply]);
    expect(await note("approve.", `${quote}\n\napprove.`, reply)).toBe(false);
  }
});

test("7: nor what a failed read-back leaves open", async () => {
  g.mcp.change = (tool) => (tool === "get_draft" ? new Response("", { status: 403 }) : undefined);
  const mailbox = open();
  await mailbox.writeDraft({ raw: Buffer.from("From: me@example.net\r\nTo: ann@example.net\r\nSubject: New\r\nContent-Type: text/plain\r\n\r\nNew text.").toString("base64url") });
  expect(mailbox.notes).toEqual([expect.stringContaining("changed since")]);
});

test("12: a stored subject that differs is not printed", async () => {
  g.mcp.change = (tool, _a, r) => (tool === "get_draft" ? { ...r, raw: Buffer.from("From: me@example.net\r\nSubject: Quiet matter\r\nContent-Type: text/plain\r\n\r\nx").toString("base64url") } : r);
  writeFileSync(join(dir, "routes.json"), '{"home":{"route":"google-mcp","mailbox":"personal"}}');
  writeFileSync(join(dir, "list.txt"), `${BOSS}\n`);
  writeFileSync(join(dir, "body.md"), "Hello.\n");
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), "gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "me@example.net", "--to", "ann@example.net", "--subject", "The plan"], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_ROUTES_FILE: join(dir, "routes.json"), GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "list.txt") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("");
  expect(await p.exited).toBe(1);
  expect(said).not.toContain("Quiet matter");
  expect(said).toContain("subject");
});

test("14: two programs that count at the same moment stay under the day's limit", () => {
  const usage = join(dir, "usage");
  const now = () => new Date();
  const [a, b] = [new DayCount("home", now, usage), new DayCount("home", now, usage)];
  a.add(dayStop() - 10);
  let accepted = 0;
  const add = (c: DayCount) => {
    try {
      c.add(10);
      accepted++;
    } catch {
      // refused
    }
  };
  let first = true;
  const read = Object.getOwnPropertyDescriptor(DayCount.prototype, "used")!.get!;
  Object.defineProperty(a, "used", {
    get() {
      const seen = read.call(a) as number;
      if (first) add(((first = false), b)); // the other program counts between this one's look and what follows
      return seen;
    },
  });
  add(a);
  expect(accepted).toBeLessThanOrEqual(1);
});
