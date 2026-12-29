// The live check itself, offline: against the fake Google, in a mailbox that also holds unrelated mail.
//
// Run: bun test plugins/gmail-commander/scripts/google-mcp-live-check.test.ts
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { startFakeGmail } from "./testing/fake-gmail.ts";
import { limitWithoutWaiting } from "./testing/fake-google-mcp.ts";
import { PLACES } from "./gmail-cli/lib/google-mcp.ts";
import { liveCheck } from "./testing/google-mcp-live-check.ts";
import { Gate, REST_ROOT, within } from "./testing/own-mail-gate.ts";
import { SCOPE, withToken } from "./testing/test-mailbox-sign-in.ts";
import { GOOGLE_MCP_URL } from "./gmail-cli/lib/google-mcp-client.ts";

const g = startFakeGmail({ subject: "Kitchen quote", date: Date.now() });
afterAll(() => g.stop());
const sent: string[] = [];
const network = (async (url: string, init?: RequestInit) => {
  sent.push(`${url} ${init?.body ?? ""}`);
  return fetch(String(url).startsWith(GOOGLE_MCP_URL) ? `${g.base}/mcp/v1` : String(url).replace("https://gmail.googleapis.com", g.base), init);
}) as typeof fetch;

beforeEach(() => {
  g.reset();
  sent.length = 0;
  g.msgs = [{ id: "real", thread: "real-t", from: "builder@example.net", body: "The tiles arrive on Friday." }];
  g.drafts = [];
});
const check = async (mailbox = "me@example.net") => {
  const said: string[] = [];
  const code = await liveCheck(mailbox, "made-up", network, (l) => void said.push(l), 1, limitWithoutWaiting());
  const out = said.join("\n");
  // Whatever happened: the unrelated message was never asked for, printed or changed.
  for (const words of ["real", "builder", "tiles", "Kitchen"]) expect(sent.join("\n") + out).not.toContain(words);
  expect(g.msgs[0]!.labels).toBeUndefined();
  return { code, out };
};
const own = () => [...g.msgs.slice(1), ...g.drafts.map((d) => d.msg)];
const trashed = () => own().every((m) => m.labels?.includes("TRASH"));

