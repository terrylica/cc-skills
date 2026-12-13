// The iMessage footer is Telegram's line, plain, plus ` · im:<ref>`; and the body refusals imsg-say relies on.
// session-footer.test.ts (Telegram) is deliberately untouched: the channel parameter must not change Telegram's line.

import { afterEach, describe, expect, test } from "bun:test";
import { applyImessageFooter, FooterError, footerLine, imessageBodyProblem, imRefSuffix, resolveBot } from "./session-footer.ts";

const SID = "00000000-0000-4000-8000-000000000000";
const BOT = { name: "Example Bot", id: "a1b2c3d4-0000-4000-8000-000000000000", session: SID };
const prevSid = process.env.CLAUDE_CODE_SESSION_ID;
afterEach(() => {
  if (prevSid === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = prevSid;
});

describe("iMessage footer = Telegram's line + ' · im:<ref>'", () => {
  test("a bot's line", () => {
    const tg = footerLine(BOT, "plain");
    const im = footerLine(BOT, "plain", { kind: "imessage", ref: "c0ffee" });
    expect(tg).toBe("via Example Bot · bot:a1b2c3d4 · cc:00000000");
    expect(im).toBe(`${tg} · im:c0ffee`);
  });

  test("a person's line", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(footerLine(null, "plain", { kind: "imessage", ref: "0a1b2c" })).toBe("via Claude Code · cc:00000000 · im:0a1b2c");
    expect(footerLine(null, "plain", { kind: "imessage", ref: "0a1b2c" })).toBe(`${footerLine(null, "plain")} · im:0a1b2c`);
  });

  test("a person's line without a session leaves cc: out, as Telegram does", () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    expect(footerLine(null, "plain", { kind: "imessage", ref: "0a1b2c" })).toBe("via Claude Code · im:0a1b2c");
  });

  test("Telegram's default is unchanged by the new parameter", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(footerLine(BOT)).toBe("<i>via Example Bot · bot:a1b2c3d4 · cc:00000000</i>");
    expect(footerLine(null, "markdown")).toBe("__via Claude Code · cc:00000000__");
  });

  test("iMessage is plain text only, and the ref is 6 lowercase hex", () => {
    expect(() => footerLine(BOT, "html", { kind: "imessage", ref: "c0ffee" })).toThrow(FooterError);
    expect(() => footerLine(BOT, "markdown", { kind: "imessage", ref: "c0ffee" })).toThrow(FooterError);
    for (const bad of ["C0FFEE", "c0ffe", "c0ffeed", "g0ffee", ""]) expect(() => imRefSuffix(bad)).toThrow(FooterError);
    expect(imRefSuffix("c0ffee")).toBe(" · im:c0ffee");
  });

  test("applyImessageFooter: one newline, trailing whitespace dropped", () => {
    expect(applyImessageFooter("Hi there.\n\n", "abcdef", BOT)).toBe("Hi there.\nvia Example Bot · bot:a1b2c3d4 · cc:00000000 · im:abcdef");
  });

  test("a bot session missing a part is refused by the shared resolver", () => {
    expect(() => resolveBot({ ORCA_BOT_NAME: "Example Bot" })).toThrow(FooterError);
    expect(() => resolveBot({ ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4" })).toThrow(/session id/);
    expect(() => resolveBot({ ORCA_BOT_ID: "a1b2c3d4", CLAUDE_CODE_SESSION_ID: SID })).toThrow(/bot name/);
    expect(resolveBot({})).toBeNull();
  });
});

describe("imessageBodyProblem: the body carries no footer of its own", () => {
  const refused: Array<[string, string]> = [
    ["empty", "  \n"],
    ["an im: ref anywhere", "see im:c0ffee for the last one"],
    ["iMessage footer", "Hi\nvia Claude Code · cc:00000000 · im:abcdef"],
    ["Telegram footer, plain", "Hi\nvia Claude Code · cc:00000000"],
    ["Telegram footer, html", "Hi\n<i>via Claude Code · cc:00000000</i>"],
    ["Telegram footer, markdown", "Hi\n__via Claude Code · cc:00000000__"],
    ["bot footer", "Hi\nvia Example Bot · bot:a1b2c3d4 · cc:00000000"],
    ["bare person footer", "Hi\nvia Claude Code"],
    ["old two-line block", "Hi\n------\nvia Claude Code | session 1 | x"],
    ["footer line in the middle", "Hi\nvia Example Bot · bot:a1b2c3d4\nmore text"],
    ["hand-typed bot line", "Hi\n— Example Bot · bot:a1b2c3d4"],
    ["hand-typed bot line, dash", "Hi\n- Example Bot bot:a1b2c3d4 here"],
  ];
  for (const [name, body] of refused) {
    test(`refuses: ${name}`, () => {
      expect(imessageBodyProblem(body)).not.toBeNull();
      expect(() => applyImessageFooter(body, "abcdef", null)).toThrow(FooterError);
    });
  }
  const allowed = [
    "Hi, the report is ready.",
    "I sent it via email to the front desk.",
    "Claude Code drafted this, the operator checked it.",
    "Line one\nLine two\n",
    "The robot (bot) is fine; time 12:30.",
  ];
  for (const body of allowed) {
    test(`allows: ${JSON.stringify(body)}`, () => {
      expect(imessageBodyProblem(body)).toBeNull();
    });
  }
});
