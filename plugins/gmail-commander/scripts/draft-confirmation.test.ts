// Every draft needs the owner's confirmation of its sender. Made-up names, a fake Gmail and a made-up sign-in only; no test
// here can reach Google. The programs and the hook are the real ones.
//
// Run: bun test plugins/gmail-commander/scripts/draft-confirmation.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NO, YES, cardFor, cardText, confirmedIn, differences, fieldsOf, payloadFor, readCard, type Fields } from "./gmail-cli/lib/draft-confirmation.ts";
import { parseSenderRules } from "./gmail-cli/lib/sender-rules.ts";
import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000);

const dir = mkdtempSync(join(tmpdir(), "draft-confirmation-"));
const tools = join(dir, ".claude", "tools");
const records = join(tools, "mail-confirmations");
mkdirSync(tools, { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
const routes = join(dir, "routes.json");
writeFileSync(routes, JSON.stringify({ "made-up": { route: "google-mcp", mailbox: "personal" } }));
const GOOGLE = { GMAIL_ROUTES_FILE: routes };
const RULES = "no-sending\nconfirm-drafts\nrule club\nsender-domain club.example\nrecipient-domain club.example\nnever-sender shop@example.net\n";
const put = (text: string) => writeFileSync(join(tools, "mail-sender-rules.txt"), text);

const g = startFakeGmail({ subject: "Made up", date: Date.parse("2026-12-20T00:00:00Z") });
beforeEach(() => {
  g.reset();
  g.sendAs = ["me@example.net", "me@club.example", "shop@example.net"];
  rmSync(records, { recursive: true, force: true });
  put(RULES);
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const start = async (cmd: string[], env: Record<string, string> = {}, stdin = "") => {
  const p = Bun.spawn(cmd, { cwd: import.meta.dir, env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "made-up", ...env }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};
const program = (args: string[], env?: Record<string, string>) => start(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], env);
const BUILDER = ["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), "--subject", "Hello"];
const CLI = ["gmail-cli/cli.ts", "draft", "--subject", "Hello", "--body", "b"];
const FROM = ["--from", "Me Myself <me@example.net>"];
const TO = ["--to", "Pat <x@example.com>"];
const writes = () => g.requests.filter((r) => /^(POST|DELETE|PUT)/.test(r));

/** The card that a refusal prints. */
const cardIn = (said: string) => JSON.parse(said.split("\n").find((l) => l.startsWith('{"questions"')) ?? "{}") as ReturnType<typeof cardFor>;
/** The owner answers a card: Claude Code hands question and answer to the hook. */
const answer = (card: ReturnType<typeof cardFor>, label = YES) => {
  const question = card.questions[0]!.question;
  return start(["bun", join(import.meta.dir, "../hooks/draft-confirmation-card.ts")], {}, JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: card, tool_response: { questions: card.questions, answers: { [question]: label } } }));
};

const F: Fields = { from: { name: "Me Myself", address: "me@example.net" }, to: ["x@example.com"], cc: [], bcc: [], replyTo: [], subject: "Hello" };

describe("the card", () => {
  test("names every field, and only the exact text is read back", () => {
    for (const f of [F, { ...F, from: { name: "", address: "a@b.example" } }, { ...F, to: ["a@x.example", "b@x.example"], cc: ["c@x.example"], bcc: ["d@x.example"], replyTo: ["e@x.example"], subject: "To: nobody <x>" }]) {
      expect(readCard(cardText(f))).toEqual(f);
      for (const bad of [`${cardText(f)}\nmore`, ` ${cardText(f)}`, cardText(f).replace("Subject:", "subject:"), cardText(f).replace("Cc: ", "Cc:  ")]) expect(readCard(bad)).toBeUndefined();
    }
  });
  test("fits the question tool", () => {
    const q = cardFor(F).questions[0]!;
    expect([q.header.length <= 12, q.options.length, q.options[0]!.label]).toEqual([true, 2, YES]);
  });
  test("only the exact yes counts", () => {
    const of = (answers: Record<string, unknown>, more = {}) => confirmedIn({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_response: { answers }, ...more }).length;
    expect(of({ [cardText(F)]: YES })).toBe(1);
    for (const a of [NO, "yes", `${YES} `, "", ["x"], true]) expect(of({ [cardText(F)]: a })).toBe(0);
    expect(of({ "Make this draft?": YES })).toBe(0);
    expect(of({ [cardText(F)]: YES }, { tool_name: "Bash" })).toBe(0);
    expect(of({ [cardText(F)]: YES }, { hook_event_name: "PreToolUse" })).toBe(0);
  });
  test("names and addresses are compared, not how they are written", () => {
    const h = (from: string, to = "X <X@example.com>") => fieldsOf([{ name: "From", value: from }, { name: "To", value: to }, { name: "Subject", value: "Hello" }]);
    expect(differences(h('"Me Myself" <ME@example.net>'), F)).toEqual([]);
    expect(differences(h("=?UTF-8?B?TWUgTXlzZWxm?= <me@example.net>"), F)).toEqual([]);
    expect(differences(h("Me <me@example.net>"), F)).toEqual(["From (name and address)"]);
    expect(differences(h("Me Myself <you@example.net>", "y@example.com"), F)).toEqual(["From (name and address)", "To"]);
  });
});

describe("the rules file", () => {
  test("the new lines", () => {
    const { rules, faults } = parseSenderRules(RULES);
    expect([faults, rules.noSending, rules.confirm, rules.rules[0]!.never]).toEqual([[], true, true, ["shop@example.net"]]);
    expect(parseSenderRules("no-sending\n").faults).toEqual([]);
    for (const bad of ["no-sending please\n", "confirm-key x\nconfirm-drafts\n", "confirm-key ssh-ed25519 AAAA\nno-sending\n"]) expect(parseSenderRules(bad).faults.length).toBeGreaterThan(0);
  });
});

describe("a draft", () => {
  for (const [name, args] of Object.entries({ builder: BUILDER, cli: CLI })) {
    test(`${name}: refused without the owner's yes, made once with it`, async () => {
      const run = () => program([...args, ...FROM, ...TO]);
      const first = await run();
      expect([first.code, first.stderr.includes("the owner has not confirmed it"), writes()]).toEqual([9, true, []]);
      const card = cardIn(first.stderr);
      expect(card.questions[0]!.question).toBe(cardText(F));
      await answer(card, NO);
      expect((await run()).code).toBe(9);
      expect((await answer(card)).stdout).toContain("confirmation is recorded");
      const made = await run();
      expect([made.code, g.drafts.length]).toEqual([0, 1]);
      for (const part of ["From:     Me Myself <me@example.net>", "To:       Pat <x@example.com>", "Reply-To: (not set", "Subject:  Hello"]) expect(made.stdout + made.stderr).toContain(part);
      const again = await run();
      expect([again.code, again.stderr.includes("used already"), g.drafts.length]).toEqual([9, true, 1]);
    });
  }
  test("a confirmation is good for nothing else", async () => {
    await answer(cardFor(F));
    for (const other of [
      ["--from", "Me <me@example.net>", ...TO],
      ["--from", "Me Myself <me@club.example>", ...TO],
      [...FROM, ...TO, "--cc", "y@example.com"],
      [...FROM, "--to", "y@example.com"],
    ]) expect((await program([...BUILDER, ...other])).code).toBe(9);
    expect((await program([...BUILDER.slice(0, -1), "Other", ...FROM, ...TO])).code).toBe(9);
    expect(writes()).toEqual([]);
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(0);
  });
  test("a dry run does not use it up", async () => {
    await answer(cardFor(F));
    expect((await program([...BUILDER, ...FROM, ...TO, "--dry-run"])).code).toBe(0);
    expect([writes().length, (await program([...BUILDER, ...FROM, ...TO])).code]).toEqual([0, 0]);
  });
  test("no sender is never filled in", async () => {
    const r = await program([...CLI, ...TO]);
    expect([r.code, r.stderr.includes("names no sender"), writes()]).toEqual([9, true, []]);
  });
  test("run out, or longer than allowed: refused", async () => {
    mkdirSync(records, { recursive: true });
    const old = JSON.parse(payloadFor(F, Date.now() - 31 * 60_000));
    const long = { ...JSON.parse(payloadFor(F)), expires: Date.now() + 86_400_000 };
    for (const p of [old, long]) writeFileSync(join(records, `${p.nonce}.json`), JSON.stringify({ payload: JSON.stringify(p) }));
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(9);
    expect(writes()).toEqual([]);
  });
  test("an address that the mailbox does not own is refused before the owner is asked", async () => {
    const r = await program([...BUILDER, "--from", "you@example.net", ...TO]);
    expect([r.code, r.stderr.includes("cannot send from the named sender"), r.stderr.includes('{"questions"')]).toEqual([9, true, false]);
  });
  test("another sender for a covered person: only when the owner names it, and never one of the never list", async () => {
    const to = ["--to", "pat@club.example"];
    const first = await program([...BUILDER, ...FROM, ...to]);
    expect([first.code, first.stderr.includes("This sender is another one")]).toEqual([9, true]);
    await answer(cardIn(first.stderr));
    expect((await program([...BUILDER, ...FROM, ...to])).code).toBe(0);
    await answer(cardFor({ ...F, from: { name: "", address: "shop@example.net" }, to: ["pat@club.example"] }));
    const never = await program([...BUILDER, "--from", "shop@example.net", ...to]);
    expect([never.code, never.stderr.includes("never list"), never.stderr.includes('{"questions"'), g.drafts.length]).toEqual([9, true, false, 1]);
  });
  test("what Gmail stored otherwise is a failure, and the draft goes again", async () => {
    await answer(cardFor(F));
    g.change = (what, got) => (what.startsWith("drafts/") ? JSON.parse(JSON.stringify(got).replaceAll("Me Myself", "Somebody")) : undefined);
    const r = await program([...BUILDER, ...FROM, ...TO]);
    expect([r.code, r.stderr.includes("another From (name and address)"), g.drafts.length]).toEqual([9, true, 0]);
  });
  test("Google's connection: another sender than confirmed is a failure", async () => {
    await answer(cardFor(F));
    g.mcp = { mailbox: "default@example.net" };
    const r = await program([...CLI, ...FROM, ...TO], GOOGLE);
    expect([r.code, r.stderr.includes("NOBODY MAY SEND IT")]).toEqual([9, true]);
    g.reset();
    expect((await program([...CLI, ...FROM, ...TO], GOOGLE)).code).toBe(9);
    expect(g.drafts).toEqual([]);
  });
});

describe("with a confirm-key", () => {
  const key = (name: string) => {
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-q", "-t", "ecdsa", "-N", "", "-C", "", "-f", join(dir, name)]);
    return readFileSync(join(dir, `${name}.pub`), "utf-8").trim();
  };
  const mine = key("owner");
  key("strange");
  const sign = (by: string, namespace = "mail-draft-confirmation") => {
    const payload = payloadFor(F);
    const nonce = JSON.parse(payload).nonce as string;
    writeFileSync(join(dir, nonce), payload);
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-Y", "sign", "-f", join(dir, by), "-n", namespace, join(dir, nonce)], { stdout: "ignore", stderr: "ignore" });
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, `${nonce}.json`), JSON.stringify({ payload, signature: readFileSync(join(dir, `${nonce}.sig`), "utf-8") }));
  };
  test("the card alone makes no record, a strange key none that counts, the owner's does", async () => {
    put(`${RULES}confirm-key ${mine}\n`);
    await answer(cardFor(F));
    expect(existsSync(records) ? readdirSync(records) : []).toEqual([]);
    sign("strange");
    sign("owner", "git");
    const r = await program([...BUILDER, ...FROM, ...TO]);
    expect([r.code, r.stderr.includes("not signed by the owner's key"), r.stderr.includes("confirm-draft.ts sign")]).toEqual([9, true, true]);
    sign("owner");
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(0);
  });
  test("the owner's step needs a terminal and a real card", async () => {
    put(`${RULES}confirm-key ${mine}\n`);
    writeFileSync(join(dir, "card.json"), JSON.stringify(cardFor(F)));
    expect((await start(["bun", "confirm-draft.ts", "sign", join(dir, "card.json")])).stderr).toContain("in a terminal");
    writeFileSync(join(dir, "card.json"), JSON.stringify({ questions: [{ question: "Draft?" }] }));
    expect((await start(["bun", "confirm-draft.ts", "sign", join(dir, "card.json")])).stderr).toContain("not the card");
  });
});