describe("the live check", () => {
  test("answers every open question, and cleans up", async () => {
    const { code, out } = await check();
    // This fake's phrase search covers the text alone, as Gmail's own search may.
    for (const place of PLACES) expect(out).toMatch(new RegExp(`\\| ${place} \\| NOT found.* \\| NOT found.* \\| NOT found.* \\| NOT found \\|`));
    expect(out).toContain("| Delivered-To | NOT found (only by an operator) |");
    expect(out).toContain('SEARCH_FINDS as proved: {"plain":[],"plus":[],"dots":[],"domain":[],"namesHitsOnly":true}');
    expect(out).toMatch(/NOT PROVED.*plain: every header; plus: every header; dots: every header; domain: every header/);
    expect(out).toContain("| attachment, delivered to a private address | unchecked | unchecked |");
    expect(out).toMatch(/Moved to Trash: (\d+) of this run's \1 own/);
    expect([code, trashed()]).toEqual([1, true]);
  });

  test("notices when the search does find the other forms", async () => {
    g.mcp.findsForms = g.mcp.phraseInHeaders = true;
    const { code, out } = await check();
    for (const place of PLACES) expect(out).toContain(`| ${place} | found | found | found | found |`);
    expect(out).toContain("Everything the route rests on is proved.");
    expect(out).toContain("| attachment, delivered to a private address | private | private |");
    expect(out).toContain("| with an attachment | clear | clear |");
    expect([code, trashed()]).toEqual([0, true]);
  });

  test("one header place without proof is named, is not success, and keeps attachments hidden", async () => {
    g.mcp.phraseInHeaders = true;
    g.mcp.indexed = (m, kind) => !(kind === "phrase" && m.payload && String((m.payload.headers as Array<{ name: string; value: string }>).find((h) => h.name === "Subject")?.value).endsWith("Reply-To-plain"));
    const { code, out } = await check();
    expect(out).toMatch(/NOT PROVED.*plain: Reply-To; plus: every header.*domain: Reply-To/);
    expect(out).toContain("| with an attachment | unchecked | unchecked |");
    expect(code).toBe(1);
  });

  test("messages the search does not find in time are not taken for a proof", async () => {
    g.mcp.indexed = (_m, kind) => kind !== "subject";
    const { code, out } = await check();
    expect(out).toContain("more than two minutes by subject");
    expect(out).toContain("NOT PROVED");
    expect(code).toBe(1);
  });

  test("another mailbox: nothing is stored", async () => {
    const { code, out } = await check("someone@example.org");
    expect([code, sent.length]).toEqual([2, 1]);
    expect(out).toContain("not the one given");
  });

  test("an answer that names unrelated mail ends it, and it still cleans up", async () => {
    g.mcp.change = (tool, a) => (tool === "search_threads" && a.query.includes(" cc:") ? { threads: [{ id: "real-t" }] } : undefined);
    const { code, out } = await check();
    expect(code).toBe(2);
    expect(out).toContain("named an id outside this run");
    expect([own().length > 0, trashed()]).toEqual([true, true]);
  });
});

test("a stop by Ctrl-C still cleans up all of it", async () => {
  g.mcp.change = (tool) => void (tool === "get_thread" && process.emit("SIGINT"));
  const { code, out } = await check();
  expect(code).toBe(2);
  expect(out).toContain("stopped by request");
  expect(out).not.toContain("may be left");
  expect([own().length > 50, trashed()]).toEqual([true, true]);
});

test("the gate lets no wider search out", async () => {
  const run = { code: "gmlc0", rfcIds: ["m@x.example"], messages: ["m1"], threads: ["t1"] };
  const passes = async (query: string) => {
    let out = false;
    const gate = new Gate(run, {}, true).wrap((async () => ((out = true), Response.json({ id: 1, jsonrpc: "2.0", result: { structuredContent: {} } }))) as unknown as typeof fetch);
    await gate(GOOGLE_MCP_URL, { method: "POST", body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "search_threads", arguments: { query } } }) });
    return out;
  };
  for (const q of [within(run), "rfc822msgid:m@x.example", `({from:a "b c"} after:2026/01/01) ${within(run)}`]) expect([q, await passes(q)]).toEqual([q, true]);
  for (const q of ["", "in:anywhere", `x ${within(run)}`, `(a) OR (b) ${within(run)}`, `("a) ${within(run)}`, `${within(run)} OR a`, "rfc822msgid:other@x.example"]) expect([q, await passes(q)]).toEqual([q, false]);
  let reached = 0;
  const inner = (async () => (reached++, Response.json({}))) as unknown as typeof fetch;
  for (const path of ["messages", "messages/m1", "drafts", "drafts/d1"]) await new Gate(run, {}, true).wrap(inner)(`${REST_ROOT}gmail/v1/users/me/${path}`);
  for (const [name, args] of [["list_drafts", { query: within(run) }], ["get_draft", { draftId: "m1" }], ["create_draft", { replyToMessageId: "m1", subject: run.code }]] as const) {
    await new Gate(run, {}, true).wrap(inner)(GOOGLE_MCP_URL, { method: "POST", body: JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }) });
  }
  expect(reached).toBe(0);
});

test("the sign-in for the test mailbox hands its token to one command and gives it back", async () => {
  const seen: string[] = [];
  const google = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (seen.push(new URL(r.url).pathname), Response.json({ access_token: "made-up", scope: SCOPE })) });
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const root = `http://127.0.0.1:${google.port}`;
  const visit = (url: string) => {
    const q = new URL(url).searchParams;
    void fetch(`${q.get("redirect_uri")}/?state=${q.get("state")}&code=x`);
  };
  let token = "";
  const code = await withToken({ client_id: "c", client_secret: "s" }, "a@example.com", visit, async (t) => ((token = t), 5), { auth: root, token: `${root}/token`, revoke: `${root}/revoke` }, 2000);
  quiet.mockRestore();
  google.stop(true);
  expect([code, token, seen]).toEqual([5, "made-up", ["/token", "/revoke"]]);
});
