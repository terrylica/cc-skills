// Every draft needs the owner's confirmation of its sender. Made-up names, a fake Gmail and a made-up sign-in only; no test
// here can reach Google. The programs and the hook are the real ones.
//
// Run: bun test plugins/gmail-commander/scripts/draft-confirmation.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXCEPTION, NO, TAKE, YES, cardFor, cardText, confirmedIn, fieldsOf, headerDifferences, payloadFor, readCard, type Fields } from "./gmail-cli/lib/draft-confirmation.ts";
import { parseSenderRules } from "./gmail-cli/lib/sender-rules.ts";
import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000);

const dir = mkdtempSync(join(tmpdir(), "draft-confirmation-"));
const tools = join(dir, ".claude", "tools");
const records = join(tools, "mail-confirmations");
mkdirSync(tools, { recursive: true });
writeFileSync(join(dir, "body.md"), "Hello there.\n");
const routes = join(dir, "routes.json");
writeFileSync(routes, JSON.stringify({ "made-up": { route: "google-mcp", mailbox: "personal", drafts_from: "me@example.net" }, silent: { route: "google-mcp", mailbox: "personal" } }));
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

/** Runs it, answers the card that the refusal prints, and gives that card. */
const ask = async (args: string[], label?: string, env?: Record<string, string>) => {
  const r = await program(args, env);
  const card = cardIn(r.stderr);
  if (!card.questions) throw new Error(`no card: ${r.stderr}`);
  return { ...r, card, hook: await answer(card, label) };
};

const F: Fields = { from: { name: "Me Myself", address: "me@example.net" }, to: ["x@example.com"], cc: [], bcc: [], replyTo: [], subject: "Hello", files: [], text: "0123456789abcdef", kind: "new", people: [], outside: [], choices: [] };
const WRONG: Fields = { ...F, to: ["pat@club.example"], outside: [{ rule: "club", who: ["pat@club.example"], allowed: ["club.example", "club.test"] }], choices: ["me@club.example"] };
const many: Fields[] = [
  F,
  WRONG,
  { ...F, from: { name: "", address: "a@b.example" } },
  { ...F, to: ["a@x.example", "b@x.example"], cc: ["c@x.example"], bcc: ["d@x.example"], replyTo: ["e@x.example"], subject: "To: nobody <x>" },
  { ...F, kind: "reply", people: ["pat@club.example", "sam@club.example"], files: [{ name: 'a "b", c.pdf', sha: "0".repeat(16) }, { name: "", sha: "f".repeat(16) }] },
  { ...WRONG, kind: "forward", choices: [], outside: [...WRONG.outside, { rule: "two", who: ["pat@club.example"], allowed: ["two.example"] }] },
];

