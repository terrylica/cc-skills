/**
 * Which lines of a draft body are list items: the ONE rule, shared by the block splitter and the
 * pre-upload check in `gmail-draft.ts`. No imports, so the draft builder still runs with bare `bun`.
 *
 * WHY THIS EXISTS (2026-12-25). A single pattern used to decide line by line, and it took any one to
 * three letters followed by "." or ")" for a marker. "Dr. Example," became a one-item list, so the
 * recipient saw a bullet in front of a greeting; "OK. We agree" and a wrapped line that happened to
 * begin "No. 5" or "12. Then" did the same. One line cannot tell a marker from the end of a sentence,
 * so the rule now asks for EVIDENCE:
 *
 *   - `-`, `*`, `+` or `•` and a space is explicit: always an item, even alone.
 *   - A number or letter is a marker only as part of a SEQUENCE of at least two: `1. 2.`, `a. b.`,
 *     `i. ii.` (Roman numerals), in one letter case. Wrapped lines, bullets and a nested sequence may
 *     stand between, and a sequence may continue over blank lines while each next paragraph opens with
 *     a marker or is indented under its item.
 *       · The sequence must be laid out as a list: it starts at its first value (1, a, i), or opens the
 *         paragraph, or follows a line that ends in ":". Two wrapped lines that happen to begin "12." and
 *         "13." in mid-sentence are not a list.
 *       · A CAPITAL letter and a full stop may be a person's initial ("J. Example", "K. Sample"), so such a
 *         sequence opens the paragraph at A or I or where an earlier list stopped, or follows a ":". A
 *         paragraph whose first line is an initial, a name and a comma ("A. Example,") is a salutation, unless it follows a ":".
 *       · Repeated `1.` is Markdown's lazy numbering and counts as a sequence.
 *       · Numbers with gaps (`1. 3.`, answers by number) count inside one paragraph when they
 *         open it or follow a ":", and so do letters (`a) c)`), which open it only with a bracket.
 *         With blank lines between they stay paragraphs that show their numbers.
 *   - A number directly after bullets that equals its place in the list ("- first", "2. second") counts.
 *   - Everything else, a lone "1." included, is prose and keeps its text exactly.
 *
 * There is deliberately no list of titles or abbreviations here: a word is never evidence.
 *
 * What the text alone cannot settle is decided for the common reading: "Steps", "1. …", "2. …" on three
 * lines is a list, so a sentence wrapped at "on May", "1. Then … on May", "2. Both …" is read as one too.
 */

const BULLET_MARKER = /^\s{0,3}[-*+\u2022]\s+/;
const ORDERED_MARKER = /^\s{0,3}(\d{1,2}|[a-z]+)[.)]\s+/i;

/**
 * A quotation line: Markdown's `> ` marker (up to three spaces of indent; the space after `>` is optional).
 * A block is a quotation only when EVERY line carries it, and a quotation never holds a list.
 */
export const QUOTE_LINE_PATTERN = /^\s{0,3}>\s?/;
export const isQuoteBlock = (lines: string[]): boolean => lines.every((l) => QUOTE_LINE_PATTERN.test(l));

/** The body's blank-line-separated blocks, each as its non-empty lines. */
export const bodyBlockLines = (md: string): string[][] =>
  md
    .replaceAll("\r\n", "\n")
    .split(/\n{2,}/)
    .map((raw) => raw.split("\n").filter((l) => l.trim().length > 0))
    .filter((lines) => lines.length > 0);

