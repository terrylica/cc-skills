import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Api, bigInt, Logger, LogLevel, StringSession, TelegramClient } from "./vendor/telegram.js";
import { describeStampFailures, entityKey, stampedContent, stampMessageIds, type StampClient } from "./msg-id.ts";
import { applyFooter, footerMsgId, FooterError, ownTextProblem } from "./session-footer.ts";
import { footeredChunks, TELEGRAM_MAX_PLAIN_CHARS } from "./split-message.ts";
import { exactOutgoing } from "./tg-cli.ts";

// Never connected: only their parse modes (GramJS markdown, and HTML) are used, as a server would store the text.
const markdownClient = new TelegramClient(new StringSession(""), 1, "offline", { baseLogger: new Logger(LogLevel.NONE) });
const htmlClient = new TelegramClient(new StringSession(""), 1, "offline", { baseLogger: new Logger(LogLevel.NONE) });
htmlClient.setParseMode("html");

const SID = "00000000-0000-4000-8000-000000000000";
const BOT = { name: "Example Bot", id: "a1b2c3d4-1111-2222-3333-444455556666", session: SID };
const PEER = "example-chat";

type Stored = { id: number; className: string; message: string; entities: Api.TypeMessageEntity[]; media?: unknown };

/** A chat as the server keeps it: sends parse and store, edits replace text and entities, reads return copies. */
class ScriptedChat implements StampClient {
  readonly store = new Map<number, Stored>();
  readonly edits: { id: number; text: string; entities: Api.TypeMessageEntity[]; params: any }[] = [];
  nextId = 41;
  failEdit: ((id: number) => Error | undefined) | undefined;
  tamper: ((m: Stored) => void) | undefined;

  async sendMessage(_peer: unknown, p: { message: string; parseMode?: string; formattingEntities?: Api.TypeMessageEntity[] }): Promise<{ id: number }> {
    let raw = p.message;
    let entities = p.formattingEntities ?? [];
    if (p.formattingEntities === undefined) {
      const parser: any = p.parseMode === "html" ? (htmlClient as any).parseMode : (markdownClient as any).parseMode;
      [raw, entities] = parser.parse(p.message);
    }
    const id = this.nextId++;
    this.store.set(id, { id, className: "Message", message: raw, entities });
    return { id };
  }
  async getMessages(_peer: unknown, { ids }: { ids: number[] }): Promise<any[]> {
    return ids.map((id) => {
      const m = this.store.get(id);
      return m ? { ...m, entities: [...m.entities] } : undefined;
    });
  }
  async editMessage(_peer: unknown, params: any): Promise<unknown> {
    const id = params.message as number;
    const err = this.failEdit?.(id);
    if (err) throw err;
    const m = this.store.get(id) as Stored;
    const next = { ...m, message: params.text, entities: params.formattingEntities };
    this.tamper?.(next);
    this.store.set(id, next);
    this.edits.push({ id, text: params.text, entities: params.formattingEntities, params });
    return next;
  }
  async getInputEntity(peer: any): Promise<unknown> {
    return new Api.InputPeerUser({ userId: bigInt(Number(peer)), accessHash: bigInt(7) });
  }
}

/** What tg-cli's send does: footered chunks, exact links, send each, then stamp every message's own ID. */
async function send(chat: ScriptedChat, text: string, opts: { mode?: "html"; bot?: typeof BOT; noFooter?: boolean; noMsgId?: boolean; max?: number } = {}) {
  const fmode = opts.mode === "html" ? "html" : "markdown";
  const chunks = footeredChunks(text, opts.mode, (c) => applyFooter(c, { mode: fmode, bot: opts.bot, noFooter: opts.noFooter }), opts.max);
  const ids: number[] = [];
  for (const body of chunks) {
    const out = exactOutgoing(markdownClient, body, opts.mode);
    ids.push((await chat.sendMessage(PEER, out as any)).id);
  }
  const outcomes = opts.noFooter || opts.noMsgId ? [] : await stampMessageIds(chat, PEER, ids);
  return { ids, outcomes };
}

