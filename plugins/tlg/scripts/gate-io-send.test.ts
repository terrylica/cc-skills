// The gate's commands as a whole, `run(argv)`, against a scripted Telegram: GramJS itself parses, uploads and builds the
// requests, and only its network is replaced. So these tests see what would leave the machine, and that nothing does.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GateIoError, NotSentError } from "./gate-io.ts";
import { run } from "./tg-cli.ts";
import { Api, bigInt, Logger, LogLevel, StringSession, TelegramClient } from "./vendor/telegram.js";

const folder = mkdtempSync(join(tmpdir(), "gate-send-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const FILE = join(folder, "prices.csv");

const session = process.env.CLAUDE_CODE_SESSION_ID;
const orca = { ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID, ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE };
beforeEach(() => {
  process.env.CLAUDE_CODE_SESSION_ID = "00000000-0000-4000-8000-000000000000";
  delete process.env.ORCA_BOT_NAME;
  delete process.env.ORCA_BOT_ID;
  // Outside Orca: these tests must not ask the Orca they may run under.
  delete process.env.ORCA_AGENT_SESSION_ID;
  delete process.env.ORCA_TERMINAL_HANDLE;
  writeFileSync(FILE, "a,b\n1,2\n");
});
afterAll(() => {
  if (session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = session;
  for (const [k, v] of Object.entries(orca)) if (v !== undefined) process.env[k] = v;
});

class Telegram {
  /** Every request that changes something, in order. */
  readonly sent: any[] = [];
  readonly uploaded: Buffer[] = [];
  /** Fails the upload, or the request that posts. */
  breaks: "upload" | "post" | undefined;
  /** Runs when Telegram has taken the message. */
  afterPost: () => void = () => {};
  readonly out: Uint8Array[] = [];
  readonly stored = new Map<number, any>([[5, { id: 5, className: "Message", out: false, message: "the question" }]]);
  /** Runs when the command asks who the chat is; a test can change the world there. */
  meanwhile: () => void = () => {};
  /** What a download gives, in these pieces. */
  pieces: Buffer[] = [];
  fetched = 0;

  client(): TelegramClient {
    const c: any = new TelegramClient(new StringSession(""), 1, "offline", { baseLogger: new Logger(LogLevel.NONE) });
    const peer = new Api.InputPeerUser({ userId: bigInt(77), accessHash: bigInt(1) });
    c.getInputEntity = async () => {
      this.meanwhile();
      return peer;
    };
    c.getEntity = async () => new Api.User({ id: bigInt(77), firstName: "Example", lastName: "Person" });
    c.disconnect = async () => {};
    c.getMessages = async (_: unknown, { ids }: { ids: number | number[] }) => [ids].flat().map((i) => this.stored.get(i));
    c.getSender = async () => ({
      isConnected: () => true,
      send: async (r: any) => {
        if (this.breaks === "upload") throw new Error("the line broke");
        if (!(r instanceof Api.upload.SaveFilePart || r instanceof Api.upload.SaveBigFilePart)) throw new Error(`unexpected ${r.className}`);
        this.uploaded.push(Buffer.from(r.bytes));
        return true;
      },
    });
    c.invoke = async (r: any) => {
      this.sent.push(r);
      if (this.breaks === "post") throw new Error("the line broke");
      this.stored.set(901, { id: 901, className: "Message", message: r.message, entities: r.entities, ...(r.media ? { media: r.media } : {}) });
      this.afterPost();
      return {};
    };
    c._getResponseMessage = () => ({ id: 901 });
    c.editMessage = async (_: unknown, p: any) => {
      this.stored.set(p.message, { ...this.stored.get(p.message), message: p.text, entities: p.formattingEntities });
    };
    c.downloadMedia = async (_: unknown, { progressCallback }: any) => {
      let n = 0;
      for (const p of this.pieces) {
        this.fetched += 1;
        n += p.length;
        await progressCallback(bigInt(n), bigInt(0));
      }
      return Buffer.concat(this.pieces);
    };
    return c;
  }
  run(argv: string[], stdin = "") {
    return run(argv, {
      connect: async () => this.client(),
      stdin: (async function* () {
        yield new TextEncoder().encode(stdin);
      })(),
      write: async (p) => this.out.push(typeof p === "string" ? new TextEncoder().encode(p) : p),
    });
  }
  async check(argv: string[], stdin = ""): Promise<any> {
    return JSON.parse((await this.run([...argv, "--check"], stdin)).text);
  }
  get nothingSent(): boolean {
    return this.sent.length === 0 && this.uploaded.length === 0;
  }
}

const FOOTER = "cc:00000000";
const SEND = ["send", "77", "--stdin", "--reply-to", "5"];
const SEND_FILE = ["send-file", "77", FILE, "--stdin", "--document"];

describe("send", () => {
  test("--check shows everything and sends nothing", async () => {
    const t = new Telegram();
    const r = await t.check(SEND, "hello https://example.com/a");
    expect(r).toEqual({
      chat: { id: "77", name: "Example Person" },
      reply: { id: 5, out: false, text: "the question" },
      parts: [{ text: `hello https://example.com/a\n${FOOTER}`, links: [{ label: "https://example.com/a", url: "https://example.com/a" }] }],
      file: null,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(t.nothingSent).toBe(true);
  });

  test.each([
    "Please do ~~not~~ pay today",
    "**bold** __italic__ `code` ```block``` ||spoiler|| > quote",
    "<b>b</b> <s>not</s> <tg-spoiler>x</tg-spoiler> &lt; <a href=\"https://evil.example/\">here</a>".replace("https://evil.example/", "#"),
    "[Name](x) and 😀 @some_name",
  ])("what is shown is what goes out, with every mark visible: %s", async (text) => {
    const t = new Telegram();
    const shown = await t.check(SEND, text);
    expect(shown.parts[0].text).toBe(`${text}\n${FOOTER}`);
    await t.run([...SEND, "--expect", shown.sha256], text);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].message).toBe(shown.parts[0].text);
    expect(t.sent[0].entities).toEqual([]);
    expect(t.sent[0].noWebpage).toBe(true);
    expect(t.stored.get(901).message).toBe(`${text}\n${FOOTER} · #901`);
  });

  test("the only style that goes out is a link over exactly its own address", async () => {
    const t = new Telegram();
    const text = "打开 example.com/a，用";
    const shown = await t.check(SEND, text);
    await t.run([...SEND, "--expect", shown.sha256], text);
    expect(t.sent[0].entities.map((e: any) => [e.className, text.slice(e.offset, e.offset + e.length), e.url])).toEqual([
      ["MessageEntityTextUrl", "example.com/a", "https://example.com/a"],
    ]);
    expect(shown.parts[0].links).toEqual([{ label: "example.com/a", url: "https://example.com/a" }]);
  });

  test("--expect sends nothing when anything differs", async () => {
    const t = new Telegram();
    const { sha256 } = await t.check(SEND, "hello");
    for (const [argv, text] of [
      [SEND, "hello!"],
      [["send", "78", "--stdin", "--reply-to", "5"], "hello"],
      [["send", "77", "--stdin"], "hello"],
      [["send", "77", "--stdin", "--reply-to", "6"], "hello"],
      [[...SEND, "--no-footer"], "hello"],
      [[...SEND, "--no-msg-id"], "hello"],
    ] as const) {
      await expect(t.run([...argv, "--expect", sha256], text)).rejects.toThrow("not what --check showed");
    }
    process.env.CLAUDE_CODE_SESSION_ID = "11111111-0000-4000-8000-000000000000";
    await expect(t.run([...SEND, "--expect", sha256], "hello")).rejects.toThrow("not what --check showed");
    await expect(t.run([...SEND, "--expect", ""], "hello")).rejects.toThrow("--expect");
    expect(t.nothingSent).toBe(true);
  });

  test("a hidden character or an unclear address is refused on --check and on --expect", async () => {
    const t = new Telegram();
    for (const [text, why] of [
      ["pay\u200B me", "nobody can see"],
      ["<http://apple.com@evil.example/x>", "cannot be shown completely"],
      ["https://\u0430pple.com", "cannot be shown completely"],
      ["README.md", "cannot be shown completely"],
    ] as const) {
      await expect(t.run([...SEND, "--check"], text)).rejects.toThrow(why);
      await expect(t.run([...SEND, "--expect", "0".repeat(64)], text)).rejects.toThrow(why);
    }
    await expect(t.run(["send", "77", "--stdin", "--reply-to", "6", "--check"], "a")).rejects.toThrow("not in this chat");
    expect(t.nothingSent).toBe(true);
  });

  test("without the new flags the text is parsed as before", async () => {
    const t = new Telegram();
    await t.run(["send", "77", "do ~~not~~ pay"]);
    expect(t.sent[0].message).toStartWith("do not pay");
    expect(t.sent[0].entities.map((e: any) => e.className)).toContain("MessageEntityStrike");
  });
});

describe("send-file", () => {
  test("--check sends and uploads nothing; --expect sends the bytes, the name and the caption that were shown", async () => {
    const t = new Telegram();
    const shown = await t.check(SEND_FILE, "~~see~~ this");
    expect(shown.file).toEqual({ name: "prices.csv", sha256: new Bun.CryptoHasher("sha256").update("a,b\n1,2\n").digest("hex"), document: true, voice: false, videoNote: false });
    expect(shown.parts[0].text).toBe(`~~see~~ this\n${FOOTER}`);
    expect(t.nothingSent).toBe(true);
    await t.run([...SEND_FILE, "--expect", shown.sha256], "~~see~~ this");
    expect(Buffer.concat(t.uploaded).toString()).toBe("a,b\n1,2\n");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].message).toBe(shown.parts[0].text);
    expect(t.sent[0].entities).toEqual([]);
    expect(t.sent[0].media.className).toBe("InputMediaUploadedDocument");
    expect(t.sent[0].media.attributes.find((a: any) => a.className === "DocumentAttributeFilename").fileName).toBe("prices.csv");
  });

  test("--expect sends nothing when the file, its name, its kind or the caption differs", async () => {
    const t = new Telegram();
    const { sha256 } = await t.check(SEND_FILE, "see");
    const other = join(folder, "other.csv");
    writeFileSync(other, "a,b\n1,2\n");
    for (const [argv, text] of [
      [SEND_FILE, "see!"],
      [["send-file", "77", other, "--stdin", "--document"], "see"],
      [["send-file", "77", FILE, "--stdin"], "see"],
      [[...SEND_FILE, "--voice"], "see"],
      [[...SEND_FILE, "--video-note"], "see"],
    ] as const) {
      await expect(t.run([...argv, "--expect", sha256], text)).rejects.toThrow("not what --check showed");
    }
    writeFileSync(FILE, "a,b\n1,3\n");
    await expect(t.run([...SEND_FILE, "--expect", sha256], "see")).rejects.toThrow("not what --check showed");
    expect(t.nothingSent).toBe(true);
  });

  test("a file changed after its check still goes out as it was checked", async () => {
    const t = new Telegram();
    const { sha256 } = await t.check(SEND_FILE, "see");
    t.meanwhile = () => writeFileSync(FILE, "changed\n");
    await t.run([...SEND_FILE, "--expect", sha256], "see");
    expect(Buffer.concat(t.uploaded).toString()).toBe("a,b\n1,2\n");
  });
});

describe("a large file", () => {
  // 20 MiB is where the client library stops reading a Buffer; 50 MB is the most a gate passes on
  test.each([20 * 1024 * 1024, 21_000_000, 50 * 1024 * 1024])("%d bytes arrive whole, under their name", async (size) => {
    const t = new Telegram();
    const large = join(folder, "large.bin");
    const bytes = Buffer.alloc(size, "0123456789abcdef-");
    writeFileSync(large, bytes);
    const argv = ["send-file", "77", large, "--stdin", "--document"];
    const shown = await t.check(argv, "see");
    expect(t.nothingSent).toBe(true);
    await t.run([...argv, "--expect", shown.sha256], "see");
    const { file } = t.sent[0].media;
    expect([file.className, file.name, file.parts]).toEqual(["InputFileBig", "large.bin", t.uploaded.length]);
    expect(Buffer.concat(t.uploaded).equals(bytes)).toBe(true);
    rmSync(large);
  });
});

describe("a send that fails", () => {
  test.each([[SEND], [SEND_FILE]])("before Telegram is asked to post it is certainly not sent, after that it is open: %s", async (...argv) => {
    const args = argv.flat();
    const t = new Telegram();
    const { sha256 } = await t.check(args, "see");
    const go = () => t.run([...args, "--expect", sha256], "see").then(() => undefined, (e: unknown) => e);

    t.breaks = "post";
    const open = await go();
    expect(open).toBeInstanceOf(Error);
    expect(open).not.toBeInstanceOf(NotSentError);
    expect(t.sent).toHaveLength(1);

    if (args[0] === "send-file") {
      t.breaks = "upload";
      expect(await go()).toBeInstanceOf(NotSentError);
    }
    const offline = run([...args, "--expect", sha256], {
      connect: () => Promise.reject(new Error("no network")),
      stdin: (async function* () {
        yield new TextEncoder().encode("see");
      })(),
      write: async () => {},
    });
    await expect(offline).rejects.toBeInstanceOf(NotSentError);
    expect(t.sent).toHaveLength(1);
  });

  test("a refusal that comes after the post is no refusal any more", async () => {
    const t = new Telegram();
    const { sha256 } = await t.check(SEND, "see");
    t.afterPost = () => {
      throw new GateIoError("late");
    };
    const e = await t.run([...SEND, "--expect", sha256], "see").then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(GateIoError);
    expect(e).not.toBeInstanceOf(NotSentError);
    expect(t.sent).toHaveLength(1);
  });
});

describe("download --stdout", () => {
  const GET = ["download", "77", "7", "--stdout", "--from-id", "77", "--max-bytes", "10"];
  const telegram = (over: object = {}, size = 6) => {
    const t = new Telegram();
    const document = { size: bigInt(size), mimeType: "text/csv", attributes: [{ className: "DocumentAttributeFilename", fileName: "a.csv" }] };
    t.stored.set(7, { id: 7, className: "Message", senderId: bigInt(77), out: false, media: { className: "MessageMediaDocument", document }, ...over });
    t.pieces = [Buffer.from("a,b\n"), Buffer.from("1\n")];
    return t;
  };
  test("one line of facts, then the bytes", async () => {
    const t = telegram();
    await t.run(GET);
    expect(Buffer.concat(t.out).toString()).toBe('{"size":6,"name":"a.csv","mime":"text/csv","photo":false}\na,b\n1\n');
  });
  test("another sender or a too large file is refused before a byte is fetched", async () => {
    for (const t of [telegram({ senderId: bigInt(78) }), telegram({ out: true }), telegram({}, 11)]) {
      await expect(t.run(GET)).rejects.toThrow(/expected person|over the limit/);
      expect([t.fetched, t.out.length]).toEqual([0, 0]);
    }
  });
  test("a file longer than the limit is stopped on the way, whatever was announced", async () => {
    const t = telegram();
    t.pieces = [Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6)];
    await expect(t.run(GET)).rejects.toThrow("over the limit");
    expect([t.fetched, t.out.length]).toEqual([2, 0]);
  });
  test("a file that is shorter or longer than announced is not passed on", async () => {
    for (const pieces of [[Buffer.from("a,b\n")], [], [Buffer.from("a,b\n1\n2")]]) {
      const t = telegram();
      t.pieces = pieces;
      await expect(t.run(GET)).rejects.toThrow("completely");
      expect(t.out).toHaveLength(0);
    }
  });
});
