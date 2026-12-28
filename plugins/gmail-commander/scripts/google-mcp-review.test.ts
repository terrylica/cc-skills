// The findings of the second review of Google's MCP route, each with made-up mail that the route once got wrong.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-review.test.ts
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DAY_STOP, DayCount, GOOGLE_MCP_URL, McpClient } from "./gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { parsePrivateAddresses, screenThreads } from "./gmail-cli/lib/private-addresses.ts";
import { ROUTES_ENV, routeOf } from "./gmail-cli/lib/route.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";
import { liveCheck } from "./testing/google-mcp-live-check.ts";

const BOSS = "boss@example.com";
const g = startFakeGmail({ subject: "Lunch", date: Date.parse("2026-12-20T12:00:00Z") });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-review-"));
beforeEach(() => g.reset());
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const toFake = ((_url: string, init?: RequestInit) => fetch(`${g.base}/mcp/v1`, init)) as typeof fetch;
const list = parsePrivateAddresses(BOSS);
const open = () => new McpMailbox({ client: new McpClient({ token: async () => "made-up", day: { add: () => {} }, minute: limitWithoutWaiting(), fetch: toFake }), list });
const verdict = async (mailbox = open()) => {
  const s = await screenThreads(mailbox.source, [{ threadId: "t" }], list);
  return s.private.has("t") ? "private" : s.unchecked.has("t") ? "unchecked" : "clear";
};
const file = { filename: "plan.pdf", type: "application/pdf", content: "%PDF" };
const withFile = (more: Record<string, string>): Msg => ({ id: "f", files: [file], more });
const raw = (subject = "New") => Buffer.from(`From: me@example.net\r\nTo: ann@example.net\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\nNew text.`).toString("base64url");
const updates = () => g.requests.filter((r) => r === "mcp update_draft").length;

test("1: a listed address only in Reply-To of a message with a file", async () => {
  g.msgs = [withFile({ "Delivered-To": "me@example.net", "Reply-To": BOSS })];
  expect(await verdict()).not.toBe("clear");
});

test("2: a plus form in Delivered-To, while only the sender search knows the message", async () => {
  g.msgs = [withFile({ "Delivered-To": "boss+x@example.com" })];
  g.mcp.indexed = (_m, kind) => ["from", "after", "before"].includes(kind);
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
  expect(await verdict()).toBe("unchecked");
});

test("6: a private message arrives in the conversation that a reply link leads to", async () => {
  g.msgs = [{ id: "a", refs: "<p@mail.example.net>" }, { id: "p", thread: "o" }];
  let read = 0;
  g.mcp.change = (tool, a) => {
    if (tool === "get_thread" && a.threadId === "o" && ++read === 1) g.msgs.push({ id: "q", thread: "o", from: BOSS });
  };
  expect(await verdict()).toBe("unchecked");
});

test("7: draft-update says nothing about a draft that is private, and leaves it alone", async () => {
  g.drafts = [{ id: "r1", msg: { id: "d", from: "me@example.net", to: "ann@example.net", cc: BOSS } }];
  const mailbox = open();
  const said = await mailbox.writeDraft({ raw: raw() }, "r1").then(() => "", (e: Error) => e.message);
  expect(said + mailbox.notes.join()).not.toContain(BOSS);
  expect([updates(), g.drafts[0]!.msg.cc]).toEqual([0, BOSS]);
});

test("8: a draft that moved to another conversation after it was listed is not overwritten", async () => {
  g.drafts = [{ id: "r1", msg: { id: "d", from: "me@example.net", to: "ann@example.net" } }];
  const mailbox = open();
  await mailbox.listDrafts();
  g.drafts[0]!.msg = { ...g.drafts[0]!.msg, id: "d2", thread: "elsewhere" };
  await expect(mailbox.writeDraft({ raw: raw() }, "r1")).rejects.toThrow("nothing was changed");
  expect(updates()).toBe(0);
});

const mine = () => ({ id: "r1", msg: { id: "d", from: "me@example.net", to: "ann@example.net" } as Msg });
test("8: nor one that moved after the check, right before the update", async () => {
  g.drafts = [mine()];
  let lists = 0;
  g.mcp.change = (tool) => {
    if (tool === "list_drafts" && ++lists === 2) g.drafts[0]!.msg = { ...g.drafts[0]!.msg, id: "d2", thread: "elsewhere" };
  };
  await expect(open().writeDraft({ raw: raw() }, "r1")).rejects.toThrow("nothing was changed");
  expect([lists, updates()]).toEqual([2, 0]);
});