const prevSid = process.env.CLAUDE_CODE_SESSION_ID;
beforeEach(() => {
  process.env.CLAUDE_CODE_SESSION_ID = SID;
});
afterEach(() => {
  if (prevSid === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = prevSid;
});

describe("send then edit: the footer ends with the message's own ID", () => {
  test("a person's markdown send: one edit, the ID appended, the italic grown over it, read back", async () => {
    const chat = new ScriptedChat();
    const { ids, outcomes } = await send(chat, "hello **world**");
    expect(outcomes).toEqual([{ id: 41, ok: true }]);
    const m = chat.store.get(ids[0] as number) as Stored;
    expect(m.message).toBe("hello world\ncc:00000000 · #41");
    expect(footerMsgId(m.message)).toBe(41);
    expect(m.entities.map(entityKey)).toEqual(["MessageEntityBold@6+5", `MessageEntityItalic@12+${"cc:00000000 · #41".length}`]);
    expect(chat.edits.length).toBe(1);
    expect(chat.edits[0]?.params.linkPreview).toBe(false);
  });

  test("a bot's HTML send: text and every other entity byte-identical, only the suffix added", async () => {
    const chat = new ScriptedChat();
    const text = '<b>Status</b> see <a href="https://example.com/a">the report</a>';
    const { ids, outcomes } = await send(chat, text, { mode: "html", bot: BOT });
    expect(outcomes.every((o) => o.ok)).toBe(true);
    const m = chat.store.get(ids[0] as number) as Stored;
    expect(m.message).toBe("Status see the report\nExample Bot · cc:00000000 · #41");
    expect(m.entities.map(entityKey)).toEqual([
      "MessageEntityBold@0+6",
      "MessageEntityTextUrl@11+10 https://example.com/a",
      `MessageEntityItalic@22+${"Example Bot · cc:00000000 · #41".length}`,
    ]);
  });

  test("a mention survives the edit (sent as InputMessageEntityMentionName)", async () => {
    const chat = new ScriptedChat();
    const id = (await chat.sendMessage(PEER, { message: "hi\nvia Claude Code · cc:00000000", formattingEntities: [] })).id;
    const stored = chat.store.get(id) as Stored;
    stored.entities = [new Api.MessageEntityMentionName({ offset: 0, length: 2, userId: bigInt(5) }), new Api.MessageEntityItalic({ offset: 3, length: 29 })];
    // The scripted server stores what the edit sends; give back the read-back class as a real server does.
    chat.tamper = (m) => {
      m.entities = m.entities.map((e) => (e instanceof Api.InputMessageEntityMentionName ? new Api.MessageEntityMentionName({ offset: e.offset, length: e.length, userId: bigInt(5) }) : e));
    };
    const [o] = await stampMessageIds(chat, PEER, [id]);
    expect(o).toEqual({ id, ok: true });
    expect(chat.edits[0]?.entities[0]).toBeInstanceOf(Api.InputMessageEntityMentionName);
  });

  test("a split message: every chunk carries its own footer and its own ID", async () => {
    const chat = new ScriptedChat();
    const para = "x".repeat(300);
    const text = Array.from({ length: 6 }, () => para).join("\n\n");
    const { ids, outcomes } = await send(chat, text, { max: 1000 });
    expect(ids.length).toBeGreaterThan(1);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    ids.forEach((id, i) => {
      const m = chat.store.get(id) as Stored;
      expect(m.message.startsWith(`(Part ${i + 1}/${ids.length})`)).toBe(true);
      expect(m.message.endsWith(`\ncc:00000000 · #${id}`)).toBe(true);
      expect(m.message.length).toBeLessThanOrEqual(1000);
    });
  });

  test("split chunks leave room for the footer and the ID under Telegram's limit", () => {
    const text = Array.from({ length: 40 }, () => "y".repeat(190)).join("\n");
    const chunks = footeredChunks(text, undefined, (c) => applyFooter(c, { mode: "markdown", bot: BOT }));
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length + 14).toBeLessThanOrEqual(TELEGRAM_MAX_PLAIN_CHARS);
  });

  test("--no-msg-id: the footer is sent, no edit is made", async () => {
    const chat = new ScriptedChat();
    const { ids } = await send(chat, "hello", { noMsgId: true });
    expect(chat.edits.length).toBe(0);
    expect((chat.store.get(ids[0] as number) as Stored).message).toBe("hello\ncc:00000000");
  });

  test("--no-footer: no footer, no ID, no edit", async () => {
    const chat = new ScriptedChat();
    const { ids } = await send(chat, "hello", { noFooter: true });
    expect(chat.edits.length).toBe(0);
    expect((chat.store.get(ids[0] as number) as Stored).message).toBe("hello");
  });
});