const ROMAN_DIGITS: ReadonlyArray<readonly [number, string]> = [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
const toRoman = (n: number): string => {
  let out = "";
  let rest = n;
  for (const [value, digits] of ROMAN_DIGITS) {
    while (rest >= value) {
      out += digits;
      rest -= value;
    }
  }
  return out;
};
/** i to xxxix: far past any list in an email, and only canonical spellings. */
const ROMAN_VALUES = new Map(Array.from({ length: 39 }, (_, i) => [toRoman(i + 1), i + 1] as const));

type Style = "number" | "letter" | "LETTER" | "roman" | "ROMAN";
interface Reading {
  style: Style;
  value: number;
}

/** Every way a line's ordered marker can be read: "i." is both the ninth letter and Roman one. */
function readingsOf(line: string): Reading[] {
  const token = ORDERED_MARKER.exec(line)?.[1];
  if (token === undefined) return [];
  if (/^\d/.test(token)) return [{ style: "number", value: Number(token) }];
  const lower = token.toLowerCase();
  const upper = token === token.toUpperCase();
  if (!upper && token !== lower) return []; // "Dr", "Vi": neither one case nor the other
  const readings: Reading[] = [];
  if (lower.length === 1) readings.push({ style: upper ? "LETTER" : "letter", value: lower.charCodeAt(0) - 96 });
  const roman = ROMAN_VALUES.get(lower);
  if (roman !== undefined) readings.push({ style: upper ? "ROMAN" : "roman", value: roman });
  return readings;
}

/** "A. Example,": an initial, one or two capitalised words and a comma, alone on a paragraph's first line. */
const INITIAL_SALUTATION = /^\s{0,3}[A-Z]\.\s+\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?,\s*$/u;

/** The line before this one, over a blank line too, ends in ":". Someone else's quoted ":" introduces nothing. */
const followsColon = (blocks: string[][], b: number, l: number): boolean =>
  l > 0 ? /:\s*$/.test(blocks[b]![l - 1]!) : b > 0 && !isQuoteBlock(blocks[b - 1]!) && /:\s*$/.test(blocks[b - 1]!.at(-1)!);
/** The block opens with a salutation; after a ":" the same shape is the first item of a list. */
const isSalutation = (blocks: string[][], b: number): boolean => INITIAL_SALUTATION.test(blocks[b]![0]!) && !followsColon(blocks, b, 0);

interface Run {
  style: Style;
  first: number;
  last: number;
  /** Indent of the latest item, so a nested marker does not take the next item of the list around it. */
  indent: number;
  /** Every marker so far is one capital letter and a full stop, as initials are. */
  initials: boolean;
  lines: Array<readonly [block: number, line: number]>;
}

/** For each block of `bodyBlockLines`, which of its lines start a list item. */
export function listItemFlags(blocks: string[][]): boolean[][] {
  const flags = blocks.map((lines) => (isQuoteBlock(lines) ? lines.map(() => false) : lines.map((l) => BULLET_MARKER.test(l))));
  let open: Run[] = [];
  const lastAccepted = new Map<Style, number>();
  /** A salutation's initial is never a marker. */
  const readingsAt = (b: number, l: number): Reading[] => (l === 0 && isSalutation(blocks, b) ? [] : readingsOf(blocks[b]![l]!));

  const accepted = (run: Run): boolean => {
    if (run.lines.length < 2) return false;
    const [b, l] = run.lines[0]!;
    if (followsColon(blocks, b, l)) return true;
    if (run.initials) return l === 0 && (run.first === 1 || lastAccepted.get(run.style) === run.first - 1);
    return run.first === 1 || l === 0;
  };
  const closeAll = (): void => {
    for (const run of open.filter(accepted)) {
      lastAccepted.set(run.style, run.last);
      for (const [b, l] of run.lines) flags[b]![l] = true;
    }
    open = [];
  };

  blocks.forEach((lines, b) => {
    const quote = isQuoteBlock(lines);
    const first = lines[0]!;
    if (quote || isSalutation(blocks, b) || !(BULLET_MARKER.test(first) || readingsAt(b, 0).length > 0 || /^\s{2,}/.test(first))) closeAll();
    if (quote) return;
    lines.forEach((line, l) => {
      const indent = line.search(/\S/);
      const initial = /^\s*[A-Z]\./.test(line);
      for (const { style, value } of readingsAt(b, l)) {
        // The latest sequence this value continues at the same depth.
        const run = open.findLast((r) => r.style === style && (r.last === value - 1 || (style === "number" && value === 1 && r.last === 1)) && Math.abs(r.indent - indent) < 2);
        if (run) {
          run.last = value;
          run.indent = indent;
          run.initials &&= initial;
          run.lines.push([b, l]);
        } else open.push({ style, first: value, last: value, indent, initials: initial, lines: [[b, l]] });
      }
    });
  });
  closeAll();

  blocks.forEach((lines, b) => {
    if (isQuoteBlock(lines)) return;
    const row = flags[b]!;
    // Gaps, where the paragraph itself is laid out as a list.
    for (const style of ["number", "letter", "LETTER"] as const) {
      const marked = lines.flatMap((_, l) => readingsAt(b, l).filter((r) => r.style === style).map((r) => ({ l, value: r.value })));
      if (marked.length < 2 || !marked.every((m, i) => i === 0 || m.value > marked[i - 1]!.value)) continue;
      const start = marked[0]!.l;
      const opens = start === 0 && (style === "number" || marked.every((m) => /^\s*[a-z]\)/i.test(lines[m.l]!)));
      if (opens || followsColon(blocks, b, start)) for (const m of marked) row[m.l] = true;
    }
    // A number that is its own place in a list already under way.
    let items = 0;
    lines.forEach((line, l) => {
      if (!row[l] && items > 0 && readingsOf(line).some((r) => r.style === "number" && r.value === items + 1)) row[l] = true;
      if (row[l]) items++;
    });
  });
  return flags;
}

