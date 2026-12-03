import { afterEach, describe, expect, test } from "bun:test";
import {
  applyFooter,
  BC_PCT_FROM_MS,
  FOOTER_RE,
  FooterError,
  localTimestamp,
  ownTextProblem,
  resolveBot,
  sessionFooter,
  zoneAbbrev,
} from "./session-footer.ts";

const SID = "00000000-0000-4000-8000-000000000000";
const prevSid = process.env.CLAUDE_CODE_SESSION_ID;
afterEach(() => {
  if (prevSid === undefined) {
    delete process.env.CLAUDE_CODE_SESSION_ID;
  } else {
    process.env.CLAUDE_CODE_SESSION_ID = prevSid;
  }
});

describe("sessionFooter: ONE short italic line", () => {
  test("a person's line: via Claude Code, the 8-hex session, nothing else", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(sessionFooter("example project", new Date("2026-10-26T02:14:00Z"))).toBe("\n<i>via Claude Code · cc:00000000</i>");
  });

  test("omits cc: when no session id is set", () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    expect(sessionFooter()).toBe("\n<i>via Claude Code</i>");
  });

  test("context and time are no longer shown (no cwd leak either)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const f = sessionFooter("a context label", new Date("2026-10-26T02:14:00Z"));
    expect(f).not.toContain("a context label");
    expect(f).not.toMatch(/\d{2}:\d{2}|PCT|PDT|\|/);
  });

  test("the wrapping follows the send: <i> for --html, __ for markdown, none for plain text", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(sessionFooter(undefined, undefined, null, "markdown")).toBe("\n__via Claude Code · cc:00000000__");
    expect(sessionFooter(undefined, undefined, null, "plain")).toBe("\nvia Claude Code · cc:00000000");
  });
});

describe("applyFooter", () => {
  test("appends one line right after the text: one newline, no rule, no blank line", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const out = applyFooter("hello", { context: "ctx" });
    expect(out).toBe("hello\n<i>via Claude Code · cc:00000000</i>");
    expect(out).not.toContain("------");
    expect(applyFooter("hello\n\n")).toBe(out);
  });

  test("--no-footer (noFooter) leaves the message untouched", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(applyFooter("hello", { noFooter: true, context: "ctx" })).toBe("hello");
  });

  test("is idempotent: never double-stamps an already-footed message", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const once = applyFooter("hello");
    expect(applyFooter(once)).toBe(once);
    const md = applyFooter("hello", { mode: "markdown" });
    expect(applyFooter(md, { mode: "markdown" })).toBe(md);
  });

  test("preserves a draft-park 'Parked by Claude Code' marker without re-stamping (a person's)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const parked = `body text\n\n------\nParked by Claude Code | session ${SID} | proj | 2026-10-25 19:14 PDT`;
    expect(applyFooter(parked, { context: "ctx" })).toBe(parked);
  });

  test("prose that merely mentions Claude Code is not a footer", () => {
    expect(FOOTER_RE.test("\nnotes\n------\nvia Claude Codex we tried")).toBe(false);
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(applyFooter("we went via Claude Code")).toBe("we went via Claude Code\n<i>via Claude Code · cc:00000000</i>");
  });
});

describe("localTimestamp", () => {
  test("renders YYYY-MM-DD HH:MM with a timezone abbreviation", () => {
    const ts = localTimestamp(new Date("2026-10-26T02:14:00Z"));
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  });

  test("British Columbia from 2026-11-01 reads PCT (not ICU's PDT or tzdb's MST)", () => {
    expect(localTimestamp(new Date("2026-12-15T20:00:00Z"), "America/Vancouver")).toBe("2026-12-15 13:00 PCT");
    expect(zoneAbbrev(new Date(BC_PCT_FROM_MS), "Canada/Pacific")).toBe("PCT");
  });

  test("British Columbia before the change keeps PST/PDT, which were correct then", () => {
    expect(localTimestamp(new Date("2026-01-15T20:00:00Z"), "America/Vancouver")).toBe("2026-01-15 12:00 PST");
    expect(zoneAbbrev(new Date(BC_PCT_FROM_MS - 1), "America/Vancouver")).toBe("PDT");
  });

  test("other UTC-7 zones are never relabelled PCT", () => {
    expect(zoneAbbrev(new Date("2026-12-15T20:00:00Z"), "America/Phoenix")).toBe("MST");
    expect(zoneAbbrev(new Date("2026-12-15T20:00:00Z"), "America/Edmonton")).not.toBe("PCT");
  });
});

