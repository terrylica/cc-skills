// The sender rules: for certain recipients only certain sender domains. Made-up names, a fake Gmail and a made-up sign-in
// only; no test here can reach Google. The programs are the real ones, started as an agent starts them.
//
// Run: bun test plugins/gmail-commander/scripts/sender-rules.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contentOfMail, digestOf, payloadFor, requestFor, verified, type Request } from "./gmail-cli/lib/sender-exception.ts";
import { readMime } from "./gmail-cli/lib/mime.ts";
import { SENDER_EXIT, envelopeOf, guardedGmail, judgeSenders, loadSenderRules, parseSenderRules, peopleIn } from "./gmail-cli/lib/sender-rules.ts";
import { useStandardFolder } from "./gmail-cli/lib/standard-folder.ts";
import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000);

const RULES = `# made-up
rule club
sender-domain club.example
recipient-domain club.example
recipient-domain club.example.test-google-a.com
recipient-address Ann.Private@gmail.com
recipient-address bob@example.org
exception-sender other@example.net
`;
const dir = mkdtempSync(join(tmpdir(), "sender-rules-"));
const tools = join(dir, ".claude", "tools");
mkdirSync(tools, { recursive: true });
const FILE = join(tools, "mail-sender-rules.txt");
const put = (text: string | null, required: string | null = null) => {
  rmSync(FILE, { force: true });
  rmSync(`${FILE}.required`, { force: true });
  if (text !== null) writeFileSync(FILE, text);
  if (required !== null) writeFileSync(`${FILE}.required`, required);
};
writeFileSync(join(dir, "body.md"), "Hello there.\n");