/** The body's list items as written, each with its wrapped lines. */
export function writtenListItems(md: string): string[] {
  const blocks = bodyBlockLines(md);
  const flags = listItemFlags(blocks);
  const items: string[] = [];
  blocks.forEach((lines, b) => {
    let inItem = false;
    lines.forEach((line, l) => {
      if (flags[b]![l]) {
        items.push(line.trim());
        inItem = true;
      } else if (inItem) items[items.length - 1] += ` ${line.trim()}`;
    });
  });
  return items;
}

/** Words that open a letter. Used only by the CHECK below, never to decide what a list is. */
const GREETING_OR_TITLE =
  /^[*_`]*(?:dr|mr|mrs|ms|mx|prof|sir|madam|dear|hi|hello|hey|greetings|good (?:morning|afternoon|evening|day)|thanks|thank you)\b/i;

const opensLikeAGreeting = (text: string): boolean => GREETING_OR_TITLE.test(text) || INITIAL_SALUTATION.test(text);

const clip = (s: string): string => JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}…` : s);

/** Letters and digits only: markup that renders away and spacing cannot make two equal texts differ. */
const lettersOf = (s: string): string => s.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");

type Render = (text: string) => string;

/**
 * The reader's text of every source paragraph that opens with a greeting or title, up to the list that
 * may follow it. The first line is always taken, even if the rule above called it an item: that is the
 * mistake this has to notice.
 */
