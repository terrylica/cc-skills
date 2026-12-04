/**
 * Inline verbatim quotations `<q>"…"</q>`: the shared splitter and the CLI's two bodies.
 *
 * Run: bun test plugins/gmail-commander/scripts/gmail-cli/lib/inline-quotes.test.ts
 */
import { describe, expect, test } from "bun:test";
import { literalInlineQuoteMarkers, splitInlineQuotes } from "./inline-quotes.ts";
import { renderDraftBodies } from "./gmail-drafts.ts";

describe("splitInlineQuotes: only a marked span is a quotation", () => {
  test("text without a marker comes back as one unchanged segment, ordinary quote marks included", () => {
    const prose = 'Set "retries" to 3, the so-called "safe" value, on a 12" board.';
    expect(splitInlineQuotes(prose)).toEqual([{ kind: "text", text: prose }]);
  });

  test("a marked span becomes a quote segment with its marks and words apart", () => {
    expect(splitInlineQuotes('The handbook says <q>"Every release needs two reviewers"</q>, so we wait.')).toEqual([
      { kind: "text", text: "The handbook says " },
      { kind: "quote", open: '"', words: "Every release needs two reviewers", close: '"' },
      { kind: "text", text: ", so we wait." },
    ]);
  });

  test("curly, single and guillemet marks are accepted, each with its own closing mark", () => {
    const pairs: Array<[string, string]> = [["“", "”"], ["'", "'"], ["‘", "’"], ["«", "»"]];
    for (const [open, close] of pairs) {
      expect(splitInlineQuotes(`<q>${open}ship it${close}</q>`)).toEqual([{ kind: "quote", open, words: "ship it", close }]);
    }
  });

  test("two quotations in one sentence are both found", () => {
    const segs = splitInlineQuotes('One wrote <q>"yes"</q> and the other <q>“not yet”</q>.');
    expect(segs.filter((s) => s.kind === "quote")).toHaveLength(2);
  });

  test("a marker inside a code span is literal text and is counted as such", () => {
    const text = "The element is `<q>` and its end tag `</q>`.";
    const segs = splitInlineQuotes(text);
    expect(segs).toEqual([{ kind: "text", text }]);
    expect(literalInlineQuoteMarkers(segs)).toBe(2);
  });

  test("a stray, unclosed, reversed or nested marker is refused rather than shown to the reader", () => {
    expect(() => splitInlineQuotes('He said <q>"yes"')).toThrow(/stray <q>/);
    expect(() => splitInlineQuotes('He said "yes"</q>')).toThrow(/stray <\/q>/);
    expect(() => splitInlineQuotes('<q>"a <q>"b"</q>"</q>')).toThrow(/stray/);
    expect(() => splitInlineQuotes('<Q>"upper case is a marker too"')).toThrow(/stray <Q>/);
  });

  test("a quotation without its quote marks, with mismatched marks, or empty is refused", () => {
    expect(() => splitInlineQuotes("<q>no marks</q>")).toThrow(/must start and end with its quote marks/);
    expect(() => splitInlineQuotes('<q>"half open</q>')).toThrow(/quote marks/);
    expect(() => splitInlineQuotes('<q>“straight close"</q>')).toThrow(/quote marks/);
    expect(() => splitInlineQuotes('<q>" "</q>')).toThrow(/quote marks/);
  });

  test("a quotation spanning a line break is refused", () => {
    expect(() => splitInlineQuotes('<q>"first line\nsecond line"</q>')).toThrow(/spans a line break/);
  });
});

describe("gmail draft (CLI): the inline quotation is italic in html, the marker in neither part", () => {
  const body = 'The handbook says <q>"Every release needs two reviewers"</q>.\nSecond line & more.';

  test("html wraps the words in <i> with the marks upright; plain keeps the marks; no marker anywhere", () => {
    const { plain, html } = renderDraftBodies(body);
    expect(html).toContain("The handbook says &quot;<i>Every release needs two reviewers</i>&quot;.<br>\nSecond line &amp; more.");
    expect(plain).toBe('The handbook says "Every release needs two reviewers".\nSecond line & more.');
    for (const part of [plain, html]) {
      expect(part).not.toMatch(/<\/?q>/i);
      expect(part).not.toMatch(/&lt;\/?q&gt;/i);
    }
  });

  test("a body with no marker renders exactly as before", () => {
    const { plain, html } = renderDraftBodies('Plain "quoted" words.\nLine two.');
    expect(plain).toBe('Plain "quoted" words.\nLine two.');
    expect(html).toContain("Plain &quot;quoted&quot; words.<br>\nLine two.");
    expect(html).not.toContain("<i>");
  });

  test("a stray marker is refused before anything is built", () => {
    expect(() => renderDraftBodies('Oops <q>"unclosed')).toThrow(/stray <q>/);
  });
});
