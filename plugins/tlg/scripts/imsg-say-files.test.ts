// imsg-say 1.3.0 end to end (issue #64), with nothing sent: --file (one attachment, with or without text; its attachment
// row is confirmed in chat.db) and chat targets (--chat-guid | --chat-id | --chat-identifier, a group chat), their
// refusals, crash recovery of a file send, and the ledger lines against imsg-ledger.schema.json. Fixture: imsg-say.fixture.ts.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ATTACHMENT_WINDOW_S, argvForLedger, attachmentResult, checkFile, classifyFiles, pickAttachment } from "./imsg-attach.ts";
import type { AttachmentRow } from "./imsg-chatdb.ts";
import { filesKey, type LedgerLine, readLedger, sameMessage } from "./imsg-ledger.ts";
import { BOT_ENV, type Case, CLI, envFor, fresh, killMidSend, ME, run, schemaErrors } from "./imsg-say.fixture.ts";

const GROUP = "chat000000000000000001";
const GROUP_GUID = `any;+;${GROUP}`;

/** A file in the case's directory; its bytes are a marker the ledger must never contain. */
function fileIn(c: Case, name = "photo.png", content = "PNG-BYTES-MARKER-4e1d attachment content"): { path: string; sha: string; size: number } {
  const path = join(c.dir, name);
  writeFileSync(path, content);
  return { path, sha: createHash("sha256").update(content).digest("hex"), size: Buffer.byteLength(content) };
}

function calledArgs(c: Case): string[] {
  return readFileSync(c.called, "utf8").split("\n");
}

/** An outgoing attachment row as chat.db shows it, for the pure-part tests. */
function att(o: Partial<AttachmentRow>): AttachmentRow {
  return {
    messageRowid: 7,
    messageGuid: "M",
    isFromMe: true,
    isSent: true,
    error: 0,
    service: "iMessage",
    isDelivered: false,
    chatIdentifier: ME,
    chatRowid: 1,
    date: 100n,
    attachmentGuid: "A1",
    transferName: "a.png",
    filename: null,
    totalBytes: 10,
    transferState: 5,
    ...o,
  };
}

