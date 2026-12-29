import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger, LogLevel, StringSession, TelegramClient } from "./vendor/telegram.js";
import { checkReport } from "./tg-cli.ts";
import { assertExpected, attachmentOf, byteLimit, fixedSha256, GateIoError, MAX_STDIN_BYTES, previewLinks, readTextFrom } from "./gate-io.ts";

const enc = new TextEncoder();
async function* parts(...p: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const x of p) yield typeof x === "string" ? enc.encode(x) : x;
}

describe("text from standard input", () => {
  test("comes back unchanged, also when a character is split between two reads", async () => {
    const b = enc.encode("  a\n中文\n");
    expect(await readTextFrom(parts(b.slice(0, 5), b.slice(5)))).toBe("  a\n中文\n");
  });
  test("is refused over the limit and when it is not UTF-8", async () => {
    expect(await readTextFrom(parts(new Uint8Array(MAX_STDIN_BYTES).fill(97)))).toHaveLength(MAX_STDIN_BYTES);
    expect(readTextFrom(parts(new Uint8Array(MAX_STDIN_BYTES), "x"))).rejects.toThrow(GateIoError);
    expect(readTextFrom(parts(new Uint8Array([0xff, 0xfe])))).rejects.toThrow("UTF-8");
  });
});

describe("a send bound to its preview", () => {
  const base = { chat: "1", replyTo: 5, bodies: ["hello\nfooter"] };
  test("passes only for the same chat, reply, text and file", () => {
    const sha = fixedSha256(base);
    expect(() => assertExpected(sha, { ...base })).not.toThrow();
    expect(() => assertExpected(undefined, base)).not.toThrow();
    for (const other of [
      { ...base, chat: "2" },
      { ...base, replyTo: 6 },
      { chat: "1", bodies: base.bodies },
      { ...base, bodies: ["hello\nfooter "] },
      { ...base, bodies: ["hello", "footer"] },
      { ...base, fileSha256: "00" },
    ]) {
      expect(() => assertExpected(sha, other)).toThrow("not what --check showed");
    }
    expect(() => assertExpected("abc", base)).toThrow("--expect");
  });
});

test("a preview shows the address behind each label", () => {
  const raw = "see here and https://example.com/a";
  expect(
    previewLinks(raw, [
      { className: "MessageEntityTextUrl", offset: 4, length: 4, url: "https://example.org/x" },
      { className: "MessageEntityUrl", offset: 13, length: 21 },
      { className: "MessageEntityBold", offset: 0, length: 3 },
    ]),
  ).toEqual([
    { label: "here", url: "https://example.org/x" },
    { label: "https://example.com/a", url: "https://example.com/a" },
  ]);
  expect(previewLinks(raw, undefined)).toEqual([]);
});

describe("one attachment", () => {
  const doc = (over: object = {}, size: unknown = 10n) => ({
    className: "Message",
    senderId: 42n,
    out: false,
    media: {
      className: "MessageMediaDocument",
      document: { size, mimeType: "text/csv", attributes: [{ className: "DocumentAttributeFilename", fileName: "../a.csv" }] },
    },
    ...over,
  });
  test("is described from Telegram's record, the sender's name untouched and never used", () => {
    expect(attachmentOf(doc(), "42", 10)).toEqual({ size: 10, name: "../a.csv", mime: "text/csv", photo: false });
  });
  test("a photo counts its largest size", () => {
    const photo = { className: "MessageMediaPhoto", photo: { sizes: [{ size: 3 }, { sizes: [4, 9] }, {}] } };
    expect(attachmentOf(doc({ media: photo }), "42", 9)).toEqual({ size: 9, name: null, mime: "image/jpeg", photo: true });
  });
  test("is refused from anyone else, from ourselves, without a file, too large, or missing", () => {
    expect(() => attachmentOf(doc(), "43", 10)).toThrow("expected person");
    expect(() => attachmentOf(doc({ out: true }), "42", 10)).toThrow("expected person");
    expect(() => attachmentOf(doc({ senderId: undefined }), "undefined", 10)).toThrow("expected person");
    expect(() => attachmentOf(doc({ media: undefined }), "42", 10)).toThrow("no file");
    expect(() => attachmentOf(doc({ media: { className: "MessageMediaWebPage" } }), "42", 10)).toThrow("no file");
    expect(() => attachmentOf(doc(), "42", 9)).toThrow("over the limit");
    expect(() => attachmentOf(doc({}, "x"), "42", 9)).toThrow("size");
    expect(() => attachmentOf(undefined, "42", 9)).toThrow("no such message");
    expect(() => attachmentOf({ className: "MessageEmpty" }, "42", 9)).toThrow("no such message");
  });
  test("a download longer than announced stops", () => {
    expect(() => byteLimit(10)(10n)).not.toThrow();
    expect(() => byteLimit(10)(11n)).toThrow("over the limit");
  });
});

