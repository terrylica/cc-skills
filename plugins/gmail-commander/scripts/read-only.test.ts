/**
 * The bot only reads mail: no source file of it may call anything that makes, changes, deletes or sends a mail. This test
 * reads the files as text and starts none of them.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writesMail } from "./testing/writes-mail.ts";

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf-8");
const FILES = ["bot.ts", ...readdirSync(join(import.meta.dir, "lib")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `lib/${f}`)];

describe("the files of the bot", () => {
  test("are found", () => {
    expect(FILES).toEqual(expect.arrayContaining(["bot.ts", "lib/gmail-client.ts", "lib/agent-router.ts", "lib/commands.ts", "lib/callbacks.ts"]));
  });
  test.each(FILES)("%s writes no mail", (file) => {
    expect(writesMail(read(file))).toEqual([]);
  });
  test("only gmail-client.ts starts a program", () => {
    expect(FILES.filter((f) => /\bspawn(?:Sync)?\b|child_process|Bun\.\$/.test(new Bun.Transpiler({ loader: "ts" }).transformSync(read(f))))).toEqual(["lib/gmail-client.ts"]);
  });
});

describe("a call that is put back is found (invented sources, never run)", () => {
  test.each([
    ["the list of arguments as it was", 'const args = ["draft", "--to", to]; await run(args);'],
    ["a changed draft", 'await runGmailCli("draft-update", id);'],
    ["a deleted draft, other quotes", "await runGmailCli(`draft-delete`, id);"],
    ["a shell line", 'await sh("gmail draft --to x");'],
    ["a send command", 'await run(["send", id]);'],
    ["a send command, called like the others", 'await runGmailCli("send", id);'],
    ["the function that the model had", "await createDraft(args);"],
    ["the library", 'const m = await import("../gmail-cli/lib/gmail-drafts.ts");'],
    ["the draft builder", 'Bun.spawn(["bun", "scripts/gmail-draft.ts"]);'],
    ["a draft by Gmail's client", "await client.users.drafts.create({});"],
    ["sending by Gmail's client", "await client.users.messages.send({});"],
    ["sending by address", "await fetch(`${base}/messages/send`);"],
    ["a POST to Gmail", 'await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", { method: "POST" });'],
  ])("%s", (_name, call) => {
    expect(writesMail(`export async function back(x: any) { ${call} }`)).not.toEqual([]);
  });
  test("comments and reading do not count", () => {
    expect(writesMail('// gmail draft --to x, createDraft\nawait runGmailCli("drafts", "-n", "5");\nawait client.users.drafts.list({});\nawait fetch("https://api.telegram.org/sendMessage", { method: "POST" });')).toEqual([]);
  });
});
