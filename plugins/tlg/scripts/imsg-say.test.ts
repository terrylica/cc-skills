// imsg-say end to end, with nothing sent: a fixture chat.db, and fake `imsg` / `imessage-reply` tools that write the
// "sent" row into that fixture the way Messages would. Every exit code, every refusal, ref uniqueness, the lock, crash
// recovery, migration, and the ledger line against imsg-ledger.schema.json (validated by the sevs plugin's dependency-free
// 2020-12 validator). Test numbers are 555-01xx and addresses example.com.

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../sevs/lib/jsonschema.ts";
import { appleNs, decodeAttributedBody, messageText } from "./imsg-chatdb.ts";
import { isoWithOffset, latestByRef, type LedgerLine, mintRef, readLedger, takeLock, usedRefs } from "./imsg-ledger.ts";
import { classify, lastJson, normaliseHandle, parseSince, pickRow, redact } from "./imsg-say.ts";

const HERE = import.meta.dir;
const CLI = join(HERE, "imsg-say.ts");
const SCHEMA = JSON.parse(readFileSync(join(HERE, "imsg-ledger.schema.json"), "utf8"));
const SID = "00000000-0000-4000-8000-000000000000";
const ME = "+15555550101";
const ROOT = mkdtempSync(join(tmpdir(), "imsg-say-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A typedstream-like attributedBody holding `text` (the layout decodeAttributedBody reads). */
function blobOf(text: string): Buffer {
  const t = Buffer.from(text, "utf8");
  const len = t.length < 0x80 ? Buffer.from([t.length]) : Buffer.concat([Buffer.from([0x81]), Buffer.from([t.length & 0xff, t.length >> 8])]);
  return Buffer.concat([Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+", "latin1"), len, t, Buffer.from([0x86, 0x84])]);
}

// The fake tools: read their flags, write a row into the fixture chat.db as Messages would, print what the real tool prints.
const FAKE = `#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(process.env.FAKE_VERSION ?? "0.0.0"); process.exit(0); }
writeFileSync(process.env.FAKE_CALLED, a.join("\\n"));
if (process.env.FAKE_PID) writeFileSync(process.env.FAKE_PID, String(process.pid));
// imsg's parser (Commander) reads a separate value that starts with "-" as an option: missingValue. --flag=value is one token.
const get = (f) => {
  const eq = a.find((x) => x.startsWith(f + "="));
  if (eq !== undefined) return eq.slice(f.length + 1);
  const i = a.indexOf(f);
  if (i === -1) return undefined;
  const v = a[i + 1];
  if (v !== undefined && v.length > 1 && v.startsWith("-") && !a.includes("--reply-to-guid")) { console.error("error: missingValue " + f); process.exit(64); }
  return v;
};
const mode = process.env.FAKE_MODE ?? "ok";
const reply = a.includes("--reply-to-guid");
const text = reply ? readFileSync(get("--text-file"), "utf8").replace(/\\n+$/, "") : get("--text");
const handle = get("--to");
if (mode === "sleep-first") await Bun.sleep(60000);
const db = new Database(process.env.FAKE_DB);
const chat = db.query("SELECT ROWID AS id FROM chat WHERE chat_identifier = ?").get(handle);
const guid = "SENT-" + Math.random().toString(16).slice(2, 10).toUpperCase();
if (!mode.startsWith("norow") && !mode.startsWith("fail")) {
  const blob = mode === "ok-blob";
  const storedText = mode === "wrong-text" ? "something else" : text;
  const t = Buffer.from(storedText, "utf8");
  const len = t.length < 0x80 ? Buffer.from([t.length]) : Buffer.concat([Buffer.from([0x81]), Buffer.from([t.length & 0xff, t.length >> 8])]);
  const body = Buffer.concat([Buffer.from("x\\x84\\x08NSString\\x01\\x94\\x84\\x01+", "latin1"), len, t]);
  const tog = reply && mode !== "unthreaded" ? get("--reply-to-guid") : null;
  const ns = (BigInt(Date.now() - 978307200000) * 1000000n).toString();
  const sent = mode === "unsent" ? 0 : 1;
  const r = db.query("INSERT INTO message (guid, is_from_me, text, attributedBody, service, is_sent, is_delivered, error, thread_originator_guid, date) VALUES (?, 1, ?, ?, 'iMessage', ?, ?, ?, ?, " + ns + ") RETURNING ROWID AS id")
    .get(guid, blob ? null : storedText, blob ? body : null, sent, sent, mode === "error-row" ? 22 : 0, tog);
  if (chat) db.query("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(chat.id, r.id);
  if (process.env.FAKE_BREAK_LEDGER) chmodSync(process.env.FAKE_BREAK_LEDGER, 0o400);
  if (mode === "ok-then-sleep") await Bun.sleep(60000);
  const reportedGuid = mode === "wrong-guid" ? "TARGET-0001" : guid;
  if (reply) console.log(JSON.stringify({ ok: true, sent_guid: reportedGuid, thread_originator_guid: tog, threaded: !!tog }));
  else console.log(JSON.stringify(mode === "ok-noguid" ? { status: "sent" } : { status: "sent", id: r.id, guid: reportedGuid }));
  process.exit(0);
}
if (mode === "norow") { console.log(JSON.stringify({ status: "sent" })); process.exit(0); }
if (mode === "fail-not-started") { console.error("error: target not found (disposition not_started): " + text); process.exit(1); }
if (mode === "fail-fragment") { console.error("error: could not send '" + text.slice(0, 25) + "…' to " + handle + " (disposition not_started)"); process.exit(1); }
if (mode === "fail-maybe") { console.error("error: send timed out (disposition may_have_completed)"); process.exit(1); }
if (mode === "fail-reply-3") { process.exit(3); }
console.error("error: something broke"); process.exit(1);
`;

let n = 0;
interface Case {
  dir: string;
  db: string;
  ledger: string;
  called: string;
  bin: string;
}
function fresh(): Case {
  const dir = join(ROOT, `c${n++}`);
  mkdirSync(dir, { recursive: true });
  const db = join(dir, "chat.db");
  const d = new Database(db);
  d.run(`CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE, is_from_me INTEGER, text TEXT, attributedBody BLOB,
         service TEXT, is_sent INTEGER, is_delivered INTEGER, error INTEGER, thread_originator_guid TEXT, date INTEGER)`);
  d.run("CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, style INTEGER)");
  d.run("CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER)");
  d.run(`INSERT INTO chat VALUES (1, '${ME}', 45), (2, 'chat000000000000000001', 43), (3, 'someone@example.com', 45)`);
  const old = appleNs(Date.now() - 3_600_000).toString();
  d.run(`INSERT INTO message (ROWID, guid, is_from_me, text, service, is_sent, is_delivered, error, date) VALUES
         (10, 'TARGET-0001', 0, 'Can you check the schedule?', 'iMessage', 0, 1, 0, ${old}),
         (11, 'GROUP-0001', 0, 'Group hello', 'iMessage', 0, 1, 0, ${old}),
         (12, 'TARGET-0002', 0, 'And can you also check the room?', 'iMessage', 0, 1, 0, ${old})`);
  d.run("INSERT INTO chat_message_join VALUES (1, 10), (2, 11), (1, 12)");
  d.close();
  const bin = join(dir, "fake-tool");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  return { dir, db, ledger: join(dir, "ledger", "sent.jsonl"), called: join(dir, "called"), bin };
}

const BOT_ENV = { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4-0000-4000-8000-000000000000", CLAUDE_CODE_SESSION_ID: SID };

function run(c: Case, args: string[], opts: { mode?: string; env?: Record<string, string | undefined>; body?: string } = {}) {
  const bodyFile = join(c.dir, "body.txt");
  writeFileSync(bodyFile, opts.body ?? "Hello from the imsg-say test.\nSecond line of the message.\n");
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: c.dir,
    IMSG_SAY_LEDGER: c.ledger,
    IMSG_SAY_CHAT_DB: c.db,
    IMSG_SAY_IMSG_BIN: c.bin,
    IMSG_SAY_REPLY_BIN: c.bin,
    FAKE_DB: c.db,
    FAKE_CALLED: c.called,
    FAKE_MODE: opts.mode ?? "ok",
    CLAUDE_CODE_SESSION_ID: SID,
    ...opts.env,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const full = [...args.map((x) => (x === "@body" ? bodyFile : x)), "--json", "--confirm-timeout-s", "1"];
  const p = Bun.spawnSync(["bun", CLI, ...full], { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString().trim();
  let json: any = null;
  try {
    json = JSON.parse(out.split("\n").at(-1) ?? "");
  } catch {
    json = null;
  }
  return { code: p.exitCode, json, stderr: p.stderr.toString(), called: existsSync(c.called) };
}

function schemaErrors(line: unknown) {
  return validate(SCHEMA, line);
}

describe("send: exit codes from the tool and chat.db", () => {
  test("0: sent, the row has the GUID imsg reported and ends with the footer", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--item", "42"], { env: BOT_ENV });
    expect(r.code).toBe(0);
    expect(r.json.outcome).toBe("sent_confirmed");
    const line: LedgerLine = r.json.ledger;
    expect(line.ref).toMatch(/^im:[0-9a-f]{6}$/);
    expect(line.result.guid).toMatch(/^SENT-/);
    expect(line.result.rowid).toBeGreaterThan(11);
    expect(line.channel).toBe("imessage");
    expect(line.bot).toEqual({ name: "Example Bot", id: BOT_ENV.ORCA_BOT_ID });
    expect(line.context.item).toBe("42");
    expect(line.tools.imsg).toBe("0.0.0");
    expect(schemaErrors(line)).toEqual([]);
    const sentText = readFileSync(c.called, "utf8").split("\n");
    expect(sentText.join("\n")).toContain(`via Example Bot · bot:a1b2c3d4 · cc:00000000 · ${line.ref}`);
    const lines = readLedger(c.ledger).lines;
    expect(lines.map((l) => l.result.outcome)).toEqual(["pending", "sent_confirmed"]);
    expect(lines[0]!.ref).toBe(line.ref);
    for (const l of lines) expect(schemaErrors(l)).toEqual([]);
  });

  test("0: no GUID from imsg, found by the footer's unique ref; text only in attributedBody", () => {
    const c = fresh();
    expect(run(c, ["send", "--to", ME, "--text-file", "@body"], { mode: "ok-noguid" }).code).toBe(0);
    const c2 = fresh();
    const r = run(c2, ["send", "--to", ME, "--text-file", "@body"], { mode: "ok-blob" });
    expect(r.code).toBe(0);
    expect(r.json.ledger.result.rowid).toBeGreaterThan(11);
  });

  test("3: imsg says sent but chat.db has no such row", () => {
    const r = run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "norow" });
    expect(r.code).toBe(3);
    expect(r.json.outcome).toBe("sent_unconfirmed");
  });

  test("3: the row with that GUID does not end with the footer", () => {
    expect(run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "wrong-text" }).code).toBe(3);
  });

  test("3: imsg reports may_have_completed", () => {
    expect(run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "fail-maybe" }).code).toBe(3);
  });

  test("1: imsg fails before sending, nothing in chat.db; stderr kept, text redacted", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"], { mode: "fail-not-started" });
    expect(r.code).toBe(1);
    expect(r.json.outcome).toBe("send_failed");
    expect(r.json.ledger.result.tool_exit).toBe(1);
    expect(r.json.ledger.result.tool_stderr).toContain("[text]");
    expect(r.json.ledger.result.tool_stderr).not.toContain("Hello from the imsg-say test");
  });

  test("1: the sent row carries an error", () => {
    expect(run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "error-row" }).code).toBe(1);
  });
});

