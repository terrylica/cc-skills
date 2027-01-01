/** The bot and a list that is not complete (exit 8): it shows what was checked and always says what is missing. Made-up mail. */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchRecentEmails, listDrafts, listInboxEmails, searchEmails } from "./lib/gmail-client.ts";
import { leftOutLine, setMailFilter } from "./lib/mail-filter.ts";
import { startFakeGmail, type Msg } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // some tests start the real program
const dir = mkdtempSync(join(tmpdir(), "partial-lists-"));
const cli = join(dir, "gmail");
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 7_200_000 });
const env = { GMAIL_CLI_BIN: cli, GMAIL_OP_UUID: "home", AUDIT_DIR: join(dir, "audit"), FAKE_GMAIL: g.base, GMAIL_ROUTES_FILE: join(dir, "routes.json"), GMAIL_PRIVATE_ADDRESSES_FILE: join(dir, "list.txt") };
const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
Object.assign(process.env, env);
afterAll(() => {
  setMailFilter(undefined);
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});
const script = (text: string) => {
  writeFileSync(cli, `#!/bin/sh\n${text}\n`);
  chmodSync(cli, 0o755);
};
const ends = (code: number, answer: unknown) => script(`cat <<'END'\n${typeof answer === "string" ? answer : JSON.stringify(answer)}\nEND\necho 'words on stderr' >&2\nexit ${code}`);
const WHY = "2 messages could not be checked.";
const lists: Array<[string, () => Promise<object[]>]> = [["inbox", () => listInboxEmails(5)], ["search", () => searchEmails("x")], ["recent", () => fetchRecentEmails(6)], ["drafts", () => listDrafts(5)]];

beforeEach(() => {
  setMailFilter(undefined);
  g.reset();
});

describe.each(lists)("%s", (_name, list) => {
  test("what was checked is shown, and why the rest is missing", async () => {
    ends(8, { complete: false, why: WHY, results: [{ id: "a", messageId: "a" }] });
    const got = await list();
    expect(got).toHaveLength(1);
    expect(leftOutLine(got)).toBe(WHY);
  });
  test("nothing was checked: the list is empty, but never without a word", async () => {
    ends(8, { complete: false, why: WHY, left_out: { why: "1 on the drop list." }, results: [] });
    const got = await list();
    expect([got.length, leftOutLine(got)]).toEqual([0, `1 on the drop list. ${WHY}`]);
  });
  test("the caller's filter decides last, and both counts are said", async () => {
    ends(8, { complete: false, why: WHY, results: [{ id: "a", messageId: "a" }, { id: "b", messageId: "b" }] });
    setMailFilter({ judge: async () => ["hide", "show"], question: async () => {} });
    const got = await list();
    expect([got.length, leftOutLine(got)]).toEqual([1, `1 message left out: closed to this bot. ${WHY}`]);
  });
  test.each<[string, unknown]>([["a plain list", [{ id: "a" }]], ["no reason", { complete: false, results: [{ id: "a" }] }], ["one that calls itself complete", { complete: true, why: WHY, results: [{ id: "a" }] }], ["no JSON", "nonsense"], ["nothing", ""]])("exit 8 with %s shows nothing", async (_what, answer) => {
    ends(8, answer);
    await expect(list()).rejects.toThrow("nothing is shown");
  });
  test.each([1, 5, 6, 7, 9])("exit %i is a failure as before", async (code) => {
    ends(code, { complete: false, why: WHY, results: [{ id: "a" }] });
    await expect(list()).rejects.toThrow(`exit ${code}`);
  });
});

describe("with the real program", () => {
  const plain: Msg = { id: "a", thread: "ta", body: "ordinary" };
  beforeEach(() => {
    writeFileSync(env.GMAIL_PRIVATE_ADDRESSES_FILE, "boss@example.com\n");
    script(`exec env HOME='${dir}' '${process.execPath}' --preload '${join(import.meta.dir, "testing/fake-gmail-preload.ts")}' '${join(import.meta.dir, "gmail-cli/cli.ts")}' "$@"`);
  });
  test("Google's MCP connection: mail with a file cannot be checked", async () => {
    writeFileSync(env.GMAIL_ROUTES_FILE, '{"home":{"route":"google-mcp","mailbox":"personal"}}');
    g.msgs = [plain, { id: "f", thread: "tf", files: [{ filename: "plan.pdf", type: "application/pdf", content: "%PDF" }], body: "SECRET" }];
    for (const got of [await listInboxEmails(5), await searchEmails("x")]) {
      expect(got.map((m) => m.id)).toEqual(["a"]);
      expect(leftOutLine(got)).not.toBe("");
      expect(leftOutLine(got)).not.toContain("SECRET");
    }
  });
  test("the direct route: a conversation that Gmail does not give", async () => {
    writeFileSync(env.GMAIL_ROUTES_FILE, '{"home":"direct"}');
    g.msgs = [plain, { id: "f", thread: "tf", body: "SECRET" }];
    g.change = (what, answer, url) => (what === "metadata" && url.pathname.endsWith("/tf") ? "{}" : answer);
    const got = await listInboxEmails(5);
    expect(got.map((m) => m.id)).toEqual(["a"]);
    expect(leftOutLine(got)).not.toBe("");
  });
  test("everything was checked: no word about missing mail, on both routes", async () => {
    g.msgs = [plain];
    for (const routes of ['{"home":"direct"}', '{"home":{"route":"google-mcp","mailbox":"personal"}}']) {
      writeFileSync(env.GMAIL_ROUTES_FILE, routes);
      const got = await listInboxEmails(5);
      expect([got.length, leftOutLine(got)]).toEqual([1, ""]);
    }
  });
});