describe("send --file: the attachment row is confirmed too", () => {
  test("0: text and file; the ledger has the file's name, size and SHA-256 and its attachment row; imsg got --file=<absolute path>", () => {
    const c = fresh();
    const f = fileIn(c);
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", f.path]);
    expect(r.code).toBe(0);
    expect(r.json.outcome).toBe("sent_confirmed");
    const line: LedgerLine = r.json.ledger;
    expect(line.request.files).toEqual([{ name: "photo.png", size: f.size, sha256: f.sha }]);
    const sent = line.result.attachments?.[0];
    expect(sent?.name).toBe("photo.png");
    expect(sent?.rowid).toBeGreaterThan(line.result.rowid ?? 0);
    expect(sent).toMatchObject({ is_sent: true, error: 0, transfer_state: 5 });
    // imsg gets a private snapshot of the file (same name), never the caller's path; the snapshot is gone afterwards.
    const fileArg = calledArgs(c).find((a) => a.startsWith("--file="))!;
    const snapshot = fileArg.slice("--file=".length);
    expect(snapshot).not.toBe(f.path);
    expect(snapshot.endsWith("/photo.png")).toBe(true);
    expect(readFileSync(join(c.dir, "seen"), "utf8")).toBe(readFileSync(f.path, "utf8"));
    expect(existsSync(snapshot)).toBe(false);
    expect(calledArgs(c).some((a) => a.startsWith("--text=Hello from the imsg-say test."))).toBe(true);
    // The ledger's argv names the file, not its folder.
    expect(line.request.argv).toContain("photo.png");
    expect(line.request.argv.join(" ")).not.toContain(f.path);
    for (const l of readLedger(c.ledger).lines) expect(schemaErrors(l)).toEqual([]);
  });

  test("the file sent is the file the path names on disk: a symlinked folder with .. resolves as the filesystem does", () => {
    const c = fresh();
    mkdirSync(join(c.dir, "real", "sub"), { recursive: true });
    writeFileSync(join(c.dir, "real", "report.pdf"), "the real report");
    writeFileSync(join(c.dir, "report.pdf"), "a decoy beside the link");
    symlinkSync(join(c.dir, "real", "sub"), join(c.dir, "link"));
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", `${c.dir}/link/../report.pdf`]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(c.dir, "seen"), "utf8")).toBe("the real report");
    expect(r.json.ledger.request.files[0].sha256).toBe(createHash("sha256").update("the real report").digest("hex"));
  });

  test("3: two attachment rows of that name follow the text (another device sent it too): ambiguous, never guessed", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path], { mode: "file-dup" });
    expect(r.code).toBe(3);
    expect(r.json.reason).toContain("2 outgoing attachment rows named photo.png");
    expect(r.json.ledger.result.attachments[0]).toMatchObject({ rowid: null, candidates: 2 });
    expect(schemaErrors(r.json.ledger)).toEqual([]);
  });

  test("3: an attachment in the sibling chat with the same identifier (iMessage vs SMS) is not this send's", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", "+15555550103", "--text-file", "@body", "--file", fileIn(c).path], { mode: "file-otherchat" });
    expect(r.code).toBe(3);
    expect(r.json.reason).toContain("no outgoing attachment row");
  });

  test("0: a file alone: its text part is the footer line only, which carries the im: ref", () => {
    const c = fresh();
    const f = fileIn(c, "report.pdf");
    const r = run(c, ["send", "--to", ME, "--file", f.path], { env: BOT_ENV });
    expect(r.code).toBe(0);
    const line: LedgerLine = r.json.ledger;
    expect(calledArgs(c)).toContain(`--text=via Example Bot · bot:a1b2c3d4 · cc:00000000 · ${line.ref}`);
    expect(line.request.body_length).toBe(0);
    expect(line.result.attachments?.[0]?.name).toBe("report.pdf");
    expect(schemaErrors(line)).toEqual([]);
  });

  test("3: the text row is there but chat.db shows no attachment row for the file", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path], { mode: "file-norow" });
    expect(r.code).toBe(3);
    expect(r.json.outcome).toBe("sent_unconfirmed");
    expect(r.json.reason).toContain("no outgoing attachment row for photo.png");
    expect(r.json.ledger.result.attachments).toEqual([attachmentResult("photo.png", null)]);
    expect(schemaErrors(r.json.ledger)).toEqual([]);
  });

  test("3: the attachment row is not marked sent, or carries an error (a partial send: the text went out); a retry is refused", () => {
    const c = fresh();
    const unsent = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path], { mode: "file-unsent" });
    expect(unsent.code).toBe(3);
    expect(unsent.json.reason).toContain("is not marked sent");
    const c2 = fresh();
    const f2 = fileIn(c2);
    const failed = run(c2, ["send", "--to", ME, "--text-file", "@body", "--file", f2.path], { mode: "file-error" });
    expect(failed.code).toBe(3);
    expect(failed.json.outcome).toBe("sent_unconfirmed");
    expect(failed.json.reason).toContain("the text part went out");
    expect(failed.json.reason).toContain("error 25");
    // The same request again would resend the text: it is refused until --resend-after-check.
    rmSync(c2.called, { force: true });
    const again = run(c2, ["send", "--to", ME, "--text-file", "@body", "--file", f2.path]);
    expect(again.code).toBe(2);
    expect(again.called).toBe(false);
    expect(again.json.reason).toContain("--resend-after-check");
  });

  test("the ledger never holds the file's content", () => {
    const c = fresh();
    run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path]);
    run(c, ["send", "--to", ME, "--file", fileIn(c, "b.png").path], { mode: "file-norow" });
    const raw = readFileSync(c.ledger, "utf8");
    expect(raw).not.toContain("PNG-BYTES-MARKER");
    expect(raw).not.toContain("4e1d attachment");
  });

  test("a stopped file send is settled from chat.db: confirmed only when the attachment row is there too", { timeout: 30_000 }, async () => {
    const c = fresh();
    const f = fileIn(c);
    await killMidSend(c, "ok-then-sleep", ["--file", f.path]);
    const rec = Bun.spawnSync(["bun", CLI, "ledger", "reconcile", "--json"], { env: envFor(c) });
    const out = JSON.parse(rec.stdout.toString());
    expect(out.settled[0].result.outcome).toBe("sent_confirmed");
    expect(out.settled[0].result.attachments[0].name).toBe("photo.png");
    const c2 = fresh();
    await killMidSend(c2, "file-norow-then-sleep", ["--file", fileIn(c2).path]);
    const rec2 = JSON.parse(Bun.spawnSync(["bun", CLI, "ledger", "reconcile", "--json"], { env: envFor(c2) }).stdout.toString());
    expect(rec2.settled[0].result.outcome).toBe("sent_unconfirmed");
    expect(rec2.settled[0].result.reason).toContain("no outgoing attachment row");
    for (const l of [...readLedger(c.ledger).lines, ...readLedger(c2.ledger).lines]) expect(schemaErrors(l)).toEqual([]);
  });
});