describe("reply: through imessage-reply, threaded", () => {
  test("0: threaded under the target, by ROWID and by GUID", () => {
    const c = fresh();
    const r = run(c, ["reply", "--to-rowid", "10", "--text-file", "@body"]);
    expect(r.code).toBe(0);
    expect(r.json.ledger.result.thread_originator_guid).toBe("TARGET-0001");
    expect(r.json.ledger.in_reply_to).toEqual({ guid: "TARGET-0001", rowid: 10 });
    expect(r.json.ledger.handle).toBe(ME);
    expect(schemaErrors(r.json.ledger)).toEqual([]);
    expect(run(c, ["reply", "--to-guid", "TARGET-0001", "--text-file", "@body", "--to", ME]).code).toBe(0);
  });

  test("3: sent but not threaded", () => {
    expect(run(fresh(), ["reply", "--to-rowid", "10", "--text-file", "@body"], { mode: "unthreaded" }).code).toBe(3);
  });

  test("3: imessage-reply's own 'sent, unconfirmed'", () => {
    expect(run(fresh(), ["reply", "--to-rowid", "10", "--text-file", "@body"], { mode: "fail-reply-3" }).code).toBe(3);
  });
});

describe("refused before sending (exit 2, the tool never runs, a ledger line records it)", () => {
  const cases: Array<[string, string[], { env?: Record<string, string | undefined>; body?: string }]> = [
    ["body already ends with a footer", ["send", "--to", ME, "--text-file", "@body"], { body: "Hi\nvia Claude Code · cc:00000000" }],
    ["body carries an im: ref", ["send", "--to", ME, "--text-file", "@body"], { body: "Re im:c0ffee, done." }],
    ["hand-typed bot line", ["send", "--to", ME, "--text-file", "@body"], { body: "Hi\n— Example Bot · bot:a1b2c3d4" }],
    ["bot session without its id", ["send", "--to", ME, "--text-file", "@body"], { env: { ORCA_BOT_NAME: "Example Bot" } }],
    ["bot session without a session id", ["send", "--to", ME, "--text-file", "@body"], { env: { ...BOT_ENV, CLAUDE_CODE_SESSION_ID: undefined } }],
    ["a contact name instead of a handle", ["send", "--to", "Jane Example", "--text-file", "@body"], {}],
    ["reply target not in chat.db", ["reply", "--to-rowid", "999", "--text-file", "@body"], {}],
    ["reply target in a group chat", ["reply", "--to-guid", "GROUP-0001", "--text-file", "@body"], {}],
    ["--to does not match the target's chat", ["reply", "--to-rowid", "10", "--to", "+15555550102", "--text-file", "@body"], {}],
  ];
  for (const [name, args, opts] of cases) {
    test(name, () => {
      const c = fresh();
      const r = run(c, args, opts);
      expect(r.code).toBe(2);
      expect(r.called).toBe(false);
      expect(r.json.outcome).toBe("refused");
      expect(r.json.ledger.ref).toBeNull();
      const { lines } = readLedger(c.ledger);
      expect(lines).toHaveLength(1);
      expect(schemaErrors(lines[0])).toEqual([]);
    });
  }

  test("usage errors exit 2 with no ledger line", () => {
    for (const args of [["send", "--text-file", "@body"], ["send", "--to", ME], ["reply", "--text-file", "@body"], ["send", "--to", ME, "--text-file", "@body", "--service", "fax"], ["bogus"]]) {
      const c = fresh();
      const r = run(c, args);
      expect(r.code).toBe(2);
      expect(r.called).toBe(false);
      expect(existsSync(c.ledger)).toBe(false);
    }
  });

  test("a busy lock held by a live process: refused after --lock-wait-s", async () => {
    const c = fresh();
    const release = await takeLock(join(c.dir, ".local/state/imsg-say/send.lock"), 0);
    expect(release).not.toBeNull();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--lock-wait-s", "0"]);
    release?.();
    expect(r.code).toBe(2);
    expect(r.called).toBe(false);
    expect(r.json.reason).toContain("lock");
  });
});

