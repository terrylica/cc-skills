// The Lark footer is Telegram's line, plain, plus ` · lk:<ref>` (lark-say makes it italic with a post style); and the body
// refusals lark-say relies on. session-footer.test.ts (Telegram) and imsg-footer.test.ts (iMessage) stay as they are: the
// new channel must not change either line.

import { afterEach, describe, expect, test } from "bun:test";
import { FooterError, footerLine, imessageBodyProblem, larkBodyProblem, lkRefSuffix, resolveBot } from "./session-footer.ts";

const SID = "00000000-0000-4000-8000-000000000000";
const BOT = { name: "Example Bot", id: "a1b2c3d4-0000-4000-8000-000000000000", session: SID };
const prevSid = process.env.CLAUDE_CODE_SESSION_ID;
afterEach(() => {
  if (prevSid === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = prevSid;
});

describe("Lark footer = Telegram's line + ' · lk:<ref>'", () => {
  test("a bot's line", () => {
    const tg = footerLine(BOT, "plain");
    expect(footerLine(BOT, "plain", { kind: "lark", ref: "c0ffee" })).toBe(`${tg} · lk:c0ffee`);
    expect(footerLine(BOT, "plain", { kind: "lark", ref: "c0ffee" })).toBe("via Example Bot · bot:a1b2c3d4 · cc:00000000 · lk:c0ffee");
  });

  test("a person's line, with and without a session", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(footerLine(null, "plain", { kind: "lark", ref: "0a1b2c" })).toBe("via Claude Code · cc:00000000 · lk:0a1b2c");
    delete process.env.CLAUDE_CODE_SESSION_ID;
    expect(footerLine(null, "plain", { kind: "lark", ref: "0a1b2c" })).toBe("via Claude Code · lk:0a1b2c");
  });

  test("the same shape as the iMessage line, only the tag differs", () => {
    expect(footerLine(BOT, "plain", { kind: "lark", ref: "abcdef" }).replace(" · lk:", " · im:")).toBe(
      footerLine(BOT, "plain", { kind: "imessage", ref: "abcdef" }),
    );
  });

  test("Telegram's and iMessage's lines are unchanged", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(footerLine(BOT)).toBe("<i>via Example Bot · bot:a1b2c3d4 · cc:00000000</i>");
    expect(footerLine(null, "plain", { kind: "imessage", ref: "c0ffee" })).toBe("via Claude Code · cc:00000000 · im:c0ffee");
  });

  test("the line is plain (the sender styles it), and the ref is 6 lowercase hex", () => {
    expect(() => footerLine(BOT, "html", { kind: "lark", ref: "c0ffee" })).toThrow(FooterError);
    expect(() => footerLine(BOT, "markdown", { kind: "lark", ref: "c0ffee" })).toThrow(FooterError);
    for (const bad of ["C0FFEE", "c0ffe", "c0ffeed", "g0ffee", ""]) expect(() => lkRefSuffix(bad)).toThrow(FooterError);
    expect(lkRefSuffix("c0ffee")).toBe(" · lk:c0ffee");
  });

  test("a bot name with markdown characters is fine: the footer is a literal text element", () => {
    expect(footerLine({ ...BOT, name: "my_bot*" }, "plain", { kind: "lark", ref: "abcdef" })).toBe("via my_bot* · bot:a1b2c3d4 · cc:00000000 · lk:abcdef");
  });

  test("a bot session missing a part is refused by the shared resolver", () => {
    expect(() => resolveBot({ ORCA_BOT_NAME: "Example Bot" })).toThrow(FooterError);
    expect(() => resolveBot({ ORCA_BOT_ID: "a1b2c3d4", CLAUDE_CODE_SESSION_ID: SID })).toThrow(/bot name/);
    expect(() => resolveBot({}, { botName: "Example Bot", botId: "a1b2c3d4" })).toThrow(/session id/);
  });
});

describe("larkBodyProblem: the body carries no footer of its own", () => {
  const refused: Array<[string, string]> = [
    ["a Telegram footer (html)", "Hi\n<i>via Claude Code · cc:00000000</i>"],
    ["a Telegram footer (markdown)", "Hi\n__via Example Bot · bot:a1b2c3d4 · cc:00000000__"],
    ["an iMessage footer", "Hi\nvia Claude Code · cc:00000000 · im:abcdef"],
    ["a Lark footer typed by hand", "Hi\nvia Claude Code · cc:00000000 · lk:abcdef"],
    ["a Lark footer in markdown italics", "Hi\n*via Example Bot · bot:a1b2c3d4 · cc:00000000*"],
    ["a Lark footer in underscore italics", "Hi\n_via Claude Code · cc:00000000_"],
    ["a bare person footer", "Hi\nvia Claude Code"],
    ["a bare person footer in italics", "Hi\n*via Claude Code*"],
    ["an lk: ref anywhere", "the earlier one was lk:0a1b2c, see above"],
    ["an im: ref anywhere", "see im:0a1b2c"],
    ["a hand-written bot line", "Hi\n— Example Bot · bot:a1b2c3d4"],
    ["the old two-line form", "Hi\n------\nvia Claude Code | x"],
    ["a footer in the middle", "Hi\nvia Claude Code · cc:00000000\nmore text"],
    ["an empty body", " \n\t"],
  ];
  for (const [name, body] of refused) {
    test(`refused: ${name}`, () => {
      expect(larkBodyProblem(body)).not.toBeNull();
    });
  }

  test("the bot-line message names the Lark footer", () => {
    expect(larkBodyProblem("Hi\n— Example Bot · bot:a1b2c3d4")).toContain("lk:<6 hex>");
  });

  const allowed = [
    "Hi, the deploy is done.",
    "We went via the Claude Code docs yesterday.",
    "Price is 3 · 4 · 5 units.",
    "**bold** and *italic* and a list:\n- one\n- two",
    "lk is a word; lkabc123 is not a ref.",
  ];
  for (const body of allowed) {
    test(`allowed: ${body.slice(0, 30)}`, () => {
      expect(larkBodyProblem(body)).toBeNull();
      expect(imessageBodyProblem(body)).toBeNull();
    });
  }
});