function greetingParagraphs(md: string, visibleText: Render, renderInline: Render): string[] {
  const blocks = bodyBlockLines(md);
  const flags = listItemFlags(blocks);
  // "**A. Example,**" too: a line that opens with emphasis cannot be a list marker.
  const initialed = (b: number): boolean => {
    const first = blocks[b]![0]!;
    return isSalutation(blocks, b) || (/^\s{0,3}[*_]+[A-Z]/.test(first) && INITIAL_SALUTATION.test(first.replaceAll(/[*_`]/g, "")) && !followsColon(blocks, b, 0));
  };
  return blocks
    .map((lines, b) => (isQuoteBlock(lines) ? [] : lines.slice(0, (flags[b]!.indexOf(true, 1) + 1 || lines.length + 1) - 1)))
    .map((lines, b) => ({ initialed: lines.length > 0 && initialed(b), text: visibleText(renderInline(lines.join(" ").replaceAll(/\s+/g, " ").trim())) }))
    .filter(({ initialed, text }) => initialed || GREETING_OR_TITLE.test(text))
    .map(({ text }) => text);
}

/** The reader's text of each element. An `<li>` may leave out its end tag, as html allows; comments show nothing. */
const itemTexts = (html: string, tag: "p" | "li", visibleText: Render): string[] => {
  const end = tag === "li" ? "(?=</li>|<li\\b|</?[uo]l\\b|$)" : "</p>";
  const shown = html.replaceAll(/<!--[\s\S]*?-->/g, "");
  return [...shown.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)${end}`, "gi"))].map((m) => visibleText(m[1] ?? ""));
};

/** A written item's words, without its bullet, and without its number or letter too. */
const writtenTexts = (md: string, visibleText: Render, renderInline: Render): Array<{ kept: string; bare: string }> =>
  writtenListItems(md).map((item) => {
    const unbulleted = item.replace(BULLET_MARKER, "");
    const words = (s: string): string => lettersOf(visibleText(renderInline(s)));
    return { kept: words(unbulleted), bare: words(unbulleted === item ? item.replace(ORDERED_MARKER, "") : unbulleted) };
  });

const GREETING_FIX = "Put the greeting on its own line with a blank line before and after it.";

/**
 * The check for an AUTHORED html part (--html). Its layout is the author's, so only the one thing no
 * layout wants is refused: a greeting paragraph of the body shown as a list item.
 */
export function findBulletedGreetings(html: string, md: string, visibleText: Render, renderInline: Render): string[] {
  const greetings = greetingParagraphs(md, visibleText, renderInline).map(lettersOf);
  const written = new Set(writtenTexts(md, visibleText, renderInline).flatMap((w) => [w.kept, w.bare]));
  return itemTexts(html, "li", visibleText)
    .filter((text) => opensLikeAGreeting(text) && !written.has(lettersOf(text)) && greetings.some((g) => g.startsWith(lettersOf(text))))
    .map((text) => `a greeting is a list item: ${clip(text)}. Make it a paragraph, outside the <ul> or <ol>.`);
}

/**
 * Read the FINISHED html against the source, before upload: the same list items, in number, words
 * and order, and every source paragraph that opens with a greeting or title arrives as a `<p>` with
 * the same words. `visibleText` turns html into what the reader sees; `renderInline` turns a stretch of
 * source text into html. One line per problem, each saying what to change.
 */
export function findListProblems(html: string, md: string, visibleText: Render, renderInline: Render): string[] {
  const problems: string[] = [];

  const rendered = itemTexts(html, "li", visibleText);
  const written = writtenListItems(md);
  const expected = writtenTexts(md, visibleText, renderInline);
  const differs = rendered.findIndex((text, i) => ![expected[i]?.kept, expected[i]?.bare].includes(lettersOf(text)));
  if (rendered.length !== written.length || differs >= 0) {
    problems.push(
      `the html has ${rendered.length} list item(s) and the body has ${written.length}. ` +
        `In the html: ${rendered.map(clip).join(", ") || "none"}. In the body: ${written.map(clip).join(", ") || "none"}. ` +
        `Write each list item on its own line starting "- ", or number them 1., 2., 3., and put a blank line before the paragraph after a list.`,
    );
  }

  const paragraphs = itemTexts(html, "p", visibleText).map(lettersOf);
  const missing = greetingParagraphs(md, visibleText, renderInline).filter((text) => {
    const at = paragraphs.indexOf(lettersOf(text));
    if (at >= 0) paragraphs.splice(at, 1);
    return at < 0;
  });
  if (missing.length > 0) {
    problems.push(
      `${missing.length} paragraph(s) of the body open with a greeting or title but did not arrive as a paragraph: ${missing.map(clip).join(", ")}. ` +
        GREETING_FIX,
    );
  }
  return problems;
}
