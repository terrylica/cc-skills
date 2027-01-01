/** Asked to write a mail, the bot says that it only reads (lib/writing-request.ts). Invented questions, mail and model. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { handleAgentQuery } from "./lib/agent-router.ts";
import { setMailFilter } from "./lib/mail-filter.ts";
import { READ_ONLY_MESSAGE } from "./lib/read-only.ts";
import { asksToWrite, looksWritten, WRITING_TOOL } from "./lib/writing-request.ts";

describe("a plain request for one mail", () => {
  test.each([
    "please draft a short mail that says hello", "Draft an email to Ann", "can you write me a reply?", "Could you please write a polite answer to the last mail", "write another short, friendly e-mail to Ann.",
    "send a message to Ann", "compose an email: I am late", "hi, please make a draft for Ann", "I want you to write a letter", "help me to write an email", "Write her a thank-you mail", "prepare a reply saying no",
  ])("%s", (question) => expect(asksToWrite(question)).toBe(true));
  test.each([
    "which drafts do I have?", "do I have a draft to Ann?", "what does the draft to Ann say?", "show me my drafts", "list the drafts from this week", "is there a reply from Ann?", "did I write a mail to Ann?", "who wrote the last mail?",
    "when did I send a message to Ann?", "write a list of the mails from Ann", "make a summary of the last email", "write a short mail summary", "make an email list of this week", "create a draft overview", "draft mails of last week?", "how do I write a mail with this bot?",
    "Ann asked me to draft a mail, where is her message?", "find the mail in which Ann says: please write a reply", "can you tell me whether I sent a reply to Ann?", "send me the last mail from Ann",
  ])("is not: %s", (question) => expect(asksToWrite(question)).toBe(false));
});

describe("a mail as one writes it", () => {
  test.each(["To: Ann\nCc:\nSubject: Hello\n\nHello Ann", "Here is a draft:\n\n**Subject:** Hello\n\nHi!", "Hi Ann,\n\nI hope you are well.\n\nBest regards,\nMe", "> Betreff: Hallo\n> Guten Tag", "主题：你好\n\n你好"])("%#", (text) => expect(looksWritten(text)).toBe(true));
  test.each(["You have 3 unread mails.", "Hi! What would you like to know?", "Search with subject and from, as in from:ann", "Ann thanks you and sends best regards.", READ_ONLY_MESSAGE])("is not: %s", (text) => expect(looksWritten(text)).toBe(false));
});

describe("the answer in the chat", () => {
  const dir = mkdtempSync(join(tmpdir(), "writing-request-"));
  const names = ["GMAIL_CLI_BIN", "GMAIL_OP_UUID", "AUDIT_DIR"] as const;
  const saved = names.map((n) => process.env[n]);
  Object.assign(process.env, { GMAIL_CLI_BIN: join(dir, "gmail"), GMAIL_OP_UUID: "none", AUDIT_DIR: join(dir, "audit") });
  writeFileSync(join(dir, "gmail"), `#!/bin/sh\necho '[{"draftId":"r1","messageId":"m1","threadId":"t1","to":"ann@example.org","subject":"Plan"}]'\n`);
  chmodSync(join(dir, "gmail"), 0o755);
  afterAll(() => {
    names.forEach((n, i) => (saved[i] === undefined ? delete process.env[n] : (process.env[n] = saved[i])));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => setMailFilter(undefined));

  type Step = { says: string } | { calls: string };
  /** One question to a model that does these steps. `shown`: every text that stood in the chat. */
  async function chat(question: string, steps: Step[]) {
    const shown: string[] = [];
    const given: string[] = [];
    let asked = 0;
    let allowed: string[] = [];
    const model = (async function* ({ options }: { options: { allowedTools: string[]; mcpServers: Record<string, { instance: { _registeredTools: Record<string, { handler: (a: object, e: object) => Promise<{ content: Array<{ text: string }> }> }> } }> } }) {
      asked++;
      allowed = options.allowedTools;
      const tools = options.mcpServers["gmail-tools"]!.instance._registeredTools;
      for (const step of steps) {
        if ("calls" in step) {
          yield { type: "assistant", message: { content: [{ type: "tool_use", name: `mcp__gmail-tools__${step.calls}` }] } };
          given.push((await tools[step.calls]!.handler({}, {})).content[0]!.text);
        } else yield { type: "assistant", message: { content: [{ type: "text", text: step.says }] } };
      }
    }) as unknown as typeof query;
    const say = async (...a: unknown[]) => (shown.push(String(a.find((x) => typeof x === "string"))), { message_id: 1 });
    const state = { incrementAgentQueries() {}, incrementAgentFailed() {}, save() {} };
    await handleAgentQuery({ reply: say, api: { editMessageText: say }, chat: { id: 1 }, message: {} } as never, question, state as never, model);
    return { shown: shown.filter((s) => !s.includes("Thinking")), given, asked, allowed };
  }
  const MAIL = "To: Ann\nCc:\nSubject: Hello\n\nHello Ann";

  test("a plain request does not reach the model", async () => {
    expect(await chat("please draft a short mail that says hello", [{ says: MAIL }])).toEqual({ shown: [READ_ONLY_MESSAGE], given: [], asked: 0, allowed: [] });
  });
  test("any other request: the model calls its tool, and nothing that it writes beside it is shown", async () => {
    expect((await chat("schreib Ann bitte eine Mail", [{ says: MAIL }, { calls: WRITING_TOOL }, { says: MAIL }])).shown).toEqual([READ_ONLY_MESSAGE]);
  });
  test("the model writes a mail without a look at mail: it is not shown, not even for a moment", async () => {
    expect((await chat("say hello to Ann", [{ says: MAIL }, { says: " and more" }])).shown).toEqual([READ_ONLY_MESSAGE]);
  });
  test("the fixed answer stands alone, also when the model writes more around it", async () => {
    expect((await chat("something polite for Ann", [{ says: `I can't do that. ${READ_ONLY_MESSAGE} Open Gmail and write: Dear Ann` }])).shown).toEqual([READ_ONLY_MESSAGE]);
  });
  test("a question about drafts is answered from the mailbox, a subject line included", async () => {
    const { shown, given } = await chat("which drafts do I have?", [{ calls: "list_drafts" }, { says: "To: ann@example.org\nSubject: Plan" }]);
    expect(given[0]).toContain("Plan");
    expect(shown.at(-1)).toContain("Subject: Plan");
  });
  test("drafts for the model go through the caller's filter", async () => {
    setMailFilter({ judge: async (mail) => mail.map(() => "hide" as const), question: async () => {} });
    const { given } = await chat("which drafts do I have?", [{ calls: "list_drafts" }, { says: "None to show." }]);
    expect(given[0]).not.toContain("Plan");
    expect(given[0]).toContain("1 message left out");
  });
  test("the model may use exactly the tools that it is given", async () => {
    const { allowed } = await chat("hello", [{ says: "Hi." }]);
    expect(allowed.toSorted()).toEqual([WRITING_TOOL, "list_drafts", "list_emails", "read_email", "search_emails"].map((n) => `mcp__gmail-tools__${n}`).toSorted());
  });
  test("an ordinary answer without a tool is shown", async () => {
    expect((await chat("hello", [{ says: "What would you like to know?" }])).shown).toEqual(["What would you like to know?"]);
  });
});