describe("the card", () => {
  test("names every field, and only the exact text is read back", () => {
    for (const f of many) {
      const text = cardText(f);
      expect(readCard(text)).toEqual(f);
      for (const bad of [`${text}\nmore`, ` ${text}`, text.replace("Subject:", "subject:"), text.replace("Cc: ", "Cc:  "), text.replace("This is a", "This is A")]) expect(readCard(bad)).toBeUndefined();
    }
  });
  test("a wrong sender stands at the top, with the allowed domains, and the ordinary yes is not there", () => {
    const q = cardFor(WRONG).questions[0]!;
    const top = q.question.split("\n\n")[0]!;
    for (const part of ["WRONG SENDER FOR THIS MAIL\n", "pat@club.example", "Allowed sender domains: club.example, club.test.", "me@example.net, which is not allowed"]) expect(top).toContain(part);
    expect(q.options.map((o) => o.label)).toEqual([TAKE("me@club.example"), NO, EXCEPTION("me@example.net")]);
    expect(cardFor({ ...WRONG, choices: [] }).questions[0]!.options[0]!.label).toContain("No, use a sender at club.example, club.test");
  });
  test("fits the question tool, and the answers stand in the order of their tally", () => {
    for (const f of many) {
      const q = cardFor(f).questions[0]!;
      const level = (label: string) => [...label.slice(0, 3)].reduce((n, c) => n + (c.codePointAt(0)! - 0x2800).toString(2).replaceAll("0", "").length, 0);
      const levels = q.options.map((o) => level(o.label));
      expect([q.header.length <= 12, q.options.length >= 2 && q.options.length <= 4, levels]).toEqual([true, true, levels.toSorted((a, b) => b - a)]);
    }
  });
  const of = (f: Fields, label: unknown, more = {}, card = cardFor(f)) => confirmedIn({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: card, tool_response: { answers: { [card.questions[0]!.question]: label } }, ...more });
  test("only the exact yes counts", () => {
    expect(of(F, YES)).toEqual([F]);
    for (const a of [NO, "yes", `${YES} `, "", ["x"], true, EXCEPTION("me@example.net")]) expect(of(F, a)).toEqual([]);
    expect(of(F, YES, { tool_name: "Bash" })).toEqual([]);
    expect(of(F, YES, { hook_event_name: "PreToolUse" })).toEqual([]);
  });
  test("a wrong sender needs its own answer; the allowed one confirms the allowed sender", () => {
    expect(of(WRONG, YES)).toEqual([]);
    expect(of(WRONG, EXCEPTION("me@example.net"))).toEqual([WRONG]);
    expect(of(WRONG, TAKE("me@club.example"))).toEqual([{ ...WRONG, from: { name: "Me Myself", address: "me@club.example" }, outside: [], choices: [] }]);
    expect(of({ ...WRONG, replyTo: ["me@example.net", "me@club.example"] }, TAKE("me@club.example"))[0]!.replyTo).toEqual(["me@club.example"]);
  });
  test("a note of the owner beside the yes makes it no yes", () => {
    const q = cardText(F);
    const said = (annotations: unknown) => of(F, YES, { tool_response: { answers: { [q]: YES }, annotations } });
    expect([said({ [q]: { notes: "but change the subject" } }).length, said({ [q]: { notes: "" } }).length, said({ [q]: {} }).length, said(undefined).length]).toEqual([0, 1, 1, 1]);
    expect(said({ "Another question?": { notes: "x" } })).toHaveLength(1);
  });
  test("a card with other answers, another order or other words confirms nothing", () => {
    const q = cardFor(WRONG).questions[0]!;
    const yes = EXCEPTION("me@example.net");
    const changed = (options: unknown[]) => of(WRONG, yes, {}, { questions: [{ ...q, options }] } as ReturnType<typeof cardFor>);
    expect(changed(q.options)).toHaveLength(1);
    expect(changed(q.options.toReversed())).toEqual([]);
    expect(changed(q.options.slice(1))).toEqual([]);
    expect(changed(q.options.map((o) => ({ ...o, description: "Recommended" })))).toEqual([]);
    expect(changed(q.options.map((o) => ({ ...o, preview: "All good" })))).toEqual([]);
  });
  test("names and addresses are compared, not how they are written", () => {
    const h = (from: string, to = "X <X@example.com>") => fieldsOf([{ name: "From", value: from }, { name: "To", value: to }, { name: "Subject", value: "Hello" }]);
    expect(headerDifferences(F, h('"Me Myself" <ME@example.net>'))).toEqual([]);
    expect(headerDifferences(F, h("=?UTF-8?B?TWUgTXlzZWxm?= <me@example.net>"))).toEqual([]);
    expect(headerDifferences(F, h("Me <me@example.net>"))).toEqual(["From (name and address)"]);
    expect(headerDifferences(F, h("Me Myself <you@example.net>", "y@example.com"))).toEqual(["From (name and address)", "To"]);
    expect(headerDifferences(h("me@example.net"), F)).toEqual([]);
    expect(headerDifferences(h("you@example.net"), F)).toEqual(["From (name and address)"]);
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
      expect(readCard(card.questions[0]!.question)).toEqual({ ...F, text: expect.any(String) });
      await answer(card, NO);
      expect((await run()).code).toBe(9);
      expect((await answer(card)).stdout).toContain("confirmation is recorded");
      const made = await run();
      expect([made.code, g.drafts.length]).toEqual([0, 1]);
      for (const part of ["From:     Me Myself <me@example.net>", "To:       Pat <x@example.com>", "Reply-To: (not set", "Subject:  Hello"]) expect(made.stdout + made.stderr).toContain(part);
      const again = await run();
      expect([again.code, again.stderr.includes("the owner has not confirmed it"), g.drafts.length]).toEqual([9, true, 1]);
    });
  }
  test("a confirmation is good for nothing else", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    const others = [
      [...BUILDER, "--from", "Me <me@example.net>", ...TO],
      [...BUILDER, "--from", "Me Myself <me@club.example>", ...TO],
      [...BUILDER, ...FROM, ...TO, "--cc", "y@example.com"],
      [...BUILDER, ...FROM, "--to", "y@example.com"],
      [...BUILDER, ...FROM, ...TO, "--attach", join(dir, "body.md")],
      [...BUILDER.slice(0, -1), "Other", ...FROM, ...TO],
    ];
    expect(await Promise.all(others.map(async (o) => (await program(o)).code))).toEqual(others.map(() => 9));
    expect(writes()).toEqual([]);
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(0);
  });
  test("a dry run does not use it up", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    expect((await program([...BUILDER, ...FROM, ...TO, "--dry-run"])).code).toBe(0);
    expect([writes().length, (await program([...BUILDER, ...FROM, ...TO])).code]).toEqual([0, 0]);
  });
  test("four runs at once make one draft of one yes", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    const codes = await Promise.all([1, 2, 3, 4].map(async () => (await program([...BUILDER, ...FROM, ...TO])).code));
    expect([codes.sort(), g.drafts.length]).toEqual([[0, 9, 9, 9], 1]);
  });
  test("a changed text is made, and the output says so", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    writeFileSync(join(dir, "other.md"), "Quite another text.\n");
    const run = (...more: string[]) => program([...BUILDER.map((a) => (a === join(dir, "body.md") ? join(dir, "other.md") : a)), ...FROM, ...TO, ...more]);
    for (const more of [["--dry-run"], []]) {
      const r = await run(...more);
      expect([r.code, r.stderr.includes("CHANGED since the owner confirmed")]).toEqual([0, true]);
    }
    await ask([...BUILDER, ...FROM, ...TO]);
    expect((await program([...BUILDER, ...FROM, ...TO])).stderr).not.toContain("CHANGED");
  });
  test("files are confirmed by name and content", async () => {
    const file = join(dir, "plan, v2.txt");
    writeFileSync(file, "one");
    const run = [...BUILDER, ...FROM, ...TO, "--attach", file];
    const { card } = await ask(run);
    expect(card.questions[0]!.question).toContain('Attachments: "plan, v2.txt" (sha256 ');
    writeFileSync(file, "two");
    const r = await program(run);
    expect([r.code, r.stderr.includes("for another attachments"), writes()]).toEqual([9, true, []]);
    writeFileSync(file, "one");
    expect((await program([...run, "--dry-run"])).code).toBe(0); // the fake keeps no files
  });
  test("a yes for a new mail is none for a reply, and the card names the covered people in the conversation", async () => {
    g.msgs = [{ id: "a", thread: "t1", from: "x@example.com", cc: "Pat <pat@club.example>" }];
    const fresh = await ask([...BUILDER, ...FROM, ...TO]);
    expect(fresh.card.questions[0]!.question).toEndWith("This is a new mail. Covered people in the conversation: (none)");
    const reply = await program([...BUILDER, ...FROM, ...TO, "--reply-to", "a"]);
    const text = cardIn(reply.stderr).questions[0]!.question;
    expect([reply.code, writes(), text.startsWith("WRONG SENDER"), text.endsWith("This is a reply. Covered people in the conversation: pat@club.example")]).toEqual([9, [], true, true]);
    await answer(cardIn(reply.stderr), TAKE("me@club.example"));
    expect((await program([...BUILDER, "--from", "Me Myself <me@club.example>", ...TO, "--reply-to", "a"])).code).toBe(0);
  });
  test("a forward is called one, and the covered people in its text count", async () => {
    writeFileSync(join(dir, "fwd.md"), "See below.\n\n---------- Forwarded message ----------\nFrom: Pat <pat@club.example>\n\nHi\n");
    const r = await program(["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "fwd.md"), "--subject", "Hello", ...FROM, ...TO]);
    const text = cardIn(r.stderr).questions[0]!.question;
    expect([r.code, text.startsWith("WRONG SENDER"), text.endsWith("This is a forward. Covered people in the conversation: pat@club.example")]).toEqual([9, true, true]);
  });
  test("a name that Gmail adds to a bare sender does not cost the yes", async () => {
    const run = [...BUILDER, "--from", "me@example.net", ...TO];
    const { card } = await ask(run);
    expect(card.questions[0]!.question).toContain("From: <me@example.net> (no name given; Gmail may add one)");
    g.change = (what, got) => (what.startsWith("drafts/") ? JSON.parse(JSON.stringify(got).replaceAll('"me@example.net"', '"Me <me@example.net>"')) : undefined);
    const r = await program(run);
    expect([r.code, g.drafts.length, r.stderr.includes("From:     Me <me@example.net>")]).toEqual([0, 1, true]);
  });
  test("a used record leaves no content, and an old one is deleted", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(0);
    const left = readdirSync(records);
    expect([left.length, left[0]!.endsWith(".used"), readFileSync(join(records, left[0]!), "utf-8").includes("@")]).toEqual([1, true, false]);
    const old = join(records, `${crypto.randomUUID()}.json`);
    writeFileSync(old, "{}");
    writeFileSync(join(records, "mine.txt"), "");
    const past = new Date(Date.now() - 32 * 60_000);
    for (const f of [old, join(records, left[0]!), join(records, "mine.txt")]) utimesSync(f, past, past);
    await program([...BUILDER, ...FROM, ...TO]);
    expect(readdirSync(records)).toEqual(["mine.txt"]);
  });
  test("no sender is never filled in", async () => {
    const r = await program([...CLI, ...TO]);
    expect([r.code, r.stderr.includes("names no sender"), writes()]).toEqual([9, true, []]);
  });
  test("run out, or longer than allowed: refused", async () => {
    mkdirSync(records, { recursive: true });
    const real = readCard(cardIn((await program([...BUILDER, ...FROM, ...TO])).stderr).questions[0]!.question)!;
    const old = JSON.parse(payloadFor(real, Date.now() - 31 * 60_000));
    const long = { ...JSON.parse(payloadFor(real)), expires: Date.now() + 86_400_000 };
    for (const p of [old, long]) writeFileSync(join(records, `${p.nonce}.json`), JSON.stringify({ payload: JSON.stringify(p) }));
    expect((await program([...BUILDER, ...FROM, ...TO])).code).toBe(9);
    expect(writes()).toEqual([]);
  });
  test("an address that the mailbox does not own is refused before the owner is asked", async () => {
    const r = await program([...BUILDER, "--from", "you@example.net", ...TO]);
    expect([r.code, r.stderr.includes("cannot send from the named sender"), r.stderr.includes('{"questions"')]).toEqual([9, true, false]);
  });
  test("a wrong sender for a covered person: the habitual yes makes nothing, the allowed sender and the exception do", async () => {
    const to = ["--to", "pat@club.example"];
    const run = [...BUILDER, ...FROM, ...to];
    const first = await program(run);
    expect([first.code, first.stderr.includes("WRONG SENDER: the sender rule \"club\" allows only club.example"), first.stderr.includes("Run it again with --from me@club.example")]).toEqual([9, true, true]);
    const card = cardIn(first.stderr);
    expect(card.questions[0]!.options.map((o) => o.label)).toEqual([TAKE("me@club.example"), NO, EXCEPTION("me@example.net")]);
    for (const label of [YES, NO]) await answer(card, label);
    // A card without the warning, which an agent could write itself: its yes is for another draft.
    await answer(cardFor({ ...readCard(card.questions[0]!.question)!, outside: [], choices: [] }));
    const still = await program(run);
    expect([still.code, still.stderr.includes("warning about the sender"), writes()]).toEqual([9, true, []]);
    // The first answer: the allowed sender, in one step.
    expect((await answer(card, card.questions[0]!.options[0]!.label)).stdout).toContain("--from me@club.example");
    expect((await program(run)).code).toBe(9);
    expect((await program([...BUILDER, "--from", "Me Myself <me@club.example>", ...to])).code).toBe(0);
    // The exception, by its own answer, once.
    await answer(card, EXCEPTION("me@example.net"));
    expect([(await program(run)).code, (await program(run)).code, g.drafts.length]).toEqual([0, 9, 2]);
  });
  test("never one of the never list, and it is not offered", async () => {
    const never = await program([...BUILDER, "--from", "shop@example.net", "--to", "pat@club.example"]);
    expect([never.code, never.stderr.includes("never list"), never.stderr.includes('{"questions"'), g.drafts.length]).toEqual([9, true, false, 0]);
    g.sendAs = ["me@example.net", "shop@example.net"];
    const none = cardIn((await program([...BUILDER, ...FROM, "--to", "pat@club.example"])).stderr).questions[0]!;
    expect([none.question.includes("Allowed senders in this mailbox: (none)"), none.options[0]!.label.includes("No, use a sender at club.example")]).toEqual([true, true]);
  });
  test("check-sender does not call a wrong sender allowed because the owner could confirm it", async () => {
    const said = await Promise.all(["me@example.net", "me@club.example"].map((from) => program(["gmail-cli/cli.ts", "check-sender", "--to", "pat@club.example", "--from", from])));
    expect(said.map((r) => [r.code, (r.stdout + r.stderr).split(":")[0]])).toEqual([[9, "Not allowed"], [0, "Allowed"]]);
  });
  test("what Gmail stored otherwise is a failure, and the draft goes again", async () => {
    await ask([...BUILDER, ...FROM, ...TO]);
    g.change = (what, got) => (what.startsWith("drafts/") ? JSON.parse(JSON.stringify(got).replaceAll("Me Myself", "Somebody")) : undefined);
    const r = await program([...BUILDER, ...FROM, ...TO]);
    expect([r.code, r.stderr.includes("another From (name and address)"), g.drafts.length]).toEqual([9, true, 0]);
  });
  test("Google's connection: the sender has to be the known one before a draft is made", async () => {
    const run = [...CLI, ...FROM, ...TO];
    const other = await program([...CLI, "--from", "you@example.net", ...TO], GOOGLE);
    expect([other.code, other.stderr.includes("not the one named with --from"), other.stderr.includes('{"questions"')]).toEqual([9, true, false]);
    const unknown = await program(run, { ...GOOGLE, GMAIL_OP_UUID: "silent" });
    expect([unknown.code, unknown.stderr.includes('"drafts_from"')]).toEqual([9, true]);
    expect(g.drafts).toEqual([]);
    await ask(run, YES, GOOGLE);
    const made = await program(run, GOOGLE);
    expect([made.code, g.drafts.length]).toEqual([0, 1]);
  });
  test("Google's connection: a setting that is wrong is still found out afterwards", async () => {
    const run = [...CLI, ...FROM, ...TO];
    await ask(run, YES, GOOGLE);
    g.mcp = { mailbox: "default@example.net" };
    const r = await program(run, GOOGLE);
    expect([r.code, r.stderr.includes("NOBODY MAY SEND IT")]).toEqual([9, true]);
  });
});

