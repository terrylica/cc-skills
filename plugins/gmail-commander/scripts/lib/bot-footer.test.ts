import { describe, expect, test } from "bun:test";
import { BOT_FOOTER_RESERVE, botId8, FooterError, ownTextProblem, withBotFooter } from "./bot-footer.ts";
import { chunkTelegramHtml, TELEGRAM_TEXT_LIMIT } from "./telegram-chunk.ts";

const TOKEN = "123456789:AAAA-test";
const o = { token: TOKEN, name: "Gmail Commander", html: true, now: new Date("2026-12-03T20:29:00Z") };

describe("the bot footer is one block with the bot inside its line", () => {
  test("exact form, once, nothing above the block", async () => {
    const id = await botId8(TOKEN);
    const out = await withBotFooter("Hello", { ...o });
    const lines = out.split("\n");
    expect(lines.at(-2)).toBe("------");
    expect(lines.at(-1)).toStartWith(`via Claude Code | Gmail Commander · bot:${id} | `);
    expect(out.split("------").length - 1).toBe(1);
    expect(lines.filter((l) => l.includes("bot:")).length).toBe(1);
  });
  test("applying it twice changes nothing", async () => {
    const once = await withBotFooter("Hello", o);
    expect(await withBotFooter(once, o)).toBe(once);
  });
  test("a hand-written bot line, a second block, or another bot's block is refused", async () => {
    await expect(withBotFooter("Hi\n\n— Gmail Commander · bot:a1b2c3d4", o)).rejects.toThrow(FooterError);
    await expect(withBotFooter("Hi\n\n------\nvia Claude Code | x\nmore", o)).rejects.toThrow(FooterError);
    await expect(
      withBotFooter("Hi\n\n------\nvia Claude Code | Other · bot:11111111 | 2026-12-03 13:29 PCT", o),
    ).rejects.toThrow(FooterError);
    expect(ownTextProblem("plain")).toBeNull();
  });
  test("the name is escaped in HTML and a bad name is refused", async () => {
    expect(await withBotFooter("x", { ...o, name: "A&B" })).toContain("A&amp;B · bot:");
    await expect(withBotFooter("x", { ...o, name: "a | b" })).rejects.toThrow(FooterError);
  });
  test("the block fits in BOT_FOOTER_RESERVE even for the longest name and a long zone name", async () => {
    const text = "x".repeat(100);
    const out = await withBotFooter(text, { ...o, html: false, name: "N".repeat(48), now: new Date("2026-12-03T20:29:00Z") });
    expect(out.length - text.length).toBeLessThanOrEqual(BOT_FOOTER_RESERVE);
  });
  test("chunks leave room for the footer, so a stamped chunk stays within Telegram's 4,096", async () => {
    const paragraphs = Array.from({ length: 40 }, (_, i) => `${i} ${"word ".repeat(60)}`).join("\n\n");
    for (const chunk of chunkTelegramHtml(paragraphs, 4096)) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      expect((await withBotFooter(chunk, o)).length).toBeLessThanOrEqual(4096);
    }
  });
  test("MarkdownV2: the footer is escaped, applying it twice changes nothing, a hand-written bot line is still refused", async () => {
    const md = { ...o, html: false, markdownV2: true };
    const once = await withBotFooter("Hello", md);
    expect(once).toContain("\\-\\-\\-\\-\\-\\-\nvia Claude Code \\| Gmail Commander · bot:");
    expect(once).not.toMatch(/(^|[^\\])[|.-]/);
    expect(await withBotFooter(once, md)).toBe(once);
    await expect(withBotFooter("Hi\n\n— Gmail Commander · bot:a1b2c3d4", md)).rejects.toThrow(FooterError);
  });
});
