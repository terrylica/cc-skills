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

describe("sessionFooter", () => {
  test("includes marker, session id, context and timestamp", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const f = sessionFooter("example project", new Date("2026-10-26T02:14:00Z"));
    expect(f.startsWith("\n\n------\n")).toBe(true);
    expect(f).toContain("via Claude Code");
    expect(f).toContain(`session ${SID}`);
    expect(f).toContain("example project");
  });

  test("omits the session token when no session id is set", () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    const f = sessionFooter("ctx");
    expect(f).not.toContain("session ");
    expect(f).toContain("via Claude Code");
    expect(f).toContain("ctx");
  });

  test("context label is opt-in — omitted entirely when not supplied (no cwd leak)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const f = sessionFooter(undefined, new Date("2026-10-26T02:14:00Z"));
    expect(f).toContain("via Claude Code");
    expect(f).toContain(`session ${SID}`);
    // exactly three fields: marker | session | timestamp — no context segment
    expect(f.trim().split("\n").at(-1)?.split(" | ").length).toBe(3);
  });
});

describe("applyFooter", () => {
  test("appends a footer to a plain message (the no-exception default)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const out = applyFooter("hello", { context: "ctx" });
    expect(out.startsWith("hello\n\n------\n")).toBe(true);
    expect(FOOTER_RE.test(`\n${out}`)).toBe(true);
  });

  test("--no-footer (noFooter) leaves the message untouched", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(applyFooter("hello", { noFooter: true, context: "ctx" })).toBe("hello");
  });

  test("is idempotent: never double-stamps an already-footed message", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const once = applyFooter("hello", { context: "ctx" });
    const twice = applyFooter(once, { context: "ctx" });
    expect(twice).toBe(once);
  });

  test("preserves a draft-park 'Parked by Claude Code' footer without re-stamping", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const parked = `body text\n\n------\nParked by Claude Code | session ${SID} | proj | 2026-10-25 19:14 PDT`;
    const out = applyFooter(parked, { context: "ctx" });
    expect(out).toBe(parked);
    expect(out).toContain("Parked by Claude Code");
    expect(out).not.toContain("via Claude Code | session");
  });
  test("never double-stamps a footer made without a session id", () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    const once = applyFooter("hello");
    expect(once).not.toContain("session");
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(applyFooter(once)).toBe(once);
  });

  test("prose after a rule line that merely mentions Claude Code is not a footer", () => {
    expect(FOOTER_RE.test("\nnotes\n------\nvia Claude Codex we tried")).toBe(false);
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

describe("a bot's footer: ONE block, the bot inside its line", () => {
  const BOT = { name: "Example Bot", id: "a1b2c3d4-1111-2222-3333-444455556666", session: SID };
  const NOW = new Date("2026-12-03T20:29:00Z");

  test("exact form: bot segment, then the 8-hex session, then context and time, on the one line", () => {
    const out = applyFooter("Hello", { bot: BOT, context: "Example project", now: NOW });
    const lines = out.split("\n");
    expect(lines.at(-2)).toBe("------");
    expect(lines.at(-1)).toBe(
      `via Claude Code | Example Bot · bot:a1b2c3d4 | session 00000000 | Example project | ${localTimestamp(NOW)}`,
    );
    expect(out.split("------").length - 1).toBe(1);
    expect(lines.filter((l) => l.includes("bot:")).length).toBe(1);
  });

  test("a person's footer is unchanged: full session uuid, no bot segment", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const out = applyFooter("Hello", { now: NOW });
    expect(out).toContain(`via Claude Code | session ${SID} |`);
    expect(out).not.toContain("bot:");
  });

  test("the bot is never on a line of its own: the old paragraph is refused for a bot and for a person", () => {
    const tag = "— Example Bot · bot:a1b2c3d4 · cc:00000000";
    expect(() => applyFooter(`Hello\n\n${tag}`, { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter(`Hello\n\n${tag}`)).toThrow(FooterError);
    expect(() => applyFooter("Hello", { context: tag })).toThrow(FooterError);
    expect(ownTextProblem(`Hello\n${tag}`)).toContain("segment of the one footer line");
    expect(ownTextProblem("Hello")).toBeNull();
  });

  test("never two footers: a second block is refused; this bot's own block passes once", () => {
    const own = applyFooter("Hello", { bot: BOT, now: NOW });
    expect(() => applyFooter(`${own}\n\n------\nvia Claude Code | x`, { bot: BOT })).toThrow(FooterError);
    expect(applyFooter(own, { bot: BOT, now: NOW })).toBe(own);
    expect(() => applyFooter("Hi\n\n------\nvia Claude Code | Other · bot:11111111 | 2026-12-03 13:29 PCT", { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter(own)).toThrow(FooterError);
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
