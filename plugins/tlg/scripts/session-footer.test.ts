import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyFooter,
  BC_PCT_FROM_MS,
  FOOTER_RE,
  FooterError,
  footerLine,
  isBotSession,
  loadBotRegistry,
  localTimestamp,
  ownTextProblem,
  parseBotRegistry,
  registeredName,
  resolveBot,
  sessionFooter,
  writesFooterLine,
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

// Fixture: the relay's own recogniser of a stored footer (staff-bot `SENT_FOOTER`, footer v3), copied verbatim so tlg's
// output is held to what the relay accepts. Telegram stores the line without its italic tags.
const RELAY_SENT_FOOTER =
  /\n(?:------\nvia Claude Code \|[^\n]* \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?: [^\n|]+)?|via (?:Claude Code(?: · cc:[0-9a-f]{8})?|[^\n]{1,120}? · bot:[0-9a-f]{8}(?: · cc:[0-9a-f]{8})?)|(?:[^\n]{1,120}? · )?cc:[0-9a-f]{8}(?: · #\d{1,12})?)$/;
/** The relay recognises a footer at the end of `line`, and the text before it is exactly "你好". */
const accepted = (line: string): void => {
  const m = RELAY_SENT_FOOTER.exec(line);
  expect(m).not.toBeNull();
  expect(line.slice(0, m!.index)).toBe("你好");
};
const stored = (html: string): string => html.replace(/<\/?i>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

describe("sessionFooter: ONE short italic line (v3)", () => {
  test("a person's line is the 8-hex session alone: no via, no Claude Code word", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(sessionFooter("example project", new Date("2026-10-26T02:14:00Z"))).toBe("\n<i>cc:00000000</i>");
  });

  test("a person's session with no session id has no footer at all", () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    expect(sessionFooter()).toBe("");
    expect(footerLine()).toBe("");
    expect(applyFooter("hello\n")).toBe("hello\n");
  });

  test("context and time are not shown (no cwd leak either)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const f = sessionFooter("a context label", new Date("2026-10-26T02:14:00Z"));
    expect(f).not.toContain("a context label");
    expect(f).not.toMatch(/\d{2}:\d{2}|PCT|PDT|\|/);
  });

  test("the wrapping follows the send: <i> for --html, __ for markdown, none for plain text", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(sessionFooter(undefined, undefined, null, "markdown")).toBe("\n__cc:00000000__");
    expect(sessionFooter(undefined, undefined, null, "plain")).toBe("\ncc:00000000");
  });
});

