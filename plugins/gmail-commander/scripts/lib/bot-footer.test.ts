import { describe, expect, test } from "bun:test";
import { BOT_FOOTER_RESERVE, botId8, FooterError, ownTextProblem, withBotFooter } from "./bot-footer.ts";
import { chunkTelegramHtml, TELEGRAM_TEXT_LIMIT } from "./telegram-chunk.ts";

const TOKEN = "123456789:AAAA-test";
const o = { token: TOKEN, name: "Gmail Commander", html: true };

describe("the bot footer is one italic line with the bot in it", () => {
  test("exact form, once, right after the text: no rule, no blank line, no time", async () => {
    const id = await botId8(TOKEN);
    const out = await withBotFooter("Hello", { ...o });
    expect(out).toBe(`Hello\n<i>via Gmail Commander · bot:${id}</i>`);
    expect(out).not.toContain("------");
    expect(out).not.toContain("Claude Code");
    expect(out.split("\n").length).toBe(2);
  });
  test("applying it twice changes nothing", async () => {
    const once = await withBotFooter("Hello", o);
    expect(await withBotFooter(once, o)).toBe(once);
  });
  test("a hand-written bot line, the old block, or another bot's line is refused", async () => {
    await expect(withBotFooter("Hi\n\n— Gmail Commander · bot:a1b2c3d4", o)).rejects.toThrow(FooterError);
    await expect(withBotFooter("Hi\n\n------\nvia Claude Code | x\nmore", o)).rejects.toThrow(FooterError);
    await expect(withBotFooter("Hi\n<i>via Other · bot:11111111</i>", o)).rejects.toThrow(FooterError);
    expect(ownTextProblem("plain")).toBeNull();
  });
  test("the name is escaped in HTML and a bad name is refused", async () => {
    expect(await withBotFooter("x", { ...o, name: "A&B" })).toContain("A&amp;B · bot:");
    await expect(withBotFooter("x", { ...o, name: "a\nb" })).rejects.toThrow(FooterError);
  });
  test("the line fits in BOT_FOOTER_RESERVE even for the longest name", async () => {
    const text = "x".repeat(100);
    const out = await withBotFooter(text, { ...o, html: false, name: "N".repeat(48) });
    expect(out.length - text.length).toBeLessThanOrEqual(BOT_FOOTER_RESERVE);
  });
  test("chunks leave room for the footer, so a stamped chunk stays within Telegram's 4,096", async () => {
    const paragraphs = Array.from({ length: 40 }, (_, i) => `${i} ${"word ".repeat(60)}`).join("\n\n");
    for (const chunk of chunkTelegramHtml(paragraphs, 4096)) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      expect((await withBotFooter(chunk, o)).length).toBeLessThanOrEqual(4096);
    }
  });
  test("MarkdownV2: the line is escaped inside _…_, applying it twice changes nothing, a hand-written bot line is still refused", async () => {
    const md = { ...o, html: false, markdownV2: true };
    const once = await withBotFooter("Hello", md);
    expect(once).toMatch(/\n_via Gmail Commander · bot:[0-9a-f]{8}_$/);
    expect(await withBotFooter(once, md)).toBe(once);
    await expect(withBotFooter("Hi\n\n— Gmail Commander · bot:a1b2c3d4", md)).rejects.toThrow(FooterError);
  });
  test("MarkdownV2: a name with an underscore is escaped, and applying it twice still changes nothing", async () => {
    const md = { ...o, html: false, markdownV2: true, name: "mail_bot" };
    const once = await withBotFooter("Hello", md);
    expect(once).toMatch(/\n_via mail\\_bot · bot:[0-9a-f]{8}_$/);
    expect(await withBotFooter(once, md)).toBe(once);
  });
});