describe("with a confirm-key", () => {
  const key = (name: string) => {
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-q", "-t", "ecdsa", "-N", "", "-C", "", "-f", join(dir, name)]);
    return readFileSync(join(dir, `${name}.pub`), "utf-8").trim();
  };
  const mine = key("owner");
  key("strange");
  const sign = (by: string, fields: Fields, namespace = "mail-draft-confirmation") => {
    const payload = payloadFor(fields);
    const nonce = JSON.parse(payload).nonce as string;
    writeFileSync(join(dir, nonce), payload);
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-Y", "sign", "-f", join(dir, by), "-n", namespace, join(dir, nonce)], { stdout: "ignore", stderr: "ignore" });
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, `${nonce}.json`), JSON.stringify({ payload, signature: readFileSync(join(dir, `${nonce}.sig`), "utf-8") }));
  };
  test("the card alone makes no record, a strange key none that counts, the owner's does", async () => {
    put(`${RULES}confirm-key ${mine}\n`);
    const { card } = await ask([...BUILDER, ...FROM, ...TO]);
    expect(existsSync(records) ? readdirSync(records) : []).toEqual([]);
    const fields = readCard(card.questions[0]!.question)!;
    sign("strange", fields);
    sign("owner", fields, "git");
    const r = await program([...BUILDER, ...FROM, ...TO]);
    expect([r.code, r.stderr.includes("not signed by the owner's key"), r.stderr.includes("confirm-draft.ts sign")]).toEqual([9, true, true]);
    sign("owner", fields);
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