describe("the command line refuses before it connects", () => {
  // No session and no credentials: a run that got as far as Telegram would fail differently (exit 1, or a lookup error).
  const home = mkdtempSync(join(tmpdir(), "gate-io-"));
  const file = join(home, "a.csv");
  writeFileSync(file, "a,b\n");
  const run = (args: string[], stdin = "") => {
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "tg-cli.ts"), ...args], {
      stdin: enc.encode(stdin),
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    return { code: p.exitCode, err: p.stderr.toString(), out: p.stdout.toString() };
  };
  test.each([
    [["send", "1", "text", "--stdin"], "x", "leave out the text argument"],
    [["send", "1", "--stdin"], "", "missing required argument"],
    [["send", "1", "--stdin"], "a".repeat(MAX_STDIN_BYTES + 1), "over 65536 bytes"],
    [["send-file", "1", file, "--stdin", "-c", "x"], "y", "leave out the text argument"],
    [["download", "1", "5", "--stdout"], "", "needs a message id"],
    [["download", "1", "5", "--stdout", "--from-id", "name", "--max-bytes", "5"], "", "needs a message id"],
    [["download", "1", "x", "--stdout", "--from-id", "4", "--max-bytes", "5"], "", "needs a message id"],
    [["download", "1", "5", "--stdout", "--from-id", "4", "--max-bytes", "0"], "", "needs a message id"],
  ])("%j", (args, stdin, why) => {
    const r = run(args, stdin);
    expect(r.err).toContain(why);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
  });
});

describe("the preview", () => {
  // Never connected: only its parse mode is used; the chat and the answered message are scripted.
  const client: any = new TelegramClient(new StringSession(""), 1, "offline", { baseLogger: new Logger(LogLevel.NONE) });
  client.getEntity = async () => ({ id: 77n, firstName: "Example", lastName: "Person" });
  client.getMessages = async (_: unknown, { ids }: { ids: number }) =>
    ids === 5 ? [{ id: 5, className: "Message", out: false, message: "the question" }] : [undefined];

  test("names the chat and the answered message, and shows the text as a reader sees it", async () => {
    const fixed = { chat: "77", replyTo: 5, bodies: ["**bold** https://example.com/a，then"] };
    const r = JSON.parse((await checkReport(client, "77", fixed, undefined)).text);
    expect(r).toEqual({
      chat: { id: "77", name: "Example Person" },
      reply: { id: 5, out: false, text: "the question" },
      parts: [{ text: "bold https://example.com/a，then", links: [{ label: "https://example.com/a", url: "https://example.com/a" }] }],
      sha256: fixedSha256(fixed),
    });
  });
  test("refuses an answer to a message that is not in the chat", async () => {
    expect(checkReport(client, "77", { chat: "77", replyTo: 6, bodies: ["x"] }, undefined)).rejects.toThrow("not in this chat");
  });
});