describe("applyFooter", () => {
  test("appends one line right after the text: one newline, no rule, no blank line", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const out = applyFooter("hello", { context: "ctx" });
    expect(out).toBe("hello\n<i>cc:00000000</i>");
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

  test("a person's text ending with the older 2026-12-03 line is recognised, not re-stamped", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    const older = "body\n<i>via Claude Code · cc:11111111</i>";
    expect(applyFooter(older)).toBe(older);
  });

  test("prose that merely mentions Claude Code is not a footer", () => {
    expect(FOOTER_RE.test("\nnotes\n------\nvia Claude Codex we tried")).toBe(false);
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    expect(applyFooter("we went via Claude Code")).toBe("we went via Claude Code\n<i>cc:00000000</i>");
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

describe("a bot's footer: ONE italic line, '<name> · cc:<8 hex>'", () => {
  const BOT = { name: "Example Bot", id: "a1b2c3d4-1111-2222-3333-444455556666", session: SID };
  const LINE = "<i>Example Bot · cc:00000000</i>";

  test("exact form: the name and cc:<8 hex>; no via, no bot:<8 hex>, no Claude Code word, no context, no time", () => {
    const out = applyFooter("Hello", { bot: BOT, context: "Example project", now: new Date("2026-12-03T20:29:00Z") });
    expect(out).toBe(`Hello\n${LINE}`);
    expect(out.split("\n").length).toBe(2);
    expect(out).not.toMatch(/via |bot:|Claude Code|------/);
  });

  test("HTML escapes the name; markdown wraps with __; plain text has no wrapping", () => {
    expect(applyFooter("x", { bot: { ...BOT, name: "R&D <ops>" } })).toBe("x\n<i>R&amp;D &lt;ops&gt; · cc:00000000</i>");
    expect(applyFooter("x", { bot: BOT, mode: "markdown" })).toBe("x\n__Example Bot · cc:00000000__");
    expect(applyFooter("x", { bot: BOT, mode: "plain" })).toBe("x\nExample Bot · cc:00000000");
    expect(() => applyFooter("x", { bot: { ...BOT, name: "a_b" }, mode: "markdown" })).toThrow(FooterError);
  });

  test("the relay's stored-footer recogniser accepts what tlg writes, byte for byte (fixture)", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    for (const html of [applyFooter("你好", { bot: BOT }), applyFooter("你好", { bot: { ...BOT, name: "R&D" } }), applyFooter("你好")]) {
      const m = RELAY_SENT_FOOTER.exec(stored(html));
      expect(m).not.toBeNull();
      expect(stored(html).slice(0, m!.index)).toBe("你好");
    }
    expect(stored(applyFooter("x", { bot: BOT }))).toBe(applyFooter("x", { bot: BOT, mode: "plain" }));
  });

  test("the relay's recogniser and the message-ID suffix: what tlg stores after the edit ends with ' · #<id>'", () => {
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    // tg-cli edits each sent message once so its footer ends with ' · #<id>' (msg-id.ts). The relay's recogniser takes the
    // suffix (1 to 12 digits) on the v3 line, for a bot and for a person; '#' without digits, a non-digit after them, or
    // any text after the number is refused.
    for (const html of [applyFooter("你好", { bot: BOT }), applyFooter("你好")]) {
      const line = stored(html);
      accepted(line);
      accepted(`${line} · #41`);
      accepted(`${line} · #1`);
      accepted(`${line} · #2147483647`);
      expect(RELAY_SENT_FOOTER.test(`${line} · #`)).toBe(false);
      expect(RELAY_SENT_FOOTER.test(`${line} · #4x`)).toBe(false);
      expect(RELAY_SENT_FOOTER.test(`${line} · #41 more`)).toBe(false);
      expect(RELAY_SENT_FOOTER.test(`${line} · #41\nmore`)).toBe(false);
      expect(RELAY_SENT_FOOTER.test(`${line} · #1234567890123`)).toBe(false);
    }
  });

  test("the relay's recogniser and an older 'via …' line with an ID: matched only through the v3 alternative", () => {
    // The ID group sits on the v3 alternative alone; the 'via …' alternatives end at cc:<8 hex>. An older line with an ID
    // is still matched, because the v3 alternative's free name prefix reads 'via <name> · bot:<8 hex>' as the name.
    // Recorded here, so a change to either side shows up. tlg writes no such line (Telegram footers are v3 only).
    for (const older of ["via Claude Code · cc:00000000", "via Example Bot · bot:a1b2c3d4 · cc:00000000"]) {
      expect(RELAY_SENT_FOOTER.test(`x\n${older}`)).toBe(true);
      expect(RELAY_SENT_FOOTER.test(`x\n${older} · #41`)).toBe(true);
      expect(RELAY_SENT_FOOTER.test(`x\n${older} · #4x`)).toBe(false);
      expect(RELAY_SENT_FOOTER.test(`x\n${older} · #41 more`)).toBe(false);
    }
  });

  test("writesFooterLine: a bot always; a person only with a session id (no line, so nothing to stamp)", () => {
    expect(writesFooterLine({ CLAUDE_CODE_SESSION_ID: SID })).toBe(true);
    expect(writesFooterLine({})).toBe(false);
    expect(writesFooterLine({ CLAUDE_CODE_SESSION_ID: "not-hex" })).toBe(false);
    expect(writesFooterLine({ ORCA_BOT_ID: "a1b2c3d4" })).toBe(true);
    expect(writesFooterLine({}, { botName: "Example Bot" })).toBe(true);
  });

  test("the bot is never on a line of its own: a hand-written tag is refused for a bot and for a person", () => {
    for (const tag of ["— Example Bot · cc:00000000", "— Example Bot · bot:a1b2c3d4 · cc:00000000"]) {
      expect(() => applyFooter(`Hello\n\n${tag}\nmore`, { bot: BOT })).toThrow(FooterError);
      expect(() => applyFooter(`Hello\n\n${tag}\nmore`)).toThrow(FooterError);
      expect(() => applyFooter("Hello", { context: tag })).toThrow(FooterError);
      expect(ownTextProblem(`Hello\n${tag}\nmore`)).toContain("footer line the sender adds");
    }
    expect(ownTextProblem("Hello")).toBeNull();
  });

  test("never two footers: a second one is refused; this bot's own line passes once", () => {
    const own = applyFooter("Hello", { bot: BOT });
    expect(() => applyFooter(`${own}\n${LINE}`, { bot: BOT })).toThrow(FooterError);
    expect(applyFooter(own, { bot: BOT })).toBe(own);
    expect(applyFooter("Hello\nExample Bot · cc:00000000", { bot: BOT })).toBe("Hello\nExample Bot · cc:00000000");
    expect(() => applyFooter("Hi\n<i>Other · cc:22222222</i>", { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter(own)).toThrow(FooterError);
  });

  test("an older line is not this bot's: the 2026-12-03 form is refused for a bot", () => {
    expect(() => applyFooter("Hi\n<i>via Example Bot · bot:a1b2c3d4 · cc:00000000</i>", { bot: BOT })).toThrow(FooterError);
    expect(() => applyFooter("Hi\n<i>via Example Bot · bot:a1b2c3d4 · cc:00000000</i>")).toThrow(FooterError);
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

describe("resolveBot without a registry: the given name", () => {
  const full = { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4", CLAUDE_CODE_SESSION_ID: SID };
  test("none of the signals: a person's session", () => {
    expect(resolveBot({ CLAUDE_CODE_SESSION_ID: SID })).toBeNull();
  });
  test("isBotSession: any one signal, blank values are none (a person's send never reads the registry)", () => {
    expect(isBotSession({ CLAUDE_CODE_SESSION_ID: SID })).toBe(false);
    expect(isBotSession({ ORCA_BOT_NAME: " ", ORCA_BOT_ID: "" })).toBe(false);
    expect(isBotSession({ ORCA_BOT_ID: "a1b2c3d4" })).toBe(true);
    expect(isBotSession({}, { botName: "" })).toBe(true);
  });
  test("environment or flags make a bot; name, id and session are then required", () => {
    expect(resolveBot(full)).toEqual({ name: "Example Bot", id: "a1b2c3d4", session: SID });
    expect(resolveBot({ CLAUDE_CODE_SESSION_ID: SID }, { botName: "N", botId: "a1b2c3d4" })?.name).toBe("N");
    for (const drop of ["ORCA_BOT_NAME", "ORCA_BOT_ID", "CLAUDE_CODE_SESSION_ID"]) {
      expect(() => resolveBot({ ...full, [drop]: undefined })).toThrow(FooterError);
    }
    expect(() => resolveBot({ ...full, ORCA_BOT_ID: "nothex" })).toThrow(FooterError);
    expect(() => resolveBot({ ...full, ORCA_BOT_NAME: "a | b" })).toThrow(FooterError);
  });
});

describe("resolveBot with a registry: the name comes from ORCA_BOT_ID, as the relay takes it", () => {
  const SCHEMA = "example-bots/v1";
  const DOC = {
    schema: SCHEMA,
    bot: [
      { id: "a1b2c3d4-1111-2222-3333-444455556666", name: "Example Bot" },
      { id: "b2c3d4e5-1111-2222-3333-444455556666", name: "Other Bot" },
    ],
  };
  const reg = parseBotRegistry(DOC);
  test("any version-1 schema name is accepted, nothing else", () => {
    expect(parseBotRegistry({ ...DOC, schema: "bots/v1" }).names.size).toBe(2);
    expect(() => parseBotRegistry({ ...DOC, schema: "example-bots/v2" })).toThrow(FooterError);
  });

  test("the registered name, from the first 8 hex of the id; ORCA_BOT_NAME may be absent", () => {
    expect(resolveBot({ ORCA_BOT_ID: "A1B2C3D4-9999", CLAUDE_CODE_SESSION_ID: SID }, {}, reg)?.name).toBe("Example Bot");
    expect(resolveBot({ ORCA_BOT_ID: "a1b2c3d4", ORCA_BOT_NAME: "Example Bot", CLAUDE_CODE_SESSION_ID: SID }, {}, reg)?.name).toBe("Example Bot");
  });

  test("a forged name, an unlisted id, or a name with no id is refused", () => {
    expect(() => resolveBot({ ORCA_BOT_ID: "a1b2c3d4", ORCA_BOT_NAME: "Other Bot", CLAUDE_CODE_SESSION_ID: SID }, {}, reg)).toThrow(/registered as "Example Bot"/);
    expect(() => resolveBot({ ORCA_BOT_ID: "ffffffff", CLAUDE_CODE_SESSION_ID: SID }, {}, reg)).toThrow(/not in the bot registry/);
    expect(() => resolveBot({ ORCA_BOT_NAME: "Example Bot", CLAUDE_CODE_SESSION_ID: SID }, {}, reg)).toThrow(/ORCA_BOT_ID/);
    expect(() => resolveBot({ ORCA_BOT_ID: "a1b2c3d4" }, {}, reg)).toThrow(/CLAUDE_CODE_SESSION_ID/);
  });

  test("registeredName mirrors the relay's verdicts", () => {
    expect(registeredName(reg, "b2c3d4e5")).toEqual({ name: "Other Bot" });
    expect("problem" in registeredName(reg, "nothex")).toBe(true);
  });

  test("the registry file is checked by the relay's rules", () => {
    expect(() => parseBotRegistry({ ...DOC, schema: "x" })).toThrow(FooterError);
    expect(() => parseBotRegistry({ ...DOC, extra: 1 })).toThrow(FooterError);
    expect(() => parseBotRegistry({ schema: SCHEMA, bot: [] })).toThrow(FooterError);
    expect(() => parseBotRegistry({ schema: SCHEMA, bot: [{ id: "a1b2c3d4", name: " Edge" }] })).toThrow(FooterError);
    expect(() => parseBotRegistry({ schema: SCHEMA, bot: [{ id: "zz", name: "N" }] })).toThrow(FooterError);
    expect(() => parseBotRegistry({ schema: SCHEMA, bot: [DOC.bot[0], { ...DOC.bot[0], name: "Dup" }] })).toThrow(/listed twice/);
  });

  test("loadBotRegistry reads a TOML file; an unreadable one is a FooterError", () => {
    const dir = mkdtempSync(join(tmpdir(), "tlg-bots-"));
    try {
      const path = join(dir, "bots.toml");
      writeFileSync(path, `schema = "example-bots/v1"\n\n[[bot]]\nid = "a1b2c3d4-1111-2222-3333-444455556666"\nname = "Example Bot"\n`);
      expect(loadBotRegistry(path).names.get("a1b2c3d4")).toBe("Example Bot");
      expect(() => loadBotRegistry(join(dir, "missing.toml"))).toThrow(FooterError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