describe("a bot's footer: ONE italic line, the responsible bot always in it", () => {
  const BOT = { name: "Example Bot", id: "a1b2c3d4-1111-2222-3333-444455556666", session: SID };
  const LINE = "<i>via Example Bot · bot:a1b2c3d4 · cc:00000000</i>";

  test("exact form: via, the bot, bot:<8 hex>, cc:<8 hex> — no Claude Code word, no context, no time", () => {
    const out = applyFooter("Hello", { bot: BOT, context: "Example project", now: new Date("2026-12-03T20:29:00Z") });
    expect(out).toBe(`Hello\n${LINE}`);
    expect(out.split("\n").length).toBe(2);
    expect(out).not.toContain("Claude Code");
    expect(out).not.toContain("------");
  });

  test("HTML escapes the name; markdown wraps with __; plain text has no wrapping", () => {
    expect(applyFooter("x", { bot: { ...BOT, name: "R&D" } })).toBe("x\n<i>via R&amp;D · bot:a1b2c3d4 · cc:00000000</i>");
    expect(applyFooter("x", { bot: BOT, mode: "markdown" })).toBe("x\n__via Example Bot · bot:a1b2c3d4 · cc:00000000__");
    expect(applyFooter("x", { bot: BOT, mode: "plain" })).toBe("x\nvia Example Bot · bot:a1b2c3d4 · cc:00000000");
    expect(() => applyFooter("x", { bot: { ...BOT, name: "a_b" }, mode: "markdown" })).toThrow(FooterError);
  });

  test("a person's footer has the same one line without the bot part", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const out = applyFooter("Hello");
    expect(out).toBe("Hello\n<i>via Claude Code · cc:00000000</i>");
    expect(out).not.toContain("bot:");
  });

  test("the bot is never on a line of its own: the old paragraph is refused for a bot and for a person", () => {
    const tag = "— Example Bot · bot:a1b2c3d4 · cc:00000000";
    expect(() => applyFooter(`Hello\n\n${tag}`, { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter(`Hello\n\n${tag}`)).toThrow(FooterError);
    expect(() => applyFooter("Hello", { context: tag })).toThrow(FooterError);
    expect(ownTextProblem(`Hello\n${tag}`)).toContain("footer line the sender adds");
    expect(ownTextProblem("Hello")).toBeNull();
  });

  test("never two footers: a second one is refused; this bot's own line passes once", () => {
    const own = applyFooter("Hello", { bot: BOT });
    expect(() => applyFooter(`${own}\n${LINE}`, { bot: BOT })).toThrow(FooterError);
    expect(applyFooter(own, { bot: BOT })).toBe(own);
    expect(() => applyFooter("Hi\n<i>via Other · bot:11111111 · cc:22222222</i>", { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter(own)).toThrow(FooterError);
  });

  test("the old two-line footer is refused for a bot", () => {
    expect(() => applyFooter("Hi\n\n------\nvia Claude Code | Example Bot · bot:a1b2c3d4 | 2026-12-03 13:29 PCT", { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter("Hi\n\n------\nvia Claude Code | session x", { bot: BOT })).toThrow(FooterError);
  });

  test("--no-footer on a bot's message is refused; a person may still opt out", () => {
    expect(() => applyFooter("Hello", { bot: BOT, noFooter: true })).toThrow(FooterError);
    expect(applyFooter("Hello", { noFooter: true })).toBe("Hello");
  });
});

describe("resolveBot: who is a bot", () => {
  const full = { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4", CLAUDE_CODE_SESSION_ID: SID };
  test("none of the signals: a person's session", () => {
    expect(resolveBot({ CLAUDE_CODE_SESSION_ID: SID })).toBeNull();
  });
  test("environment or flags make a bot; all three fields are then required", () => {
    expect(resolveBot(full)).toEqual({ name: "Example Bot", id: "a1b2c3d4", session: SID });
    expect(resolveBot({ CLAUDE_CODE_SESSION_ID: SID }, { botName: "N", botId: "a1b2c3d4" })?.name).toBe("N");
    for (const drop of ["ORCA_BOT_NAME", "ORCA_BOT_ID", "CLAUDE_CODE_SESSION_ID"]) {
      expect(() => resolveBot({ ...full, [drop]: undefined })).toThrow(FooterError);
    }
    expect(() => resolveBot({ ...full, ORCA_BOT_ID: "nothex" })).toThrow(FooterError);
    expect(() => resolveBot({ ...full, ORCA_BOT_NAME: "a | b" })).toThrow(FooterError);
  });
});
