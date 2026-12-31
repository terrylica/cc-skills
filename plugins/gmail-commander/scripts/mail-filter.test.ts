/** The caller's filter (lib/mail-filter.ts) at the Gmail client of the bot, with a stand-in for the `gmail` program. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDraft, fetchRecentEmails, listDrafts, listInboxEmails, readEmail, searchEmails, updateDraft } from "./lib/gmail-client.ts";
import { FORWARDED_MESSAGE, HIDDEN_MESSAGE, UNJUDGED_MESSAGE, assertQuestion, assertShown, leftOutLine, setMailFilter, type MailToJudge, type MailVerdict } from "./lib/mail-filter.ts";

const dir = mkdtempSync(join(tmpdir(), "mail-filter-"));
const cli = join(dir, "gmail");
const ran = join(dir, "ran");
const saved = { ...process.env };
Object.assign(process.env, { GMAIL_CLI_BIN: cli, GMAIL_OP_UUID: "none", AUDIT_DIR: join(dir, "audit") });
afterAll(() => {
  setMailFilter(undefined);
  for (const k of ["GMAIL_CLI_BIN", "GMAIL_OP_UUID", "AUDIT_DIR"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  rmSync(dir, { recursive: true, force: true });
});
const says = (text: string) => {
  writeFileSync(cli, `#!/bin/sh\ntouch '${ran}'\ncat <<'END'\n${text}\nEND\n`);
  chmodSync(cli, 0o755);
};
let asked: MailToJudge[] = [];
const answer = (...verdicts: unknown[]) =>
  setMailFilter({
    judge: async (mail) => {
      asked = [...mail];
      return verdicts as MailVerdict[];
    },
    question: async (text) => {
      if (text.includes("closed")) throw new Error("not this one");
    },
  });
const MAIL = JSON.stringify(["a", "b", "c", "d"].map((id) => ({ id, threadId: `t${id}`, subject: `subject ${id}`, labels: ["INBOX"], attachments: [{ filename: `${id}.pdf`, size: 1 }] })));
const lists: Array<[string, () => Promise<object[]>]> = [
  ["inbox", () => listInboxEmails(5)],
  ["search", () => searchEmails("x")],
  ["recent", () => fetchRecentEmails(6)],
];

beforeEach(() => {
  setMailFilter(undefined);
  asked = [];
  rmSync(ran, { force: true });
  says(MAIL);
});

describe("lists", () => {
  test.each(lists)("%s: only what the filter calls `show` is there, the rest is counted", async (_name, list) => {
    answer("show", "hide", "unchecked", "SHOW");
    const got = await list();
    expect(got).toMatchObject([{ id: "a" }]);
    expect(leftOutLine(got)).toBe("1 message left out: closed to this bot. 2 messages left out: could not be checked.");
    expect(asked[1]).toEqual({ id: "b", threadId: "tb", texts: ["b", "tb", "subject b", "INBOX", "b.pdf"] });
  });
  test("drafts are judged by their message", async () => {
    says('[{"draftId":"r1","messageId":"m1","threadId":"t1"},{"draftId":"r2","messageId":"m2","threadId":"t2"}]');
    answer("hide", "show");
    expect(await listDrafts()).toMatchObject([{ messageId: "m2" }]);
    expect(asked.map((m) => m.id)).toEqual(["m1", "m2"]);
  });
  test("an answer that is too short, or an error, shows nothing", async () => {
    answer("show");
    await expect(listInboxEmails(5)).rejects.toThrow("nothing is shown");
    setMailFilter({ judge: () => Promise.reject(new Error("no list")), question: async () => {} });
    await expect(listInboxEmails(5)).rejects.toThrow("no list");
  });
  test("without a filter nothing changes", async () => {
    const got = await listInboxEmails(5);
    expect(got).toHaveLength(4);
    expect(leftOutLine(got)).toBe("");
  });
});

describe("one message", () => {
  test("it is read only when the filter shows it", async () => {
    says("ID: a\nthe text");
    answer("hide");
    await expect(readEmail("a")).rejects.toThrow(HIDDEN_MESSAGE);
    expect(asked).toEqual([{ id: "a", texts: ["ID: a\nthe text\n"] }]);
    answer("unchecked");
    await expect(readEmail("a")).rejects.toThrow(UNJUDGED_MESSAGE);
    answer("show");
    expect(await readEmail("a")).toContain("the text");
  });
  test("no draft is made in answer to a hidden message", async () => {
    answer("hide");
    const draft = { to: "x@example.com", subject: "s", body: "b", replyTo: "a" };
    await expect(createDraft(draft)).rejects.toThrow(HIDDEN_MESSAGE);
    await expect(updateDraft("r1", draft)).rejects.toThrow(HIDDEN_MESSAGE);
    expect(existsSync(ran)).toBe(false);
    answer("show");
    await createDraft(draft);
    expect(existsSync(ran)).toBe(true);
  });
  test("a question that is over begins no draft, also when the check ended after it", async () => {
    const stop = new AbortController();
    let given: number | undefined;
    setMailFilter({
      judge: async (_mail, until) => {
        given = until;
        stop.abort();
        return ["show"];
      },
      question: async () => {},
    });
    await expect(createDraft({ to: "x@example.com", subject: "s", body: "b", replyTo: "a" }, { until: 42, signal: stop.signal })).rejects.toThrow();
    expect(given).toBe(42);
    expect(existsSync(ran)).toBe(false);
  });
  test("without a filter it may be shown", async () => {
    await assertShown("a", ["x"]);
  });
});

describe("a free question", () => {
  test("the filter decides, and a forwarded message is never given to the model", async () => {
    answer();
    await assertQuestion("what is new?", false);
    await expect(assertQuestion("closed", false)).rejects.toThrow("not this one");
    await expect(assertQuestion("what is new?", true)).rejects.toThrow(FORWARDED_MESSAGE);
  });
  test("without a filter nothing changes", async () => {
    await assertQuestion("closed", true);
  });
});