describe("dry run", () => {
  test("prints the exact final text and the ledger line; sends and writes nothing", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--dry-run"], { env: BOT_ENV });
    expect(r.code).toBe(0);
    expect(r.called).toBe(false);
    expect(existsSync(c.ledger)).toBe(false);
    expect(r.json.outcome).toBe("dry_run");
    expect(r.json.text).toBe(`Hello from the imsg-say test.\nSecond line of the message.\nvia Example Bot · bot:a1b2c3d4 · cc:00000000 · ${r.json.ref}`);
    expect(schemaErrors(r.json.ledger)).toEqual([]);
  });
});

describe("the ledger never holds the text", () => {
  test("no line of any body appears in the ledger file, whatever the outcome", { timeout: 30_000 }, () => {
    const c = fresh();
    const secret = "Unique marker sentence 7f3a9c for the grep test.";
    for (const mode of ["ok", "norow", "fail-not-started", "fail-fragment", "error-row"]) {
      run(c, ["send", "--to", ME, "--text-file", "@body", "--resend-after-check"], { mode, body: `${secret}\nAnother private line q81.` });
    }
    run(c, ["reply", "--to-rowid", "10", "--text-file", "@body"], { body: `${secret}\nAnother private line q81.` });
    run(c, ["send", "--to", ME, "--text-file", "@body"], { body: `${secret}\nvia Claude Code · cc:00000000` });
    const raw = readFileSync(c.ledger, "utf8");
    expect(raw.split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(11);
    for (const needle of ["Unique marker sentence", "7f3a9c", "Another private line", "q81"]) expect(raw).not.toContain(needle);
    for (const l of readLedger(c.ledger).lines) expect(schemaErrors(l)).toEqual([]);
  });
});

describe("refs", () => {
  test("6 lowercase hex, never one the ledger already used", () => {
    const seq = [Uint8Array.of(0xc0, 0xff, 0xee), Uint8Array.of(0xc0, 0xff, 0xee), Uint8Array.of(0x01, 0x02, 0x03)];
    let i = 0;
    expect(mintRef(new Set(["c0ffee"]), () => seq[i++]!)).toBe("010203");
    expect(i).toBe(3);
    const used = new Set<string>();
    for (let k = 0; k < 2000; k++) {
      const r = mintRef(used);
      expect(r).toMatch(/^[0-9a-f]{6}$/);
      expect(used.has(r)).toBe(false);
      used.add(r);
    }
    expect(() => mintRef(new Set(["000000"]), () => Uint8Array.of(0, 0, 0))).toThrow();
  });

  test("consecutive sends in one ledger get distinct refs", { timeout: 20_000 }, () => {
    const c = fresh();
    for (let k = 0; k < 4; k++) expect(run(c, ["send", "--to", ME, "--text-file", "@body"], { body: `Message number ${k}.` }).code).toBe(0);
    const refs = latestByRef(readLedger(c.ledger).lines).map((l) => l.ref);
    expect(new Set(refs).size).toBe(4);
    expect(usedRefs(readLedger(c.ledger).lines).size).toBe(4);
  });
});

describe("crash safety and migration", () => {
  test("ledger migrate converts a first-format line once, schema-valid, with chat.db's facts", () => {
    const c = fresh();
    const d = new Database(c.db);
    d.run(`INSERT INTO message (ROWID, guid, is_from_me, text, service, is_sent, is_delivered, error, date) VALUES (20, 'LEGACY-0001', 1, 'x', 'iMessage', 1, 1, 0, 1)`);
    d.close();
    const old = join(c.dir, "old.jsonl");
    writeFileSync(
      old,
      `${JSON.stringify({ at: "2026-12-13T14:58:59-07:00", ref: "im:c0ffee", to: "+15555550102", bot: "Example Bot", bot_id: "a1b2c3d4-0000-4000-8000-000000000000", cc_session: SID, item: "42", in_reply_to_rowid: "10", rowid: 20, guid: "LEGACY-0001", status: "sent", text_sha256_16: "0123456789abcdef", text: "PRIVATE BODY TEXT 5x9", body: { nested: "PRIVATE" } })}\n`,
    );
    const env = { ...process.env, IMSG_SAY_LEDGER: c.ledger, IMSG_SAY_CHAT_DB: c.db } as Record<string, string>;
    for (let k = 0; k < 2; k++) expect(Bun.spawnSync(["bun", CLI, "ledger", "migrate", "--from", old], { env }).exitCode).toBe(0);
    const { lines } = readLedger(c.ledger);
    expect(lines).toHaveLength(1);
    const l = lines[0]!;
    expect(schemaErrors(l)).toEqual([]);
    expect(l.ref).toBe("im:c0ffee");
    expect(l.result).toMatchObject({ outcome: "migrated", rowid: 20, guid: "LEGACY-0001", service: "iMessage", delivered: true });
    expect(l.in_reply_to).toEqual({ guid: null, rowid: 10 });
    expect(l.migrated?.original.text_sha256_16).toBe("0123456789abcdef");
    expect(Object.keys(l.migrated?.original ?? {})).not.toContain("text");
    expect(readFileSync(c.ledger, "utf8")).not.toContain("PRIVATE");
    const show = Bun.spawnSync(["bun", CLI, "ledger", "show", "--ref", "c0ffee", "--json"], { env });
    expect(JSON.parse(show.stdout.toString()).ref).toBe("im:c0ffee");
    // A send after migration never reuses the migrated ref.
    expect(run(c, ["send", "--to", ME, "--text-file", "@body"]).json.ledger.ref).not.toBe("im:c0ffee");
  });
});

describe("pure parts", () => {
  test("classify covers every outcome", () => {
    const row = { rowid: 5, guid: "G", isFromMe: true, text: "hi\nF", service: "iMessage", isSent: true, isDelivered: true, error: 0, threadOriginatorGuid: null, chatIdentifier: ME, chatStyle: 45, date: 0n };
    const base = { mode: "send" as const, handle: ME, toolExit: 0, disposition: null, row, footer: "F", target: null, waitedS: 1 };
    expect(classify(base).exit).toBe(0);
    expect(classify({ ...base, toolExit: 1 }).exit).toBe(0);
    expect(classify({ ...base, row: { ...row, isFromMe: false } }).exit).toBe(3);
    expect(classify({ ...base, row: { ...row, error: 4 } }).exit).toBe(1);
    expect(classify({ ...base, row: { ...row, text: "hi" } }).exit).toBe(3);
    expect(classify({ ...base, row: { ...row, isSent: false } }).exit).toBe(3);
    expect(classify({ ...base, row: { ...row, chatIdentifier: "+15555550199" } }).exit).toBe(3);
    expect(classify({ ...base, mode: "reply" }).exit).toBe(3);
    const target = { ...row, guid: "T", threadOriginatorGuid: null };
    expect(classify({ ...base, mode: "reply", target, row: { ...row, threadOriginatorGuid: "T" } }).exit).toBe(0);
    expect(classify({ ...base, mode: "reply", target, row: { ...row, threadOriginatorGuid: "OTHER" } }).exit).toBe(3);
    expect(classify({ ...base, row: null }).exit).toBe(3);
    expect(classify({ ...base, row: null, toolExit: null }).exit).toBe(3);
    expect(classify({ ...base, row: null, toolExit: 1, disposition: "may_have_completed" }).exit).toBe(3);
    expect(classify({ ...base, row: null, toolExit: 1, disposition: "not_started" }).exit).toBe(1);
    expect(classify({ ...base, row: null, toolExit: 1 }).exit).toBe(1);
  });

  test("handles: E.164 or email only", () => {
    expect(normaliseHandle("+15555550101")).toBe("+15555550101");
    expect(normaliseHandle("Someone@Example.com")).toBe("someone@example.com");
    for (const bad of ["5555550101", "Jane Example", "+1 555 555 0101", ""]) expect(normaliseHandle(bad)).toBeNull();
  });

  test("redact, lastJson, parseSince, BC time", () => {
    expect(redact("failed: Hello world body", "Hello world body\nfooter")).toBe("failed: [text]");
    expect(redact("   ", "x")).toBeNull();
    expect(lastJson('noise\n{"status":"sent","id":4}\n')).toEqual({ status: "sent", id: 4 });
    expect(lastJson("nothing")).toBeNull();
    expect(parseSince("2h", 10_000_000)).toBe(10_000_000 - 7_200_000);
    expect(() => parseSince("soon")).toThrow();
    expect(isoWithOffset(new Date("2026-12-13T21:58:59Z"))).toBe("2026-12-13T14:58:59-07:00");
    expect(isoWithOffset(new Date("2026-07-01T12:00:00Z"))).toBe("2026-07-01T05:00:00-07:00");
  });

  test("attributedBody decoding, short and long strings", () => {
    expect(decodeAttributedBody(blobOf("hello"))).toBe("hello");
    const long = "x".repeat(300);
    expect(decodeAttributedBody(blobOf(long))).toBe(long);
    expect(decodeAttributedBody(null)).toBeNull();
    expect(messageText(null, blobOf("a\nb"))).toBe("a\nb");
    expect(messageText("plain", null)).toBe("plain");
  });

  test("spec is machine-readable JSON with every exit code", () => {
    const p = Bun.spawnSync(["bun", CLI, "spec"]);
    const spec = JSON.parse(p.stdout.toString());
    expect(Object.keys(spec.exit_codes)).toEqual(["0", "1", "2", "3", "4"]);
    expect(Object.keys(spec.commands)).toEqual(["send", "reply", "ledger", "spec"]);
  });
});

// ── Regressions for the independent review of PR 61 (one block per finding) ─────────────────────────────────────────

/** Outgoing rows in the fixture chat whose text carries an im: footer. */
function sentRows(c: Case): number {
  const d = new Database(c.db, { readonly: true });
  const n = (d.query("SELECT count(*) AS n FROM message WHERE is_from_me = 1 AND text LIKE '%· im:%'").get() as { n: number }).n;
  d.close();
  return Number(n);
}

function envFor(c: Case, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: c.dir,
    IMSG_SAY_LEDGER: c.ledger,
    IMSG_SAY_CHAT_DB: c.db,
    IMSG_SAY_IMSG_BIN: c.bin,
    IMSG_SAY_REPLY_BIN: c.bin,
    FAKE_DB: c.db,
    FAKE_CALLED: c.called,
    CLAUDE_CODE_SESSION_ID: SID,
    ...extra,
  };
}