const g = startFakeGmail({ subject: "Made up", date: Date.parse("2026-12-20T00:00:00Z") });
beforeEach(() => {
  g.reset();
  g.sendAs = ["me@example.net", "me@club.example"];
  put(RULES);
  useStandardFolder(tools);
});
afterAll(() => {
  useStandardFolder(undefined);
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const { rules } = parseSenderRules(RULES);
const judge = (to: string, from?: string, conversation: string[] = []) =>
  judgeSenders(rules, { ...envelopeOf([{ name: "To", value: to }, ...(from === undefined ? [] : [{ name: "From", value: from }])]), conversation })?.rule.name;

describe("the decision", () => {
  const COVERED = ["pat@club.example", "PAT@Club.Example", "pat@mail.club.example", "pat@club.example.test-google-a.com", "pat+x@club.example", "Pat P. <pat@club.example>", '"P, at" <pat@club.example>', "x@example.com, pat@club.example", "annprivate@gmail.com", "ann.private+news@googlemail.com", "BOB+a@example.org", "=?UTF-8?B?w4lt?= <pat@club.example>", "Team: x@example.com, pat@club.example;"];
  for (const to of COVERED) {
    test(`covers ${to}`, () => {
      expect(judge(to, "me@example.net")).toBe("club");
      expect(judge(to)).toBe("club");
      expect(judge(to, "")).toBe("club");
      expect(judge(to, "me@club.example")).toBeUndefined();
      expect(judge(to, "Me <ME@CLUB.EXAMPLE>")).toBeUndefined();
    });
  }
  test("leaves others alone, near misses too", () => {
    for (const to of ["x@example.com", "pat@notclub.example", "pat@club.example.com", "bobby@example.org", "pat@example.test"]) expect(judge(to, "me@example.net")).toBeUndefined();
    expect(judge("x@example.com")).toBeUndefined();
  });
  test("a sender that only looks allowed is refused", () => {
    for (const from of ["me@sub.club.example", "me@notclub.example", '"me@club.example" <me@example.net>', "me@club.example, me@example.net", "me@club.example.evil.example", "me at club.example"]) expect(judge("pat@club.example", from)).toBe("club");
  });
  test("Cc, Bcc, Reply-To and Sender count", () => {
    const of = (...h: Array<[string, string]>) => judgeSenders(rules, envelopeOf(h.map(([name, value]) => ({ name, value }))))?.rule.name;
    expect(of(["From", "me@example.net"], ["To", "x@example.com"], ["Cc", "pat@club.example"])).toBe("club");
    expect(of(["From", "me@example.net"], ["To", "x@example.com"], ["Bcc", "pat@club.example"])).toBe("club");
    expect(of(["From", "me@club.example"], ["To", "pat@club.example"], ["Reply-To", "me@example.net"])).toBe("club");
    expect(of(["From", "me@club.example"], ["To", "pat@club.example"], ["Sender", "me@example.net"])).toBe("club");
    expect(of(["Sender", "me@club.example"], ["To", "pat@club.example"])).toBe("club");
  });
  test("recipients that cannot be read are refused, whoever they are", () => {
    expect(() => envelopeOf([{ name: "To", value: '"broken <x@example.com' }])).toThrow("cannot be read");
  });
  test("a covered address in the conversation counts", () => {
    expect(judge("x@example.com", "me@example.net", ["pat@club.example"])).toBe("club");
    expect(judge("x@example.com", "me@club.example", ["pat@club.example"])).toBeUndefined();
    expect(() => peopleIn([{ headers: [{ name: "From", value: "x@example.com" }], hidden: true }])).toThrow("who takes part");
    expect(() => peopleIn([{ headers: [] }])).toThrow("who takes part");
  });
});

describe("the file", () => {
  test("no file is no rule; with .required it must be there and whole", () => {
    put(null);
    expect(loadSenderRules()).toBeNull();
    expect(() => loadSenderRules({ mustExist: true })).toThrow("missing");
    put(null, "sender-domain club.example\n");
    expect(() => loadSenderRules()).toThrow("missing");
    put(RULES, "# c\nRECIPIENT-domain   club.example\n");
    expect(loadSenderRules()?.rules).toHaveLength(1);
    put(RULES, "recipient-address carla@example.org\n");
    expect(() => loadSenderRules()).toThrow("lack line 1");
    put(RULES, "# nothing\n");
    expect(() => loadSenderRules()).toThrow("names no line");
  });
  for (const [why, text] of Object.entries({
    "an empty file": "",
    "an unknown word": `${RULES}allow-all yes\n`,
    "a line before the first rule": `sender-domain a.example\n${RULES}`,
    "a rule without a sender": "rule a\nrecipient-domain a.example\n",
    "a rule without a recipient": "rule a\nsender-domain a.example\n",
    "a name with an address": `${RULES}recipient-address Ann <ann@example.org>\n`,
    "two rules of one name": `${RULES}${RULES}`,
    "the placeholder of the template": readFileSync(join(import.meta.dir, "../docs/mail-sender-rules.template.txt"), "utf-8"),
  })) {
    test(`refuses ${why}, and repeats no address`, () => {
      put(text);
      let said = "";
      try {
        loadSenderRules();
      } catch (e) {
        said = (e as Error).message;
      }
      expect(said).toContain("REFUSED: the sender rules cannot be used");
      expect(said).not.toContain("@");
    });
  }
});

describe("the last step before Gmail", () => {
  const raw = (from: string, to: string) => Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhello`).toString("base64url");
  const asked: string[] = [];
  const rest = (storedFrom: string, deletes = true) =>
    guardedGmail(async (path, method = "GET") => {
      asked.push(`${method} ${path.split("?")[0]}`);
      if (path === "settings/sendAs") return { sendAs: [{ sendAsEmail: "me@example.net", isPrimary: true }, { sendAsEmail: "me@club.example", verificationStatus: "accepted" }, { sendAsEmail: "new@club.example", verificationStatus: "pending" }] };
      if (method === "DELETE" && !deletes) throw new Error("no");
      if (method === "POST") return { id: "d1", message: {} };
      return path.startsWith("drafts/") ? { message: { payload: { headers: [{ name: "From", value: storedFrom }, { name: "To", value: "pat@club.example" }] } } } : {};
    });
  const make = (from: string, stored = from, deletes = true) => {
    asked.length = 0;
    return rest(stored, deletes)("drafts", "POST", { message: { raw: raw(from, "pat@club.example") } });
  };
  test("refuses before anything is written", async () => {
    await expect(make("me@example.net")).rejects.toThrow("REFUSED");
    expect(asked).toEqual([]);
  });
  test("refuses a sender that Gmail would replace by the default one", async () => {
    await expect(make("you@club.example")).rejects.toThrow("cannot send from it");
    await expect(make("new@club.example")).rejects.toThrow("cannot send from it");
    expect(asked).toEqual(["GET settings/sendAs"]);
  });
  test("deletes its own draft again when Gmail stored another sender, and says so when it cannot", async () => {
    await expect(make("me@club.example", "me@example.net")).rejects.toThrow("deleted again");
    expect(asked.at(-1)).toBe("DELETE drafts/d1");
    await expect(make("me@club.example", "me@example.net", false)).rejects.toThrow("NOBODY MAY SEND IT");
  });
  test("makes the draft with an allowed sender", async () => {
    expect((await make("me@club.example")).id).toBe("d1");
  });
  test("no other way to write a message is open", async () => {
    for (const path of ["messages/send", "drafts/send", "messages/import", "messages", "drafts/d1"]) await expect(rest("x")(path, "POST", {})).rejects.toThrow("only make drafts");
    await expect(rest("x")("drafts/d1", "PUT", {})).rejects.toThrow("only make drafts");
  });
});

// ── the real programs ──

const run = async (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), ...args], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "made-up", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};
const MAIL = ["--subject", "s", "--body", "b"];
const PROGRAMS: Record<string, string[]> = {
  "gmail draft": ["gmail-cli/cli.ts", "draft", ...MAIL],
  "gmail draft-update": ["gmail-cli/cli.ts", "draft-update", "r1", ...MAIL],
  "gmail-draft.ts": ["gmail-draft.ts", "--account", "made-up", "--body", join(dir, "body.md"), "--subject", "s"],
};
const writes = () => g.requests.filter((r) => /^(POST|DELETE|PUT)/.test(r));
const every = async (more: string[], env?: Record<string, string>) => Object.values(Object.fromEntries(await Promise.all(Object.entries(PROGRAMS).map(async ([n, a]) => [n, await run([...a, ...more], env)] as const))));
/** One after the other, each in a mailbox with one old draft, so that none of them finds the draft of another. */
const inTurn = async (more: string[]) => {
  const all: Awaited<ReturnType<typeof run>>[] = [];
  for (const a of Object.values(PROGRAMS)) {
    g.drafts = [old];
    all.push(await run([...a, ...more]));
  }
  return all;
};
const old = { id: "r1", msg: { id: "o", thread: "t9" } };

describe("every program", () => {
  test("refuses the default sender for a covered recipient, writes nothing and keeps the old draft", async () => {
    g.drafts = [old];
    for (const r of await every(["--from", "Me <me@example.net>", "--to", "x@example.com, Pat <PAT@club.example>"])) {
      expect(r.stderr).toContain('REFUSED by the sender rule "club"');
      expect(r.code).toBe(SENDER_EXIT);
    }
    expect(g.requests).toEqual([]);
  });
  test("refuses a missing sender", async () => {
    const r = await run([...PROGRAMS["gmail draft"]!, "--to", "pat@club.example"]);
    expect([r.code, g.requests]).toEqual([SENDER_EXIT, []]);
  });
  test("refuses an answer in a conversation with a covered person, whoever it goes to", async () => {
    g.msgs = [{ id: "a", thread: "t1", from: "x@example.com", cc: "pat@club.example" }];
    for (const r of await every(["--from", "me@example.net", "--to", "x@example.com", "--reply-to", "a"])) expect([r.code, r.stderr.includes("the conversation is covered")]).toEqual([SENDER_EXIT, true]);
    expect(writes()).toEqual([]);
  });
  test("finds the sender of an answer itself, and only an allowed one goes", async () => {
    g.msgs = [{ id: "a", thread: "t1", from: "pat@club.example", to: "me@club.example" }, { id: "b", thread: "t2", from: "pat@club.example", to: "me@example.net" }];
    const good = await run([...PROGRAMS["gmail draft"]!, "--to", "pat@club.example", "--reply-to", "a"]);
    expect([good.code, good.stderr, good.stdout.includes("From:     me@club.example")]).toEqual([0, "", true]);
    g.forget();
    const bad = await run([...PROGRAMS["gmail draft"]!, "--to", "pat@club.example", "--reply-to", "b"]);
    expect([bad.code, writes()]).toEqual([SENDER_EXIT, []]);
  });
  test("makes the draft from an allowed sender and names From, To and Reply-To as Gmail stored them", async () => {
    for (const r of await inTurn(["--from", "Me <me@club.example>", "--to", "Pat <pat@club.example>"])) {
      expect([r.code, r.stderr.includes("REFUSED")]).toEqual([0, false]);
      const said = r.stdout + r.stderr;
      for (const part of ["As Gmail stored it", "From:     Me <me@club.example>", "To:       Pat <pat@club.example>", "Reply-To: (not set"]) expect(said).toContain(part);
    }
  });
  test("--dry-run checks everything and writes nothing", async () => {
    for (const r of await every(["--dry-run", "--from", "me@club.example", "--to", "pat@club.example"])) expect([r.code, (r.stdout + r.stderr).includes("no draft was made")]).toEqual([0, true]);
    for (const r of await every(["--dry-run", "--from", "gone@club.example", "--to", "pat@club.example"])) expect([r.code, r.stderr.includes("cannot send from it")]).toEqual([SENDER_EXIT, true]);
    expect(writes()).toEqual([]);
  });
  test("a broken or lost file refuses every draft, to anybody", async () => {
    put("nonsense\n");
    for (const r of await every(["--from", "me@example.net", "--to", "x@example.com"])) expect(r.code).toBe(SENDER_EXIT);
    put(null, "rule club\n");
    for (const r of await every(["--from", "me@example.net", "--to", "x@example.com"])) expect(r.code).toBe(SENDER_EXIT);
    expect(g.requests).toEqual([]);
  });
  test("others get their mail as before, and without a file there is no rule", async () => {
    for (const r of await inTurn(["--from", "me@example.net", "--to", "x@example.com"])) expect(r.code).toBe(0);
    put(null);
    for (const r of await inTurn(["--from", "me@example.net", "--to", "pat@club.example"])) expect(r.code).toBe(0);
  });
  test("a second file adds rules and switches none off", async () => {
    const more = join(dir, "more.txt");
    writeFileSync(more, "rule two\nsender-domain two.example\nrecipient-domain two.example\n");
    const env = { GMAIL_SENDER_RULES_FILE: more };
    for (const to of ["pat@club.example", "x@two.example"]) expect((await run([...PROGRAMS["gmail draft"]!, "--from", "me@example.net", "--to", to], env)).code).toBe(SENDER_EXIT);
    expect((await run([...PROGRAMS["gmail draft"]!, "--from", "me@example.net", "--to", "x@example.com"], { GMAIL_SENDER_RULES_FILE: join(dir, "not-there") })).code).toBe(SENDER_EXIT);
    expect(g.requests).toEqual([]);
  });
  test("check-sender and check-sender-rules ask nobody", async () => {
    const cli = (...a: string[]) => run(["gmail-cli/cli.ts", ...a]);
    expect((await cli("check-sender", "--to", "pat@club.example", "--from", "me@example.net")).code).toBe(SENDER_EXIT);
    expect((await cli("check-sender", "--to", "x@example.com", "--bcc", "pat@club.example")).code).toBe(SENDER_EXIT);
    expect((await cli("check-sender", "--to", "pat@club.example", "--from", "me@club.example")).code).toBe(0);
    expect((await cli("check-sender-rules", FILE)).stdout).toContain("Rule club: 1 sender domain, 2 recipient domains, 2 recipient addresses, 1 exception sender.");
    expect((await cli("check-sender-rules", join(dir, "body.md"))).code).toBe(1);
    expect(g.requests).toEqual([]);
  });
});

describe("Google's connection", () => {
  // The preload answers every .json below ~/.claude from memory, so the route is named by the variable.
  const env = { GMAIL_ROUTES_FILE: join(dir, "routes.json") };
  writeFileSync(env.GMAIL_ROUTES_FILE, JSON.stringify({ "made-up": { route: "google-mcp", mailbox: "personal" } }));
  test("refuses a covered recipient even with an allowed sender, because nobody can read which one Google takes", async () => {
    for (const name of ["gmail draft", "gmail-draft.ts"]) {
      const r = await run([...PROGRAMS[name]!, "--from", "me@club.example", "--to", "pat@club.example"], env);
      expect([r.code, r.stderr.includes("cannot name the sender")]).toEqual([SENDER_EXIT, true]);
    }
    expect(g.drafts).toEqual([]);
  });
  test("makes a draft to others", async () => {
    const r = await run([...PROGRAMS["gmail draft"]!, "--from", "me@example.net", "--to", "x@example.com"], env);
    expect([r.code, g.drafts.length]).toEqual([0, 1]);
    const tried = await run([...PROGRAMS["gmail draft"]!, "--dry-run", "--from", "me@example.net", "--to", "x@example.com"], env);
    expect([tried.code, g.drafts.length]).toEqual([0, 1]);
  });
});

describe("one mail that the owner allows once", () => {
  // A made-up key in a file stands for the owner's: what signs is not tested here, only that nothing else is accepted.
  const key = (name: string) => {
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-q", "-t", "ecdsa", "-N", "", "-C", "", "-f", join(dir, name)]);
    return readFileSync(join(dir, `${name}.pub`), "utf-8").trim();
  };
  const [mine, strange] = [key("owner"), key("strange")];
  let n = 0;
  const sign = (payload: string, by = "owner", namespace = "mail-sender-exception") => {
    const file = join(dir, `payload-${++n}`);
    writeFileSync(file, payload);
    Bun.spawnSync(["/usr/bin/ssh-keygen", "-Y", "sign", "-f", join(dir, by), "-n", namespace, file], { stdout: "ignore", stderr: "ignore" });
    return { payload, signature: readFileSync(`${file}.sig`, "utf-8") };
  };
  const draft = (to: string, ...more: string[]) => run([...PROGRAMS["gmail-draft.ts"]!, "--from", "other@example.net", "--to", to, ...more]);
  const request = async (): Promise<Request> => {
    const file = join(dir, "request.json");
    const r = await draft("pat@club.example", "--dry-run", "--request-exception", file);
    expect([r.code, writes()]).toEqual([0, []]);
    return JSON.parse(readFileSync(file, "utf-8"));
  };
  const use = (signed: unknown, to = "pat@club.example", ...more: string[]) => {
    const file = join(dir, `signed-${++n}.json`);
    writeFileSync(file, JSON.stringify(signed));
    return draft(to, "--sender-exception", file, ...more);
  };
  beforeEach(() => {
    g.sendAs = ["me@example.net", "other@example.net"];
    put(`${RULES}exception-key ${mine}\n`);
  });

  test("goes once, and not a second time", async () => {
    const signed = sign(payloadFor(await request()));
    expect((await use(signed, "pat@club.example", "--dry-run")).code).toBe(0);
    const first = await use(signed);
    expect([first.code, first.stderr.includes("From:     other@example.net")]).toEqual([0, true]);
    const second = await use(signed);
    expect([second.code, second.stderr.includes("used already"), g.drafts.length]).toEqual([SENDER_EXIT, true, 1]);
  });
  test("refuses another recipient, text, key, namespace, time or sender", async () => {
    const r = await request();
    const good = payloadFor(r);
    const all = await Promise.all([
      use(sign(good), "pat@club.example, bob@example.org"),
      use(sign(good), "pat@club.example", "--cc", "x@example.com"),
      use(sign(payloadFor({ ...r, subject: "other" }))),
      use(sign(payloadFor({ ...r, texts: [{ type: "text/plain", text: "other" }] }))),
      use(sign(payloadFor({ ...r, from: "me@example.net" }))),
      use(sign(good, "strange")),
      use(sign(good, "owner", "git")),
      use(sign(payloadFor(r, 15, Date.now() - 16 * 60_000))),
      use({ ...sign(good), payload: payloadFor({ ...r, subject: "s" }) }),
      use({}),
    ]);
    expect(all.map((x) => x.code)).toEqual(all.map(() => SENDER_EXIT));
    expect(writes()).toEqual([]);
  });
  test("is off without a key, and only for a sender that the file names", async () => {
    const signed = sign(payloadFor(await request()));
    put(RULES);
    expect((await use(signed)).stderr).toContain("switched off");
    put(`${RULES.replace("exception-sender other@example.net\n", "")}exception-key ${mine}\n`);
    expect((await use(signed)).code).toBe(SENDER_EXIT);
    put(RULES);
    expect((await draft("pat@club.example", "--dry-run", "--request-exception", join(dir, "no.json"))).code).toBe(SENDER_EXIT);
    expect(writes()).toEqual([]);
  });
  test("the owner's step does not run without a terminal", async () => {
    await request();
    const r = await run(["sender-exception.ts", "approve", join(dir, "request.json"), "--out", join(dir, "x.json")]);
    expect([r.code, r.stderr.includes("in a terminal")]).toEqual([SENDER_EXIT, true]);
  });
  test("a longer life than 15 minutes is refused, and the hash covers files", async () => {
    const p = JSON.parse(payloadFor(await request()));
    await expect(verified(sign(JSON.stringify({ ...p, expires: p.issued + 3_600_000 })), [mine])).rejects.toThrow("not a valid one");
    await expect(verified(sign(JSON.stringify(p)), [strange])).rejects.toThrow("not signed");
    const raw = (file: string) => Buffer.from(`From: other@example.net\r\nTo: pat@club.example\r\nSubject: s\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: text/plain; name="a.txt"\r\nContent-Disposition: attachment; filename="a.txt"\r\n\r\n${file}\r\n--b--\r\n`).toString("base64url");
    const of = (file: string) => digestOf(contentOfMail(readMime(raw(file))));
    expect(of("one")).not.toBe(of("two"));
    expect(requestFor(readMime(raw("one")), { recipients: ["B@x.example", "a@x.example"], senders: ["O@example.net"] }, "club").recipients).toEqual(["a@x.example", "b@x.example"]);
  });
});