test("8: one that moved during the update is reported, and a private address added then is not shown", async () => {
  g.drafts = [mine()];
  const during = (over: Partial<Msg>) => (g.mcp.change = (tool) => void (tool === "update_draft" && Object.assign(g.drafts[0]!.msg, over)));
  during({ thread: "elsewhere" });
  await expect(open().writeDraft({ raw: raw() }, "r1")).rejects.toThrow("changed by someone else");
  g.drafts = [mine()];
  during({ payload: { headers: [{ name: "From", value: "me@example.net" }, { name: "Cc", value: BOSS }] } });
  const mailbox = open();
  await mailbox.writeDraft({ raw: raw() }, "r1");
  expect(mailbox.notes).toEqual([expect.stringContaining("nothing of it is shown")]);
});

test("9: a list of empty pages ends", async () => {
  let page = 0;
  g.mcp.change = (tool) => (tool === "search_threads" ? (page++ < 100 ? { nextPageToken: `p${page}` } : new Response("", { status: 400 })) : undefined);
  await open().listMessages({ q: "x", maxResults: 10 }).catch(() => []);
  expect(page).toBeLessThan(10);
});

const network = (async (url: string, init?: RequestInit) => fetch(String(url).startsWith(GOOGLE_MCP_URL) ? `${g.base}/mcp/v1` : String(url).replace("https://gmail.googleapis.com", g.base), init)) as typeof fetch;
const live = async () => {
  const said: string[] = [];
  const code = await liveCheck("me@example.net", "made-up", network, (l) => void said.push(l), 1, limitWithoutWaiting());
  return { code, out: said.join("\n") };
};

test("10: the live check leaves a draft alone that a person changed", async () => {
  let edited: Msg | undefined;
  g.mcp.change = (tool) => {
    if (tool !== "get_thread" || !g.drafts[0] || edited) return;
    edited = g.drafts[0].msg = { ...g.drafts[0].msg, id: "edited", body: "My own words." };
  };
  const { code, out } = await live();
  expect(edited!.labels ?? []).not.toContain("TRASH");
  expect([code, out.includes("changed")]).toEqual([2, true]);
});

test("10: a draft that the run never saw again after making it is left alone too", async () => {
  g.mcp.change = (tool) => void (tool === "create_draft" && process.emit("SIGINT"));
  const { code, out } = await live();
  expect(g.drafts[0]!.msg.labels ?? []).not.toContain("TRASH");
  expect([code, out.includes("left alone"), out.includes("may be left")]).toEqual([2, true, true]);
});

test("11: another way to write an account's file does not choose the direct route", () => {
  process.env[ROUTES_ENV] = join(dir, "routes.json");
  writeFileSync(process.env[ROUTES_ENV], '{"home":"google-mcp"}');
  try {
    for (const name of ["./home", "../up/home", "x/../home", "HOME", "home\0", ""]) expect(() => routeOf(name)).toThrow();
    expect(["home", "office", "a.b+c@example.com", "abc-1_2"].map(routeOf)).toEqual(["google-mcp", "direct", "direct", "direct"]);
  } finally {
    delete process.env[ROUTES_ENV];
  }
});

test("12: a stored subject that differs is not printed", async () => {
  g.mcp.change = (tool, _a, r) => (tool === "get_draft" ? { ...r, raw: Buffer.from("From: me@example.net\r\nSubject: Quiet matter\r\nContent-Type: text/plain\r\n\r\nx").toString("base64url") } : r);
  writeFileSync(join(dir, "routes.json"), '{"home":"google-mcp"}');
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

test("13: the live check does not report success while a header place is not proved", async () => {
  const { code } = await live();
  expect(code).toBe(1);
});

test("13: nor while the search delay is not known", async () => {
  g.mcp.change = (tool, a) => (tool === "search_threads" && a.query.includes("sender@example.org") ? {} : undefined);
  const { code, out } = await live();
  expect(out).toMatch(/NOT PROVED[^\n]*the search delay/);
  expect(code).toBe(1);
});

test("14: two programs that count at the same moment stay under the day's limit", () => {
  const usage = join(dir, "usage");
  const now = new Date();
  const [a, b] = [new DayCount("home", now, usage), new DayCount("home", now, usage)];
  a.add(DAY_STOP - 10);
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