/** Start a send, wait until the fake has started (and, for ok-then-sleep, written its row), then SIGKILL both. */
async function killMidSend(c: Case, mode: string): Promise<void> {
  const pidFile = join(c.dir, "fake.pid");
  const bodyFile = join(c.dir, "body.txt");
  writeFileSync(bodyFile, "Hello from the imsg-say test.\nSecond line of the message.\n");
  const p = Bun.spawn(["bun", CLI, "send", "--to", ME, "--text-file", bodyFile, "--json", "--confirm-timeout-s", "1"], {
    env: envFor(c, { FAKE_MODE: mode, FAKE_PID: pidFile }),
    stdout: "ignore",
    stderr: "ignore",
  });
  const until = Date.now() + 10_000;
  while (Date.now() < until && !(existsSync(pidFile) && (mode !== "ok-then-sleep" || sentRows(c) === 1))) await Bun.sleep(100);
  p.kill("SIGKILL");
  await p.exited;
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  } catch {
    // already gone
  }
  rmSync(c.called, { force: true });
}

describe("review 1: a ledger write failure after a real send never reads as 'failed'", () => {
  test("exit 4, the row confirmed; reconcile records it later; a re-run does not send again", { timeout: 20_000 }, () => {
    const c = fresh();
    expect(run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "Warm-up message." }).code).toBe(0);
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"], { env: { FAKE_BREAK_LEDGER: c.ledger } });
    expect(r.code).toBe(4);
    expect(r.json.outcome).toBe("sent_confirmed");
    expect(r.json.ledger_written).toBe(false);
    expect(r.json.reason).toContain("ledger");
    expect(sentRows(c)).toBe(2);
    chmodSync(c.ledger, 0o600);
    const rec = Bun.spawnSync(["bun", CLI, "ledger", "reconcile", "--json"], { env: envFor(c) });
    expect(rec.exitCode).toBe(0);
    const settled = latestByRef(readLedger(c.ledger).lines).find((l) => l.ref === r.json.ref)!;
    expect(settled.result.outcome).toBe("sent_confirmed");
    expect(settled.result.reason).toContain("recovered");
    expect(settled.result.rowid).toBe(r.json.ledger.result.rowid);
    rmSync(c.called, { force: true });
    const again = run(c, ["send", "--to", ME, "--text-file", "@body"]);
    expect(again.code).toBe(0);
    expect(again.json.outcome).toBe("already_sent");
    expect(again.called).toBe(false);
    expect(sentRows(c)).toBe(2);
    for (const l of readLedger(c.ledger).lines) expect(schemaErrors(l)).toEqual([]);
  });
});