describe("failures are loud, and a sent message is never lost", () => {
  test("an edit failure leaves the sent message reported by id", async () => {
    const chat = new ScriptedChat();
    chat.failEdit = () => new Error("FLOOD_WAIT_30");
    const { ids, outcomes } = await send(chat, "hello");
    expect(ids).toEqual([41]);
    expect(outcomes).toEqual([{ id: 41, ok: false, problem: "the edit that adds its ID failed: FLOOD_WAIT_30" }]);
    expect(chat.store.get(41)?.message).toBe("hello\ncc:00000000");
    expect(describeStampFailures(outcomes, PEER)).toBe("  message 41 in example-chat was sent, but the edit that adds its ID failed: FLOOD_WAIT_30");
  });

  test("one chunk's failed edit does not stop the others", async () => {
    const chat = new ScriptedChat();
    chat.failEdit = (id) => (id === 41 ? new Error("boom") : undefined);
    const text = Array.from({ length: 4 }, () => "z".repeat(400)).join("\n\n");
    const { outcomes } = await send(chat, text, { max: 1000 });
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes.slice(1).every((o) => o.ok)).toBe(true);
  });

  test("a stored footer that does not end with the ID fails, naming the message", async () => {
    const chat = new ScriptedChat();
    chat.tamper = (m) => {
      m.message = m.message.replace(/ · #\d+$/, "");
    };
    const { outcomes } = await send(chat, "hello");
    expect(outcomes[0]).toEqual({ id: 41, ok: false, problem: "its stored footer does not end with '· #41'" });
  });

  test("an entity the edit changed fails", async () => {
    const chat = new ScriptedChat();
    chat.tamper = (m) => {
      m.entities = [];
    };
    const { outcomes } = await send(chat, "hello");
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[0]?.problem).toContain("entities changed");
  });

  test("a stored text with no footer is not edited", async () => {
    const chat = new ScriptedChat();
    const id = (await chat.sendMessage(PEER, { message: "no footer here" })).id;
    expect((await stampMessageIds(chat, PEER, [id]))[0]?.ok).toBe(false);
    expect(chat.edits.length).toBe(0);
  });
});

describe("stampedContent", () => {
  test("only a style ending at the end of the text grows; others are the same objects", () => {
    const bold = new Api.MessageEntityBold({ offset: 0, length: 2 });
    const out = stampedContent({ id: 9, message: "ab\nvia Claude Code", entities: [bold, new Api.MessageEntityItalic({ offset: 3, length: 15 })] });
    expect(out.text).toBe("ab\nvia Claude Code · #9");
    expect(out.entities[0]).toBe(bold);
    expect(entityKey(out.entities[1] as Api.TypeMessageEntity)).toBe("MessageEntityItalic@3+20");
  });
});

describe("footer rules with the ID suffix", () => {
  test("a hand-written footer that names a message ID is refused (only the sender knows it)", () => {
    expect(ownTextProblem("hi\n<i>cc:00000000 · #12</i>")).toContain("message ID");
    expect(ownTextProblem("hi\n__Example Bot · cc:00000000 · #12__")).toContain("message ID");
    expect(() => applyFooter("hi\n<i>Example Bot · cc:00000000 · #12</i>", { bot: BOT })).toThrow(FooterError);
    expect(ownTextProblem("hi\n<i>via Claude Code · cc:00000000 · #12</i>")).toContain("message ID");
    expect(ownTextProblem("hi\n__via Example Bot · bot:a1b2c3d4 · cc:00000000 · #12__")).toContain("message ID");
    expect(() => applyFooter("hi\n<i>via Claude Code · cc:00000000 · #12</i>")).toThrow(FooterError);
    expect(() => applyFooter("hi\n<i>via Example Bot · bot:a1b2c3d4 · cc:00000000 · #12</i>", { bot: BOT })).toThrow(FooterError);
  });

  test("a second footer is still refused when one carries an ID", () => {
    expect(ownTextProblem("hi\n<i>via Claude Code · cc:00000000 · #12</i>\nmore\n<i>via Claude Code</i>")).toContain("two footers");
  });

  test("footerMsgId reads the stored footer (v3, the older line, or the old marker); a body hashtag is not it", () => {
    expect(footerMsgId("x\ncc:00000000 · #12")).toBe(12);
    expect(footerMsgId("x\nExample Bot · cc:00000000 · #7")).toBe(7);
    expect(footerMsgId("x\nExample Bot · cc:00000000")).toBeNull();
    expect(footerMsgId("x\nvia Claude Code · cc:00000000 · #12")).toBe(12);
    expect(footerMsgId("x\nvia Example Bot · bot:a1b2c3d4 · cc:00000000 · #7")).toBe(7);
    expect(footerMsgId("x\n\n------\nParked by Claude Code | session y · #3")).toBe(3);
    expect(footerMsgId("x\nvia Claude Code · cc:00000000")).toBeNull();
    expect(footerMsgId("issue · #12")).toBeNull();
  });
});
