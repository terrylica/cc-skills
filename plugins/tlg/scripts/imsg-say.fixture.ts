// imsg-say test fixture, shared by imsg-say.test.ts and imsg-say-files.test.ts: a fixture chat.db, and fake `imsg` /
// `imessage-reply` tools that write the "sent" rows into that fixture the way Messages would (a text row, and for
// --file an attachment row after it). Nothing is ever sent. Test numbers are 555-01xx and addresses example.com.

import { Database } from "bun:sqlite";
import { afterAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../sevs/lib/jsonschema.ts";
import { appleNs } from "./imsg-chatdb.ts";

export const HERE = import.meta.dir;
export const CLI = join(HERE, "imsg-say.ts");
export const SCHEMA = JSON.parse(readFileSync(join(HERE, "imsg-ledger.schema.json"), "utf8"));
export const SID = "00000000-0000-4000-8000-000000000000";
export const ME = "+15555550101";
export const ROOT = mkdtempSync(join(tmpdir(), "imsg-say-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A typedstream-like attributedBody holding `text` (the layout decodeAttributedBody reads). */
export function blobOf(text: string): Buffer {
  const t = Buffer.from(text, "utf8");
  const len = t.length < 0x80 ? Buffer.from([t.length]) : Buffer.concat([Buffer.from([0x81]), Buffer.from([t.length & 0xff, t.length >> 8])]);
  return Buffer.concat([Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+", "latin1"), len, t, Buffer.from([0x86, 0x84])]);
}

// The fake tools: read their flags, write a row into the fixture chat.db as Messages would, print what the real tool prints.
export const FAKE = `#!/usr/bin/env bun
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
const chatGuid = get("--chat-guid");
const chat = chatGuid ? db.query("SELECT ROWID AS id FROM chat WHERE guid = ?").get(chatGuid) : db.query("SELECT ROWID AS id FROM chat WHERE chat_identifier = ?").get(handle);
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
  // imsg 0.22.0 sends the file after the text, as its own row: text NULL, joined to an attachment named after the file.
  const file = get("--file");
  // file-dup: a second row of the same name follows (another device sending it too); file-otherchat: the attachment lands
  // in the sibling chat with the same identifier (SMS vs iMessage), never in the text row's chat.
  if (file && !mode.startsWith("file-norow")) {
    const name = file.split("/").pop();
    const ok = mode === "file-unsent" ? 0 : 1;
    const target = mode === "file-otherchat" ? db.query("SELECT ROWID AS id FROM chat WHERE chat_identifier = ? AND ROWID != ?").get(handle, chat?.id ?? 0) : chat;
    for (let k = 0; k < (mode === "file-dup" ? 2 : 1); k++) {
      const ans = (BigInt(Date.now() + 1 + k - 978307200000) * 1000000n).toString();
      const ar = db.query("INSERT INTO message (guid, is_from_me, text, service, is_sent, is_delivered, error, date) VALUES (?, 1, NULL, 'iMessage', ?, ?, ?, " + ans + ") RETURNING ROWID AS id")
        .get("ATT" + k + "-" + guid.slice(5), ok, ok, mode === "file-error" ? 25 : 0);
      const at = db.query("INSERT INTO attachment (guid, transfer_name, filename, total_bytes, transfer_state) VALUES (?, ?, ?, ?, 5) RETURNING ROWID AS id")
        .get("AG" + k + "-" + guid.slice(5), name, "~/Library/Messages/Attachments/imsg/x/" + name, 1234);
      db.query("INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)").run(ar.id, at.id);
      if (target) db.query("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(target.id, ar.id);
    }
    // The fake records whether the file it was handed still exists when it runs (imsg copies it before sending).
    if (process.env.FAKE_FILE_SEEN) writeFileSync(process.env.FAKE_FILE_SEEN, readFileSync(file));
  }
  if (process.env.FAKE_BREAK_LEDGER) chmodSync(process.env.FAKE_BREAK_LEDGER, 0o400);
  if (mode.endsWith("then-sleep")) {
    if (process.env.FAKE_ROWS_WRITTEN) writeFileSync(process.env.FAKE_ROWS_WRITTEN, "");
    await Bun.sleep(60000);
  }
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
export interface Case {
  dir: string;
  db: string;
  ledger: string;
  called: string;
  bin: string;
}
export function fresh(): Case {
  const dir = join(ROOT, `c${n++}`);
  mkdirSync(dir, { recursive: true });
  const db = join(dir, "chat.db");
  const d = new Database(db);
  d.run(`CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE, is_from_me INTEGER, text TEXT, attributedBody BLOB,
         service TEXT, is_sent INTEGER, is_delivered INTEGER, error INTEGER, thread_originator_guid TEXT, date INTEGER)`);
  d.run("CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, style INTEGER, guid TEXT, display_name TEXT)");
  d.run("CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER)");
  d.run(`CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE, filename TEXT, transfer_state INTEGER,
         transfer_name TEXT, total_bytes INTEGER)`);
  d.run("CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER)");
  // Chats 4 and 5 share an identifier (one handle on iMessage and on SMS): --chat-identifier must refuse it as ambiguous.
  d.run(`INSERT INTO chat VALUES (1, '${ME}', 45, 'any;-;${ME}', NULL), (2, 'chat000000000000000001', 43, 'any;+;chat000000000000000001', 'Example Group'),
         (3, 'someone@example.com', 45, 'any;-;someone@example.com', NULL), (4, '+15555550103', 45, 'iMessage;-;+15555550103', NULL),
         (5, '+15555550103', 45, 'SMS;-;+15555550103', NULL)`);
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

export const BOT_ENV = { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4-0000-4000-8000-000000000000", CLAUDE_CODE_SESSION_ID: SID };

export function run(c: Case, args: string[], opts: { mode?: string; env?: Record<string, string | undefined>; body?: string } = {}) {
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
    FAKE_FILE_SEEN: join(c.dir, "seen"),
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

export function schemaErrors(line: unknown) {
  return validate(SCHEMA, line);
}

/** Outgoing rows in the fixture chat whose text carries an im: footer. */
export function sentRows(c: Case): number {
  const d = new Database(c.db, { readonly: true });
  const count = (d.query("SELECT count(*) AS n FROM message WHERE is_from_me = 1 AND text LIKE '%· im:%'").get() as { n: number }).n;
  d.close();
  return Number(count);
}

export function envFor(c: Case, extra: Record<string, string> = {}): Record<string, string> {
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

/** Start a send, wait until the fake has started (and, for a then-sleep mode, written every row), then SIGKILL both.
 *  A marker file says the rows are there: polling the database met the fake's write lock on a busy machine, and could
 *  see the text row before the attachment row. */
export async function killMidSend(c: Case, mode: string, extra: string[] = []): Promise<void> {
  const pidFile = join(c.dir, "fake.pid");
  const rowsWritten = join(c.dir, "fake.rows-written");
  const bodyFile = join(c.dir, "body.txt");
  writeFileSync(bodyFile, "Hello from the imsg-say test.\nSecond line of the message.\n");
  const p = Bun.spawn(["bun", CLI, "send", "--to", ME, "--text-file", bodyFile, ...extra, "--json", "--confirm-timeout-s", "1"], {
    env: envFor(c, { FAKE_MODE: mode, FAKE_PID: pidFile, FAKE_ROWS_WRITTEN: rowsWritten }),
    stdout: "ignore",
    stderr: "ignore",
  });
  const until = Date.now() + 10_000;
  while (Date.now() < until && !(existsSync(pidFile) && (!mode.endsWith("then-sleep") || existsSync(rowsWritten)))) await Bun.sleep(100);
  p.kill("SIGKILL");
  await p.exited;
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  } catch {
    // already gone
  }
  rmSync(c.called, { force: true });
}