describe("review 2: a killed send is settled from chat.db, never sent twice", () => {
  test("killed after the row was written: the re-run confirms it and sends nothing", { timeout: 30_000 }, async () => {
    const c = fresh();
    await killMidSend(c, "ok-then-sleep");
    expect(sentRows(c)).toBe(1);
    const pending = readLedger(c.ledger).lines;
    expect(pending.map((l) => l.result.outcome)).toEqual(["pending"]);
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"]);
    expect(r.code).toBe(0);
    expect(r.json.outcome).toBe("already_sent");
    expect(r.called).toBe(false);
    expect(r.stderr).toContain("recorded as sent_confirmed");
    expect(sentRows(c)).toBe(1);
    const first = latestByRef(readLedger(c.ledger).lines).find((l) => l.ref === pending[0]!.ref)!;
    expect(first.result.outcome).toBe("sent_confirmed");
    for (const l of readLedger(c.ledger).lines) expect(schemaErrors(l)).toEqual([]);
  });

  test("killed before anything was sent: the re-run is refused until --resend-after-check", { timeout: 30_000 }, async () => {
    const c = fresh();
    await killMidSend(c, "sleep-first");
    expect(sentRows(c)).toBe(0);
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"]);
    expect(r.code).toBe(2);
    expect(r.called).toBe(false);
    expect(r.json.reason).toContain("--resend-after-check");
    expect(latestByRef(readLedger(c.ledger).lines)[0]!.result.outcome).toBe("interrupted");
    const ok = run(c, ["send", "--to", ME, "--text-file", "@body", "--resend-after-check"]);
    expect(ok.code).toBe(0);
    expect(sentRows(c)).toBe(1);
  });

  test("--timeout-s bounds the worst case: a hung tool ends the run inside the budget", { timeout: 30_000 }, () => {
    const c = fresh();
    const t0 = Date.now();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--timeout-s", "15"], { mode: "sleep-first" });
    const took = Date.now() - t0;
    expect(r.code).toBe(3);
    expect(took).toBeLessThan(19_000);
    expect(r.json.ledger.result.tool_exit).toBeNull();
  });

  test("the default budget is 100 s, under Claude Code's 120 s Bash default", () => {
    const spec = JSON.parse(Bun.spawnSync(["bun", CLI, "spec"]).stdout.toString());
    expect(spec.commands.send.flags["timeout-s"].help).toContain("default 100");
  });
});

