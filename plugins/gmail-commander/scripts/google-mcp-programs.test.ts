// The real programs, started as a person starts them, for an account whose route is Google's MCP server:
// the same commands, the same refusals, and no request to the REST API. Made-up mail and sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-programs.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const BOSS = "boss@example.com";
const SECRET = "Quiet matter";
const g = startFakeGmail({ subject: SECRET, date: Date.parse("2026-12-20T12:00:00Z") });
const dir = mkdtempSync(join(tmpdir(), "google-mcp-programs-"));
const routes = join(dir, "routes.json");
const usage = join(dir, ".claude", "tools", "gmail-mcp-usage");
writeFileSync(join(dir, "list.txt"), `${BOSS}\n`);
writeFileSync(join(dir, "body.md"), "Hello **there**.\n");
writeFileSync(join(dir, "plan.txt"), "the plan");

beforeEach(() => {
  g.reset();
  writeFileSync(routes, '{"home":{"route":"google-mcp","mailbox":"personal"}}');
  rmSync(usage, { recursive: true, force: true });
  rmSync(join(dir, ".claude", "tools", "gmail-mcp-verdicts"), { recursive: true, force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const run = async (args: string[], account = "home", routesFile = routes) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: account, GMAIL_ROUTES_FILE: routesFile, GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "list.txt") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr, all: stdout + stderr };
};
const gmail = (...args: string[]) => run(["gmail-cli/cli.ts", ...args]);
const make = (...args: string[]) => run(["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "Me <me@example.net>", ...args]);
const rest = () => g.requests.filter((r) => !r.startsWith("mcp "));
const writes = () => g.requests.filter((r) => /create_draft|^POST|^DELETE/.test(r));

const TO = ["--to", "Ann <ann@example.net>"];
const DIRECT: Record<string, string[]> = {
  "gmail read": ["gmail-cli/cli.ts", "read", "a"],
  "gmail draft --reply-to": ["gmail-cli/cli.ts", "draft", ...TO, "--subject", "s", "--body", "b", "--reply-to", "a"],
  "gmail-draft.ts --reply-to": ["gmail-draft.ts", "--account", "home", "--body", join(dir, "body.md"), "--from", "me@example.net", "--reply-to", "a"],
  "attribution-parse.ts --account": ["attribution-parse.ts", "--id", "a", "--account", "home"],
};
const LISTS: Record<string, string[]> = {
  "gmail list": ["gmail-cli/cli.ts", "list"],
  "gmail search": ["gmail-cli/cli.ts", "search", "x"],
  "gmail export": ["gmail-cli/cli.ts", "export", "-q", "x", "-o", join(dir, "out.json")],
  "gmail drafts": ["gmail-cli/cli.ts", "drafts"],
};
const every = async (programs: Record<string, string[]>) => Promise.all(Object.entries(programs).map(async ([name, args]) => ({ name, ...(await run(args)) })));
const a: Msg = { id: "a", body: "An ordinary answer." };
const draftOf = (id: string, over: Partial<Msg> = {}) => ({ id, msg: { id: `m-${id}`, thread: `t-${id}`, from: "me@example.net", to: "ann@example.net", subject: "The plan", ...over } });

describe("every program, for an account on Google's MCP server", () => {
  test("refuses or leaves out a private conversation and writes nothing", async () => {
    g.msgs = [a, { id: "p", html: `<p>${SECRET}</p><p>ask ${BOSS}</p>` }];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d" } }];
    const direct = await every(DIRECT);
    expect(direct.map((r) => [r.name, r.code])).toEqual(direct.map((r) => [r.name, 5]));
    const lists = await every(LISTS);
    expect(lists.map((r) => [r.name, r.code])).toEqual(lists.map((r) => [r.name, 0]));
    for (const r of lists) expect(r.stderr).toMatch(/in a conversation that involves a private address|an earlier check hid the conversation/); // these run at the same time
    for (const r of [...direct, ...lists]) for (const s of [SECRET, BOSS, "ann@example.net", "ordinary answer"]) expect(r.all).not.toContain(s);
    expect([rest(), writes()]).toEqual([[], []]);
  });

  test("says that a conversation could not be checked, with exit 7 and none of Google's words", async () => {
    g.msgs = [a, { id: "b" }];
    g.drafts = [{ id: "r1", msg: { ...a, id: "d" } }];
    g.mcp.heldBack = ["b"];
    const direct = await every(DIRECT);
    expect(direct.map((r) => [r.name, r.code])).toEqual(direct.map((r) => [r.name, 7]));
    for (const r of await every(LISTS)) {
      expect([r.name, r.code]).toEqual([r.name, 8]);
      expect(r.stderr).toContain("could not be checked");
      expect(r.all).not.toContain(SECRET);
    }
    expect([rest(), writes()]).toEqual([[], []]);
  });

  test("shows an ordinary conversation, and hides one with attachments while an address without a cut-off is listed", async () => {
    g.msgs = [{ id: "f", thread: "u", files: [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }], body: "See the plan." }, a];
    const hidden = await gmail("read", "f");
    expect([hidden.code, hidden.all.includes("plan")]).toEqual([7, false]);
    const read = await gmail("read", "a");
    expect(read.stdout).toContain("ordinary answer");
    for (const r of await every(LISTS)) expect([r.name, r.code, r.all.includes("See the plan")]).toEqual([r.name, r.name === "gmail drafts" ? 0 : 8, false]);
    expect(readFileSync(join(dir, "out.json"), "utf-8")).toContain("ordinary answer");
    const parsed = await run(DIRECT["attribution-parse.ts --account"]!);
    expect(parsed.stdout).toContain("ordinary answer");
    expect(rest()).toEqual([]);
  });

  test("shows a new conversation with attachments when every listed address has a cut-off, by the names of the files alone", async () => {
    writeFileSync(join(dir, "list.txt"), `${BOSS} before 2026-12-01T00:00:00Z\nno-ai-domain corp.example\n`);
    try {
      g.msgs = [{ ...a, files: [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF secret figures" }] }];
      const read = await gmail("read", "a");
      expect(read.stdout).toContain("ordinary answer");
      expect(read.stdout).toContain("plan.pdf  application/pdf  size not given");
      for (const r of await every(LISTS)) expect([r.name, r.code, r.stderr.includes("left out")]).toEqual([r.name, 0, false]);
      for (const replyLink of [false, true]) {
        g.mcp.replyLink = replyLink;
        g.drafts = [];
        expect((await gmail("draft", ...TO, "--subject", "Re: x", "--body", "Yes.", "--reply-to", "a")).code).toBe(0);
        const again = await gmail("read", "a"); // the conversation stays readable with the draft in it
        expect([replyLink, again.code, again.stdout.includes("ordinary answer")]).toEqual([replyLink, 0, true]);
      }
      (g.drafts[0]!.msg.payload!.headers as Array<{ name: string; value: string }>).push({ name: "Cc", value: BOSS });
      const hidden = await gmail("read", "a");
      expect([hidden.code, hidden.all.includes("ordinary answer")]).toEqual([5, false]);
      g.drafts = [];
      expect((await gmail("read", "a", "--save-attachments")).stderr).toContain("cannot download attachments");
      g.msgs[0]!.date = Date.parse("2026-11-30T00:00:00Z");
      expect((await gmail("read", "a")).code).toBe(7);
      expect([rest(), g.requests.filter((r) => /attachment/i.test(r))]).toEqual([[], []]);
    } finally {
      writeFileSync(join(dir, "list.txt"), `${BOSS}\n`);
    }
  });

  test("lists by label, newest first, no more than asked for", async () => {
    g.msgs = [
      { ...a, labels: ["INBOX"], date: Date.parse("2026-12-01T00:00:00Z") },
      { id: "b", thread: "u", labels: ["INBOX"], date: Date.parse("2026-12-02T00:00:00Z") },
      { id: "c", thread: "v", labels: ["SENT"] },
    ];
    const list = JSON.parse((await gmail("list", "-l", "INBOX", "--json")).stdout) as Array<{ id: string }>;
    expect(list.map((m) => m.id)).toEqual(["b", "a"]);
    expect(JSON.parse((await gmail("list", "-l", "INBOX", "-n", "1", "--json")).stdout)).toHaveLength(1);
    expect((await gmail("list", "-l", "Label_7", "--json")).code).toBe(0);
    expect((await gmail("list", "-l", "SPAM")).stderr).toContain("cannot show Spam");
  });

  test("ends with its own words for what Google offers no way to do, before anything is read", async () => {
    g.msgs = [a];
    g.drafts = [draftOf("r1")];
    const cases: Array<[string[], string]> = [
      [["read", "a", "--save-attachments"], "cannot download attachments or images"],
      [["read", "a", "--image-dir", dir], "cannot download attachments or images"],
      [["draft-delete", "r1"], "cannot delete a draft"],
      [["exists", "--message-id", "a@mail.example.net"], "cannot tell whether a message was delivered"],
    ];
    for (const r of await Promise.all(cases.map(async ([args, words]) => ({ words, ...(await gmail(...args)) })))) {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(r.words);
    }
    expect(g.requests).toEqual([]);
    expect(g.drafts).toHaveLength(1);
    const help = (await gmail("--help")).stdout;
    for (const words of ["google-mcp", "draft-delete                  the owner", "choose the sender in Gmail"]) expect(help).toContain(words);
  });

  test("gmail auth proves the sign-in without the REST API", async () => {
    const r = await gmail("auth");
    expect(r.stdout).toContain("works over Google's MCP connection");
    expect(g.requests).toEqual(["mcp list_labels"]);
  });
});

describe("drafts", () => {
  test("a reply lands in its conversation, and the output says whether the reply link is confirmed", async () => {
    g.msgs = [{ ...a, thread: "u" }];
    const open = await gmail("draft", ...TO, "--subject", "Re: x", "--body", "Yes.", "--reply-to", "a");
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("its reply link could not be confirmed");
    expect([g.drafts.length, g.drafts[0]!.msg.thread]).toEqual([1, "u"]);
    g.drafts = [];
    g.mcp.replyLink = true;
    expect((await gmail("draft", ...TO, "--subject", "Re: x", "--body", "Yes.", "--reply-to", "a")).stdout).toContain("Reply link confirmed");
  });

  test("another sender than the mailbox: the draft is made and the owner is told to choose", async () => {
    g.msgs = [{ ...a, to: "alias@example.net" }];
    const asked = await gmail("draft", ...TO, "--subject", "s", "--body", "b", "--from", "Me <alias@example.net>");
    expect(asked.stdout).toContain("sender is not the one that was asked for");
    const inherited = await gmail("draft", ...TO, "--subject", "s", "--body", "b", "--reply-to", "a");
    for (const r of [asked, inherited]) {
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("must choose the sender in Gmail");
    }
    expect(g.drafts).toHaveLength(2);
    expect((await gmail("draft", ...TO, "--subject", "s", "--body", "b")).stdout).not.toContain("choose the sender");
  });

  test("an address in a display name is not a recipient", async () => {
    const r = await gmail("draft", "--to", '"via carol@example.net" <ann@example.net>, bob@example.net', "--subject", "s", "--body", "b");
    expect(r.stdout).toContain("as asked");
    expect((g.drafts[0]!.msg.payload!.headers as Array<{ name: string; value: string }>).find((h) => h.name === "To")!.value).toBe("ann@example.net, bob@example.net");
  });

  test("a draft can be read by its message id", async () => {
    g.drafts = [draftOf("r1", { body: "My unsent words." })];
    expect((await gmail("read", "m-r1")).stdout).toContain("My unsent words.");
  });

  test("gmail-draft.ts makes a styled reply with a file, checks what was stored and says what it could not check", async () => {
    g.msgs = [a];
    const r = await make("--reply-to", "a", "--attach", join(dir, "plan.txt"));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ threadId: "t", lingeringCheck: "ok" });
    expect(out.notes.join(" ")).toMatch(/reply link could not be confirmed.*sent but not verified/);
    const { msg } = g.drafts[0]!;
    expect(msg.html).toContain("<b>there</b>");
    expect(msg.files).toEqual([{ filename: "plan.txt", type: "text/plain", content: "the plan" }]);
    expect(rest()).toEqual([]);
  });

  test("gmail-draft.ts fails when Google stored something else", async () => {
    g.mcp.change = (tool, _a, r) => (tool === "get_draft" ? { ...r, raw: Buffer.from("From: me@example.net\r\nSubject: The plan\r\nContent-Type: text/html\r\n\r\nother").toString("base64url") } : r);
    const r = await make(...TO, "--subject", "The plan");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("does not hold the text that was sent");
  });

  test("gmail-draft.ts --prune-superseded only names what the owner deletes", async () => {
    g.drafts = [draftOf("r999999999999")];
    const r = await make(...TO, "--subject", "The plan", "--prune-superseded");
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("cannot delete a draft");
    expect(g.drafts).toHaveLength(2);
  });

  test("gmail-drafts-audit.ts reports, and refuses --prune", async () => {
    g.drafts = [draftOf("r1"), draftOf("r2", { date: Date.parse("2026-12-21T00:00:00Z") })];
    const r = await run(["gmail-drafts-audit.ts", "--account", "home"]);
    expect([r.code, JSON.parse(r.stdout).superseded[0].id]).toEqual([3, "r1"]);
    const prune = await run(["gmail-drafts-audit.ts", "--account", "home", "--prune"]);
    expect([prune.code, prune.stderr.includes("REFUSED --prune"), g.drafts.length]).toEqual([1, true, 2]);
    expect(rest()).toEqual([]);
  });
});

describe("the route and the day's limit", () => {
  test("an account without a setting makes no request to the MCP server", async () => {
    g.msgs = [a];
    expect((await run(["gmail-cli/cli.ts", "read", "a"], "office")).code).toBe(0);
    expect(g.requests.filter((r) => r.startsWith("mcp"))).toEqual([]);
  });

  test("a routes file that cannot be understood stops every program before any request", async () => {
    writeFileSync(routes, '{"home":"google"}');
    const programs = { ...DIRECT, ...LISTS, audit: ["gmail-drafts-audit.ts", "--account", "home"] };
    for (const r of await every(programs)) {
      expect([r.name, r.code]).toEqual([r.name, 1]);
      expect(r.stderr).toContain("must be one of: direct, google-mcp");
      expect(r.stderr).not.toContain("    at ");
    }
    expect(g.requests).toEqual([]);
  });

  test("a token without an account works as before where no account uses Google's MCP server", async () => {
    g.msgs = [a];
    for (const file of [undefined, "{}", '{"office":"direct"}']) {
      if (file === undefined) rmSync(routes);
      else writeFileSync(routes, file);
      const r = await run(["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"], "home", file === undefined ? "" : routes);
      expect([file, r.code, r.stdout.includes("ordinary answer")]).toEqual([file, 0, true]);
    }
  });

  test("a token without an account cannot choose the route", async () => {
    const r = await run(["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"]);
    expect([r.code, r.stderr.includes("--account")]).toEqual([1, true]);
    expect(g.requests).toEqual([]);
  });

  test("programs share the day's count, and a used-up day ends each in one clear sentence", async () => {
    g.msgs = [a];
    await gmail("read", "a");
    const [day] = readdirSync(usage);
    expect(statSync(join(usage, day!)).size).toBe(4);
    mkdirSync(usage, { recursive: true });
    writeFileSync(join(usage, day!), ".".repeat(4900));
    g.forget();
    for (const r of await every({ ...DIRECT, ...LISTS, audit: ["gmail-drafts-audit.ts", "--account", "home"] })) {
      expect([r.name, r.code !== 0]).toEqual([r.name, true]);
      expect(r.stderr).toContain("has used 4,900 of the 5,000 requests");
      expect(r.stderr).not.toContain("could not be checked");
      expect(r.stderr).not.toContain("    at ");
    }
    expect(g.requests).toEqual([]);
  });
});
