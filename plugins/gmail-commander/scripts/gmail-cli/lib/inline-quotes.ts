/**
 * Inline verbatim quotations: `<q>"exact words"</q>` in a draft body.
 *
 * THE CONVENTION (2026-12-03). Every verbatim quotation of a person's or a document's exact words is
 * italic in the html part, inline as well as in a `>` block. A `>` block is already a quotation by
 * its marker. An inline quotation is marked by wrapping it, quote marks included, in HTML's own
 * inline-quotation element: `#12 says <q>"It needs her yes"</q>`. The html part renders
 * `#12 says "<i>It needs her yes</i>"`; the plain part reads `#12 says "It needs her yes"`. The marker
 * itself never reaches either part.
 *
 * WHY AN EXPLICIT MARKER, NOT "ANY QUOTED SPAN". Quote marks mean many things besides a verbatim
 * quotation: scare quotes, a term being named, a string value, a title, inches. Italicising every
 * `"…"` would misfire on all of them, and a guess cannot be verified. `<q>` is the element HTML
 * defines for exactly this ("an inline quotation"), so it reads as what it means; ordinary prose
 * never contains a literal `<q>…</q>` pair, and a code span (`` `<q>` ``) is exempt, so writing about
 * the element itself is safe. Because the builder knows which spans were marked, the read-back can
 * prove each one arrived inside `<i>`.
 *
 * RULES, all enforced by `splitInlineQuotes` (it throws; the draft builder runs it before any token
 * or network call):
 *   - the span inside `<q>…</q>` starts and ends with a matching pair of quote marks: "…", “…”, '…',
 *     ‘…’ or «…», so the plain part still shows it is a quotation;
 *   - a quotation stays on one line and does not nest;
 *   - every `<q>` and `</q>` outside a code span belongs to such a pair; a stray one is refused,
 *     because it would otherwise reach the reader as literal text (a ``` fence is not a code span
 *     here: the draft builder has no fence handling, so a `<q>` in one is refused too).
 *
 * KNOWN LIMIT: the renderers split the text at each quotation, so Markdown emphasis or a named link
 * that opens on one side of a marker and closes on the other is not recognised and shows its
 * asterisks or brackets. Keep emphasis inside the quotation or outside it.
 *
 * Shared by `scripts/gmail-draft.ts` (the canonical draft builder) and this CLI's `gmail draft`.
 * Imports nothing, so gmail-draft.ts can still run with bare `bun` where the CLI's node_modules
 * are missing.
 */

/** A marker tag, either half. Case-insensitive, so `<Q>` can never slip through as literal text. */
export const INLINE_QUOTE_MARKER = /<\/?q>/gi;
/** The marker as it would appear after html escaping, for leak checks on a rendered part. */
export const ESCAPED_INLINE_QUOTE_MARKER = /&lt;\/?q&gt;/gi;

/** Opening quote mark → the closing mark it requires. */
const QUOTE_MARK_PAIRS: Readonly<Record<string, string>> = {
  '"': '"',
  "“": "”",
  "'": "'",
  "‘": "’",
  "«": "»",
};

const CODE_SPAN = /`[^`\n]+`/g;

export type InlineSegment =
  | { kind: "text"; text: string }
  | { kind: "quote"; open: string; words: string; close: string };

const snippet = (s: string): string => (s.length > 60 ? `${s.slice(0, 60)}…` : s);

/**
 * Split text into ordinary stretches and marked quotations. Text with no marker comes back as one
 * text segment, unchanged. Throws `inline quotation: …` on a stray marker, a quotation that spans a
 * line, or one without its quote marks.
 */
export function splitInlineQuotes(text: string): InlineSegment[] {
  const codeRanges = [...text.matchAll(CODE_SPAN)].map((m) => [m.index, m.index + m[0].length] as const);
  const inCode = (i: number): boolean => codeRanges.some(([s, e]) => i >= s && i < e);
  const markers = [...text.matchAll(INLINE_QUOTE_MARKER)].filter((m) => !inCode(m.index));
  if (markers.length === 0) return [{ kind: "text", text }];

  const segments: InlineSegment[] = [];
  let last = 0;
  for (let k = 0; k < markers.length; k += 2) {
    const open = markers[k]!;
    const close = markers[k + 1];
    if (open[0].startsWith("</") || close === undefined || !close[0].startsWith("</")) {
      const stray = open[0].startsWith("</") ? open : (close ?? open);
      throw new Error(
        `inline quotation: stray ${stray[0]} near "${snippet(text.slice(Math.max(0, stray.index - 20), stray.index + 40))}" ` +
          `(write <q>"exact words"</q>, one pair per quotation, no nesting)`,
      );
    }
    const inner = text.slice(open.index + open[0].length, close.index);
    if (inner.includes("\n")) throw new Error(`inline quotation: <q>${snippet(inner)}</q> spans a line break; keep a quotation on one line`);
    const openMark = inner[0] ?? "";
    const closeMark = QUOTE_MARK_PAIRS[openMark];
    if (closeMark === undefined || inner.length < 3 || !inner.endsWith(closeMark) || inner.slice(1, -1).trim() === "") {
      throw new Error(
        `inline quotation: <q>${snippet(inner)}</q> must start and end with its quote marks, like <q>"exact words"</q> ` +
          `or <q>“exact words”</q>, so the plain part still shows it is a quotation`,
      );
    }
    if (open.index > last) segments.push({ kind: "text", text: text.slice(last, open.index) });
    segments.push({ kind: "quote", open: openMark, words: inner.slice(1, -1), close: closeMark });
    last = close.index + close[0].length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

/** Count marker tags left in text segments (only ever inside code spans, since a stray one throws). */
export function literalInlineQuoteMarkers(segments: InlineSegment[]): number {
  return segments.reduce((n, s) => n + (s.kind === "text" ? (s.text.match(INLINE_QUOTE_MARKER) ?? []).length : 0), 0);
}