describe("review 3: a body that starts with '-' is sent as one --text=<text> token", () => {
  test("a bulleted list goes out (the fake rejects a separate value starting with '-', as imsg 0.22 does)", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "- milk\n- eggs\n" });
    expect(r.code).toBe(0);
    expect(readFileSync(c.called, "utf8")).toContain("--text=- milk");
  });
  test("a body starting with '--' too", () => {
    expect(run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { body: "--help is not a flag here" }).code).toBe(0);
  });
});

describe("review 4: no message text in the ledger", () => {
  test("a truncated fragment of the text in the tool's stderr is scrubbed", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"], { mode: "fail-fragment" });
    expect(r.code).toBe(1);
    const raw = readFileSync(c.ledger, "utf8");
    expect(raw).not.toContain("Hello from the");
    expect(raw).not.toContain("imsg-say t");
    expect(r.json.ledger.result.tool_stderr).toContain("[text]");
  });
  test("redact removes any shared stretch of 8+ characters", () => {
    const text = "Please bring the blue folder tomorrow.\nvia Claude Code · im:abcdef";
    expect(redact("x 'Please bring the bl…' y", text)).toBe("x '[text]…' y");
    expect(redact('{"text":"Please bring the blue folder tomorrow.\\nvia"}', text)).toBe('{"text":"[text]"}');
    expect(redact("the blue", text)).toBe("[text]");
    expect(redact("unrelated error 42", text)).toBe("unrelated error 42");
  });
});

