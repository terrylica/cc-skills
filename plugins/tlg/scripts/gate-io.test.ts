import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertComplete,
  assertExpected,
  attachmentOf,
  byteLimit,
  type Fixed,
  fixedSha256,
  GateIoError,
  hiddenCharacter,
  linksOf,
  MAX_STDIN_BYTES,
  readTextFrom,
} from "./gate-io.ts";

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
    await expect(readTextFrom(parts(new Uint8Array(MAX_STDIN_BYTES), "x"))).rejects.toThrow(GateIoError);
    await expect(readTextFrom(parts(new Uint8Array([0xff, 0xfe])))).rejects.toThrow("UTF-8");
  });
});

describe("a send bound to its preview", () => {
  const file = { name: "a.csv", sha256: "00", document: true, voice: false, videoNote: false };
  const base: Fixed = { chat: "1", replyTo: 5, bodies: ["hello\nfooter"], msgId: true, file };
  test("passes only when nothing that decides what arrives has changed", () => {
    const sha = fixedSha256(base);
    expect(() => assertExpected(sha, { ...base })).not.toThrow();
    expect(() => assertExpected(undefined, base)).not.toThrow();
    const { replyTo: _r, ...noReply } = base;
    const { file: _f, ...noFile } = base;
    for (const other of [
      { ...base, chat: "2" },
      { ...base, replyTo: 6 },
      noReply,
      { ...base, bodies: ["hello\nfooter "] },
      { ...base, bodies: ["hello", "footer"] },
      { ...base, msgId: false },
      noFile,
      { ...base, file: { ...file, sha256: "01" } },
      { ...base, file: { ...file, name: "b.csv" } },
      { ...base, file: { ...file, document: false } },
      { ...base, file: { ...file, voice: true } },
      { ...base, file: { ...file, videoNote: true } },
    ]) {
      expect(() => assertExpected(sha, other)).toThrow("not what --check showed");
    }
    for (const bad of ["abc", ""]) {
      expect(() => assertExpected(bad, base)).toThrow("--expect");
    }
  });
});

describe("links of a plain text", () => {
  const same = (...l: string[]) => l.map((x) => ({ label: x, url: x }));
  test.each<[string, { label: string; url: string }[]]>([
    ["no link: 1.5, v1.2.3, prices.csv, e.g. this... and 12:30", []],
    ["https://example.com/a", same("https://example.com/a")],
    ["打开https://example.com/a，然后", same("https://example.com/a")],
    ["(see https://example.com/a_(b)).", same("https://example.com/a_(b)")],
    ["http://127.0.0.1:8080/x and http://localhost:3000/", same("http://127.0.0.1:8080/x", "http://localhost:3000/")],
    ["at example.com, ok", [{ label: "example.com", url: "https://example.com" }]],
    ["mail a.b@example.com or @some_name", [
      { label: "a.b@example.com", url: "mailto:a.b@example.com" },
      { label: "@some_name", url: "https://t.me/some_name" },
    ]],
    ["https://a.example/@x?y=b@c.example", same("https://a.example/@x?y=b@c.example")],
  ])("%s", (text, want) => {
    expect(linksOf(text)).toEqual(want);
  });
  test.each([
    "<http://apple.com@evil.example/x>",
    "http://apple.com@evil.example/x",
    "https://user:pw@evil.example/x",
    "https://apple.com:80@evil.example/x",
    "https://\u0430pple.com/x",
    "\u0430pple.com",
    "https://apple.com\u0430.example",
    "https://example.com/путь",
    "https://example.com/a(中文)",
    "tg://resolve?domain=x",
    "ftp://example.com/a",
    "tonsite://x.ton",
    "пример.рф",
    "a.xn--p1ai",
    "README.md",
    "example.museum",
    "1.2.3.4",
    "done.Then",
    "是a@example.com",
    "a@example.comпривет",
  ])("refused: %s", (address) => {
    for (const text of [address, `see ${address} now`]) {
      expect(() => linksOf(text)).toThrow("cannot be shown completely");
    }
  });
});

test("characters nobody can see are named", () => {
  for (const ok of ["a\n\tb", "Grüße 中文，“x” —", "👨‍👩‍👧 ❤️ 👍🏽", "é e\u0301"]) {
    expect(hiddenCharacter(ok)).toBeUndefined();
  }
  for (const [text, name] of [["a\u200Bb", "U+200B"], ["a\u202Eb", "U+202E"], ["a\u200Db", "U+200D"], ["a\rb", "U+000D"], ["a\0", "U+0000"], ["\u3164", "U+3164"], ["a\uFE0Fb", "U+FE0F"], ["\uFE0F", "U+FE0F"], ["1\uFE0F", "U+FE0F"], ["\u2764\uFE0F\uFE0F", "U+FE0F"], ["a\u{E0061}", "U+E0061"], ["\uFEFFa", "U+FEFF"], ["a\u00ADb", "U+00AD"]] as const) {
    expect(hiddenCharacter(text)).toBe(name);
  }
});

test("the emoji selector stays allowed where an emoji uses it", () => {
  for (const ok of ["\u2764\uFE0F", "1\uFE0F\u20E3 #\uFE0F\u20E3", "\u{1F3F3}\uFE0F\u200D\u{1F308}", "\u00A9\uFE0F"]) {
    expect(hiddenCharacter(ok)).toBeUndefined();
  }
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
  test("a file must arrive with exactly the announced length", () => {
    const meta = attachmentOf(doc(), "42", 10);
    expect(() => assertComplete(meta, 10)).not.toThrow();
    for (const n of [0, 9, 11]) expect(() => assertComplete(meta, n)).toThrow("completely");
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
    [["send", "1", "a", "--check", "--html"], "", "--html does not go"],
    [["send", "1", "a", "--expect", "00", "--html"], "", "--html does not go"],
    [["send", "1", "a", "--check", "--attn", "@x"], "", "--attn does not go"],
    [["send-file", "1", file, "--check", "--html"], "", "--html does not go"],
    [["draft", "1", "a", "--check"], "", "--check goes with send"],
    [["edit", "1", "5", "a", "--expect", "00"], "", "--expect goes with send"],
    [["forward", "1", "5", "2", "--check"], "", "--check goes with send"],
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