describe("send to a chat (a group): --chat-guid | --chat-id | --chat-identifier", () => {
  for (const [flag, value] of [
    ["--chat-guid", GROUP_GUID],
    ["--chat-id", "2"],
    ["--chat-identifier", GROUP],
  ] as const) {
    test(`0: ${flag} resolves the chat, sends to its GUID, confirms in that chat, records it`, () => {
      const c = fresh();
      const r = run(c, ["send", flag, value, "--text-file", "@body"]);
      expect(r.code).toBe(0);
      const line: LedgerLine = r.json.ledger;
      expect(line.handle).toBe(GROUP);
      expect(line.chat).toEqual({ rowid: 2, guid: GROUP_GUID, identifier: GROUP, style: 43, display_name: "Example Group" });
      expect(line.request.service).toBeNull();
      const args = calledArgs(c);
      expect(args).toContain(`--chat-guid=${GROUP_GUID}`);
      expect(args.some((a) => a.startsWith("--to") || a.startsWith("--service"))).toBe(false);
      expect(schemaErrors(line)).toEqual([]);
    });
  }

  test("0: a file to a group", () => {
    const c = fresh();
    const r = run(c, ["send", "--chat-id", "2", "--text-file", "@body", "--file", fileIn(c).path]);
    expect(r.code).toBe(0);
    expect(r.json.ledger.result.attachments[0].rowid).toBeGreaterThan(r.json.ledger.result.rowid);
    expect(schemaErrors(r.json.ledger)).toEqual([]);
  });

  test("dry run with a group and a file: the final text and the ledger line, nothing sent or written", () => {
    const c = fresh();
    const f = fileIn(c);
    const r = run(c, ["send", "--chat-guid", GROUP_GUID, "--file", f.path, "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.called).toBe(false);
    expect(existsSync(c.ledger)).toBe(false);
    expect(r.json.text).toBe(`via Claude Code · cc:00000000 · ${r.json.ref}`);
    expect(r.json.ledger.chat.guid).toBe(GROUP_GUID);
    expect(r.json.ledger.request.files).toEqual([{ name: "photo.png", size: f.size, sha256: f.sha }]);
    expect(schemaErrors(r.json.ledger)).toEqual([]);
  });
});

describe("1.3.0 refusals: exit 2, nothing sent", () => {
  test("a missing, directory, empty or unreadable --file is refused before sending, with a ledger line", () => {
    const c0 = fresh();
    const empty = join(c0.dir, "empty.png");
    writeFileSync(empty, "");
    const unreadable = join(c0.dir, "secret.png");
    writeFileSync(unreadable, "x");
    chmodSync(unreadable, 0o000);
    const cases: Array<[string, string]> = [
      [join(c0.dir, "nope.png"), "no such file"],
      [c0.dir, "is a directory"],
      [empty, "is empty"],
      [unreadable, "cannot be read"],
    ];
    for (const [path, why] of cases) {
      const c = fresh();
      const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", path]);
      expect(r.code).toBe(2);
      expect(r.called).toBe(false);
      expect(r.json.outcome).toBe("refused");
      expect(r.json.reason).toContain(why);
      const { lines } = readLedger(c.ledger);
      expect(lines).toHaveLength(1);
      expect(schemaErrors(lines[0])).toEqual([]);
    }
    chmodSync(unreadable, 0o600);
  });

  test("an unknown chat, an ambiguous --chat-identifier: refused with a ledger line", () => {
    for (const [args, why] of [
      [["--chat-id", "999"], "names no chat"],
      [["--chat-guid", "any;+;chat999"], "names no chat"],
      [["--chat-identifier", "+15555550103"], "names 2 chats"],
    ] as const) {
      const c = fresh();
      const r = run(c, ["send", ...args, "--text-file", "@body"]);
      expect(r.code).toBe(2);
      expect(r.called).toBe(false);
      expect(r.json.reason).toContain(why);
      expect(readLedger(c.ledger).lines).toHaveLength(1);
    }
  });

  test("usage errors (no ledger line): two targets, no target, two files, --service with a chat, reply with --file or a chat, bad --chat-id", () => {
    const c0 = fresh();
    const f = fileIn(c0);
    for (const args of [
      ["send", "--to", ME, "--chat-id", "2", "--text-file", "@body"],
      ["send", "--chat-id", "2", "--chat-guid", GROUP_GUID, "--text-file", "@body"],
      ["send", "--to", ME],
      ["send", "--to", ME, "--file", f.path, "--file", f.path],
      ["send", "--chat-id", "2", "--service", "sms", "--text-file", "@body"],
      ["reply", "--to-rowid", "10", "--text-file", "@body", "--file", f.path],
      ["reply", "--to-rowid", "10", "--text-file", "@body", "--chat-id", "2"],
      ["send", "--chat-id", "two", "--text-file", "@body"],
    ]) {
      const c = fresh();
      const r = run(c, args);
      expect(r.code).toBe(2);
      expect(r.called).toBe(false);
      expect(existsSync(c.ledger)).toBe(false);
    }
  });

  test("the body rules still apply next to a file (a footer in the body is refused)", () => {
    const c = fresh();
    const r = run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path], { body: "Hi\nvia Claude Code · cc:00000000" });
    expect(r.code).toBe(2);
    expect(r.called).toBe(false);
  });
});