describe("review 6: a missing tool is a clean refusal, with no false 'interrupted' later", () => {
  test("exit 2, one refused line, no intent line; the next send is not told about an interrupted attempt", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--imsg-bin", join(c.dir, "no-such-imsg")]);
    expect(r.code).toBe(2);
    expect(r.json.reason).toContain("not found");
    const lines = readLedger(c.ledger).lines;
    expect(lines.map((l) => l.result.outcome)).toEqual(["refused"]);
    const next = run(c, ["send", "--to", ME, "--text-file", "@body"]);
    expect(next.code).toBe(0);
    expect(next.stderr).not.toContain("stopped");
  });
});

describe("review 7: confirmation finds the right row and requires it to be sent", () => {
  test("a wrong GUID from the tool falls through to the footer search", () => {
    const r = run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "wrong-guid" });
    expect(r.code).toBe(0);
    expect(r.json.ledger.result.guid).toMatch(/^SENT-/);
  });
  test("a row with is_sent=0 is not confirmed", () => {
    const r = run(fresh(), ["send", "--to", ME, "--text-file", "@body"], { mode: "unsent" });
    expect(r.code).toBe(3);
    expect(r.json.reason).toContain("is_sent=0");
  });
  test("pickRow: the GUID row only when it is this message, in this chat", () => {
    const base = { rowid: 1, guid: "A", isFromMe: true, text: "x\nF", service: "iMessage", isSent: true, isDelivered: true, error: 0, threadOriginatorGuid: null, chatIdentifier: ME, chatStyle: 45, date: 0n };
    const other = { ...base, rowid: 2, guid: "B", text: "older" };
    expect(pickRow(other, [base], ME, "F")?.guid).toBe("A");
    expect(pickRow({ ...base, chatIdentifier: "+15555550199" }, [], ME, "F")?.chatIdentifier).toBe("+15555550199");
    expect(pickRow(base, [], ME, "F")?.guid).toBe("A");
  });
});

describe("review 9: the stale-lock takeover lets exactly one holder in", () => {
  test("concurrent takers after a dead owner never overlap", async () => {
    const dir = join(ROOT, `lock-${n++}`, "send.lock");
    mkdirSync(dir, { recursive: true });
    const dead = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: dead }));
    let holders = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const release = await takeLock(dir, 10_000, (ms) => Bun.sleep(Math.min(ms, 20)));
        expect(release).not.toBeNull();
        holders++;
        most = Math.max(most, holders);
        await Bun.sleep(30);
        holders--;
        release?.();
      }),
    );
    expect(most).toBe(1);
  });
});

// ── Regressions for the re-review of PR 61 ─────────────────────────────────────────────────────────────────────────

describe("re-review 1: already_sent only for a retry, never for a new message with the same text", () => {
  test("'Yes' to two different messages in the same chat: both replies are sent", { timeout: 20_000 }, () => {
    const c = fresh();
    const a = run(c, ["reply", "--to-guid", "TARGET-0001", "--text-file", "@body"], { body: "Yes" });
    const b = run(c, ["reply", "--to-guid", "TARGET-0002", "--text-file", "@body"], { body: "Yes" });
    expect([a.code, b.code]).toEqual([0, 0]);
    expect([a.json.outcome, b.json.outcome]).toEqual(["sent_confirmed", "sent_confirmed"]);
    expect(b.json.ledger.result.thread_originator_guid).toBe("TARGET-0002");
    expect(sentRows(c)).toBe(2);
  });

  test("the same text again after a send that finished normally is a new message, and is sent", { timeout: 20_000 }, () => {
    const c = fresh();
    const a = run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "Done." });
    rmSync(c.called, { force: true });
    const b = run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "Done." });
    expect([a.json.outcome, b.json.outcome]).toEqual(["sent_confirmed", "sent_confirmed"]);
    expect(b.called).toBe(true);
    expect(b.json.ref).not.toBe(a.json.ref);
    expect(sentRows(c)).toBe(2);
  });

  test("--retry-ref names the attempt being retried: already_sent if it went out; a different message is refused", { timeout: 20_000 }, () => {
    const c = fresh();
    const a = run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "Done." });
    rmSync(c.called, { force: true });
    const again = run(c, ["send", "--to", ME, "--text-file", "@body", "--retry-ref", a.json.ref], { body: "Done." });
    expect(again.code).toBe(0);
    expect(again.json.outcome).toBe("already_sent");
    expect(again.called).toBe(false);
    const other = run(c, ["send", "--to", ME, "--text-file", "@body", "--retry-ref", a.json.ref], { body: "Something else." });
    expect(other.code).toBe(2);
    expect(other.json.reason).toContain("different message");
    expect(run(c, ["send", "--to", ME, "--text-file", "@body", "--retry-ref", "im:000000"], { body: "Done." }).code).toBe(2);
    expect(sentRows(c)).toBe(1);
  });

  test("a stopped reply is retried only by the same reply target", { timeout: 30_000 }, async () => {
    const c = fresh();
    const pidFile = join(c.dir, "fake.pid");
    writeFileSync(join(c.dir, "body.txt"), "Yes\n");
    const p = Bun.spawn(["bun", CLI, "reply", "--to-guid", "TARGET-0001", "--text-file", join(c.dir, "body.txt"), "--json", "--confirm-timeout-s", "1"], {
      env: envFor(c, { FAKE_MODE: "ok-then-sleep", FAKE_PID: pidFile }),
      stdout: "ignore",
      stderr: "ignore",
    });
    const until = Date.now() + 10_000;
    while (Date.now() < until && sentRows(c) < 1) await Bun.sleep(100);
    p.kill("SIGKILL");
    await p.exited;
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      // gone
    }
    rmSync(c.called, { force: true });
    const other = run(c, ["reply", "--to-guid", "TARGET-0002", "--text-file", "@body"], { body: "Yes" });
    expect(other.json.outcome).toBe("sent_confirmed");
    rmSync(c.called, { force: true });
    const same = run(c, ["reply", "--to-guid", "TARGET-0001", "--text-file", "@body"], { body: "Yes" });
    expect(same.json.outcome).toBe("already_sent");
    expect(same.called).toBe(false);
    expect(sentRows(c)).toBe(2);
    for (const l of readLedger(c.ledger).lines) expect(schemaErrors(l)).toEqual([]);
  });
});

describe("re-review 3: an unwritable ledger during reconcile is a clean error", () => {
  test("ledger reconcile exits 5 with JSON; a send refuses with exit 2 and JSON; no stack trace", { timeout: 30_000 }, async () => {
    const c = fresh();
    await killMidSend(c, "ok-then-sleep");
    chmodSync(c.ledger, 0o400);
    const rec = Bun.spawnSync(["bun", CLI, "ledger", "reconcile", "--json"], { env: envFor(c) });
    expect(rec.exitCode).toBe(5);
    const out = JSON.parse(rec.stdout.toString());
    expect(out).toMatchObject({ ok: false, exit: 5 });
    expect(out.error).toContain("cannot write");
    expect(rec.stderr.toString()).not.toMatch(/^\s+at /m);
    const r = run(c, ["send", "--to", ME, "--text-file", "@body"], { body: "A different message." });
    expect(r.code).toBe(2);
    expect(r.json.outcome).toBe("refused");
    expect(r.json.reason).toContain("could not be settled");
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(r.called).toBe(false);
    chmodSync(c.ledger, 0o600);
  });
});