describe("1.3.0 pure parts", () => {
  test("pickAttachment: exact name, outgoing, after the text row (ROWID and time, within the window), not claimed; one match only", () => {
    const after = { rowid: 6, ns: 100n };
    const one = (rows: AttachmentRow[], claimed?: Set<string>) => pickAttachment(rows, "a.png", after, claimed);
    expect(one([att({})]).row?.attachmentGuid).toBe("A1");
    expect(one([att({ date: 99n })]).row).toBeNull();
    expect(one([att({ messageRowid: 5 })]).row).toBeNull(); // inserted before the text row, even at the same time
    expect(one([att({ date: 100n + BigInt(ATTACHMENT_WINDOW_S + 1) * 1_000_000_000n })]).row).toBeNull();
    expect(one([att({ isFromMe: false })]).row).toBeNull();
    expect(one([att({ transferName: "b.png" })]).row).toBeNull();
    expect(one([att({ transferName: null, filename: "~/x/y/a.png" })]).row).toBeNull(); // transfer_name must match exactly
    expect(one([att({})], new Set(["A1"])).row).toBeNull();
    expect(one([att({}), att({ attachmentGuid: "A2", messageRowid: 8 })])).toMatchObject({ row: null, candidates: 2 });
  });

  test("classifyFiles: a confirmed text needs exactly one attachment row per file, sent and error-free; anything less is exit 3", () => {
    const ok = { exit: 0 as const, outcome: "sent_confirmed" as const, reason: null };
    expect(classifyFiles(ok, null, [attachmentResult("a.png", att({}))], 1).exit).toBe(0);
    expect(classifyFiles(ok, null, [attachmentResult("a.png", null)], 1).exit).toBe(3);
    expect(classifyFiles(ok, null, [attachmentResult("a.png", null, 2)], 1).reason).toContain("2 outgoing attachment rows");
    expect(classifyFiles(ok, null, [attachmentResult("a.png", att({ isSent: false }))], 1).exit).toBe(3);
    expect(classifyFiles(ok, null, [attachmentResult("a.png", att({ error: 9 }))], 1)).toMatchObject({ exit: 3, outcome: "sent_unconfirmed" });
    expect(classifyFiles(ok, null, [], 1, 1).exit).toBe(3); // chat.db gave no result for a requested file
    const unconfirmed = { exit: 3 as const, outcome: "sent_unconfirmed" as const, reason: "x" };
    expect(classifyFiles(unconfirmed, null, [attachmentResult("a.png", att({}))], 1)).toEqual(unconfirmed);
    expect(classifyFiles(ok, null, [], 1)).toEqual(ok);
  });

  test("checkFile: real path, name, size and SHA-256; a snapshot copy when asked; reasons name the file only", () => {
    const c = fresh();
    const f = fileIn(c);
    expect(checkFile(f.path)).toEqual({ ok: { path: realpathSync.native(f.path), name: "photo.png", size: f.size, sha256: f.sha } });
    const snap = join(c.dir, "snap");
    mkdirSync(snap);
    expect(checkFile(f.path, snap)).toEqual({ ok: { path: join(snap, "photo.png"), name: "photo.png", size: f.size, sha256: f.sha } });
    expect("problem" in checkFile(c.dir)).toBe(true);
    const missing = checkFile(join(c.dir, "missing.png"));
    expect("problem" in missing && missing.problem).toBe("--file missing.png: no such file");
  });

  test("argvForLedger keeps flags and cuts each --file value to its name", () => {
    expect(argvForLedger(["send", "--file", "/Users/x/Private/a.pdf", "--to", ME, "--file=/tmp/q/b.png"])).toEqual(["send", "--file", "a.pdf", "--to", ME, "--file=b.png"]);
  });

  test("a request with different files, or to a different chat, is a different message (retry matching)", () => {
    const c = fresh();
    run(c, ["send", "--to", ME, "--text-file", "@body", "--file", fileIn(c).path]);
    const line = readLedger(c.ledger).lines.at(-1)!;
    const key = { handle: ME, bodySha: line.request.body_sha256 ?? "", replyTo: null };
    expect(sameMessage(line, { ...key, files: filesKey(line.request.files) })).toBe(true);
    expect(sameMessage(line, { ...key, files: null })).toBe(false);
    expect(sameMessage(line, { ...key, files: "0".repeat(64) })).toBe(false);
    expect(sameMessage(line, { ...key, files: filesKey(line.request.files), chatGuid: GROUP_GUID })).toBe(false);
  });

  test("spec lists the new flags", () => {
    const spec = JSON.parse(Bun.spawnSync(["bun", CLI, "spec"]).stdout.toString());
    for (const f of ["file", "chat-guid", "chat-id", "chat-identifier", "to"]) expect(spec.commands.send.flags[f]).toBeDefined();
    expect(spec.commands.send.flags.to.required).toBeUndefined();
    expect(spec.version).toBe("1.3.0");
  });
});
