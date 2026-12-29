/**
 * A greeting never gets a bullet (2026-12-25). A line opening "Dr." or "OK." was read as a list marker,
 * so ordinary paragraphs arrived as one-item lists. Every test goes through the draft builder's own
 * functions, offline. Names are made up.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyBlockLines, findListProblems, writtenListItems } from "./body-lists.ts";
import { blocksToHtml, blocksToPlainText, escapeAndLinkify, loadDraftParts, splitBodyIntoBlocks, visibleTextOfHtml } from "./gmail-draft.ts";

/** The one folder of this file. It goes when the tests end, also when one fails. */
const root = mkdtempSync(join(tmpdir(), "body-lists-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const html = (md: string): string => blocksToHtml(splitBodyIntoBlocks(md));
const plain = (md: string): string => blocksToPlainText(splitBodyIntoBlocks(md));
const wrap = (inner: string): string => `<div dir="ltr">\n${inner}\n</div>`;
const items = (md: string): number => html(md).match(/<li\b/g)?.length ?? 0;
const problems = (rendered: string, md: string): string[] => findListProblems(rendered, md, visibleTextOfHtml, escapeAndLinkify);

/** Every one- and two-letter word, and three-letter ones across the alphabet, in the three usual cases. */
const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];
const SHORT_WORDS = [
  ...LETTERS,
  ...LETTERS.flatMap((a) => LETTERS.map((b) => a + b)),
  ...LETTERS.flatMap((a) => [..."aeioulrstv"].flatMap((b) => [..."cdegimrstvx"].map((c) => a + b + c))),
].flatMap((w) => [...new Set([w, w[0]!.toUpperCase() + w.slice(1), w.toUpperCase()])]);

describe("an ordinary paragraph is never a list", () => {
  test("a greeting that opens with a title is a paragraph", () => {
    for (const title of ["Dr.", "Mr.", "Mrs.", "Ms.", "Mx.", "Prof.", "St.", "Sr."]) {
      expect(html(`${title} Example,\n\nThank you for the note.`)).toBe(wrap(`<p>${title} Example,</p>\n<p>Thank you for the note.</p>`));
    }
  });

  test("a one-word sentence or an abbreviation at the start of a line is a paragraph", () => {
    for (const s of ["OK. We agree.", "Yes. That works.", "No. 5 is the one.", "Re. the plan", "vs. last year", "etc. and so on", "Hm) odd", "I. Example wrote it."]) {
      expect(html(s)).toBe(wrap(`<p>${s}</p>`));
    }
  });

  test("a lone number is a paragraph and keeps its number", () => {
    for (const s of ["1. only one point", "2026. That was the year.", "12. is the rank we hold", "3) as agreed", "7. July works for us"]) {
      expect(html(s)).toBe(wrap(`<p>${s}</p>`));
      expect(plain(s)).toBe(`${s}\n`);
    }
  });

  test("a wrapped line that happens to begin like a marker reflows, in both parts", () => {
    const md = "We spoke with\nDr. Example and then with\nMs. Sample about page\n12. Then we stopped.";
    const flat = "We spoke with Dr. Example and then with Ms. Sample about page 12. Then we stopped.";
    expect(html(md)).toBe(wrap(`<p>${flat}</p>`));
    expect(plain(md)).toBe(`${flat}\n`);
  });

  test("a list of people's initials is not a lettered list", () => {
    for (const md of ["J. Example\nK. Sample", "I. Example\nJ. Sample", "A. Example\nM. Sample", "We spoke to\nA. Example on Monday\nand then to\nB. Sample on Tuesday.", "A. Example,\nB. Sample and I will join."]) expect(items(md)).toBe(0);
  });

  test("PROPERTY: no short word with a full stop or bracket makes a list, at a paragraph's start or on a wrapped line", () => {
    expect(SHORT_WORDS.length).toBeGreaterThan(5000);
    const failed = SHORT_WORDS.flatMap((w) =>
      [`${w}. Example, thank you.`, `${w}) Example, thank you.`, `We wrote to\n${w}. Example today.`].filter((md) => {
        const flat = md.replace("\n", " ");
        return html(md) !== wrap(`<p>${flat}</p>`) || plain(md) !== `${flat}\n`;
      }),
    );
    expect(failed).toEqual([]);
  });

  test("wrapped lines with consecutive numbers in mid-sentence are not a list", () => {
    expect(items("We were scheduled for room\n12. Then they moved us to room\n13. We waited there.")).toBe(0);
    expect(items("See page\nc. and page\nd. of the draft")).toBe(0);
  });

  test("a colon inside a quotation introduces no list", () => {
    expect(items("> The form asks for your name:\n\nA. Example,\nB. Sample and I can help.")).toBe(0);
  });

  test("a salutation with an initial does not carry on the lettered list before it", () => {
    expect(html("A. Confirm\nB. Send\n\n  J. Example,\nC. Sample asked me to write.")).toContain("<p>J. Example, C. Sample asked me to write.</p>");
    expect(html("A. Confirm\nB. Send\n\nC. Example,\nD. Sample asked me to write.")).toContain("<p>C. Example, D. Sample asked me to write.</p>");
  });

  test("PROPERTY: two such lines in one paragraph are a list only when they are in sequence", () => {
    const sequences = new Set([...LETTERS.slice(1).map((b, i) => `${LETTERS[i]} ${b}`), "i ii", "iv v", "v vi"]);
    const words = [...LETTERS, "ii", "iv", "vi", "mr", "dr", "ms", "no", "ok", "st", "re"];
    const listed = words.flatMap((a) => words.filter((b) => items(`${a}. one\n${b}. two`) > 0).map((b) => `${a} ${b}`));
    expect(new Set(listed)).toEqual(sequences);
    const capitals = words.flatMap((a) => words.filter((b) => items(`${a.toUpperCase()}. One\n${b.toUpperCase()}. Two`) > 0).map((b) => `${a} ${b}`));
    expect(new Set(capitals)).toEqual(new Set(["a b", "i ii", "iv v", "v vi"]));
  });

  test("PROPERTY: every lone number from 0 to 2100 stays prose", () => {
    const failed = Array.from({ length: 2101 }, (_, n) => n).filter((n) => items(`${n}. Then we stopped.`) + items(`It was\n${n}. Then we stopped.`) > 0);
    expect(failed).toEqual([]);
  });
});

describe("real lists still render", () => {
  test("a lettered list keeps its letters and shows no bullet beside them", () => {
    expect(html("Choices:\na. wait\nb. go")).toBe(wrap('<p>Choices:</p>\n<ul>\n<li style="list-style-type:none">a. wait</li>\n<li style="list-style-type:none">b. go</li>\n</ul>'));
    expect(plain("Choices:\na. wait\nb. go")).toBe("Choices:\na. wait\nb. go\n");
  });

  test("Roman numerals run past three letters", () => {
    expect(items(["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"].map((n) => `${n}. point`).join("\n"))).toBe(9);
  });

  test("a sequence may start part-way when it is laid out as a list", () => {
    for (const md of ["Choices:\nb) Retry\nc) Cancel", "iv. Verify\nv. Restart", "IV. Verify\nV. Restart", "C) Retry\nD) Cancel", "a) yes\nc) no", "A) Acme,\nC) Contoso", "A) Acme,\nB) Contoso", "Regions:\n\nA. North,\nC. South", "Options:\na. Retry\nc. Switch", "Left:\n4. one\n5. two", "Attending:\nJ. Example\nK. Sample"]) expect(items(md)).toBe(2);
  });

  test("a nested sequence does not end the one around it", () => {
    expect(items("a. Prepare\n   i. Check\n   ii. Verify\nb. Deploy")).toBe(4);
    expect(items("1. A\n   1. x\n   2. y\n2. B")).toBe(4);
    expect(items("1. Install:\n   2. Verify\n   3. Extract\n2. Run")).toBe(4);
    expect(splitBodyIntoBlocks("1. A\n   1. x\n2. B")).toEqual([{ kind: "list", leadIn: null, items: ["1. A 1. x", "2. B"] }]);
  });

  test("repeated 1. counts up, wherever it stands", () => {
    expect(items("Please check.\n1. DNS\n1. Keys")).toBe(2);
    expect(items("1. Prepare\n   1. Build\n   1. Test\n2. Publish")).toBe(4);
    expect(items("1. Retry\n\n1. Cancel")).toBe(2);
    expect(items("Remaining steps:\n\nC. Confirm\n\nD. Deploy")).toBe(2);
  });

  test("numbers with gaps and blank lines between stay paragraphs that show their numbers", () => {
    expect(html("1. yes\n\n3. no")).toBe(wrap("<p>1. yes</p>\n<p>3. no</p>"));
  });

  test("a lettered list may carry on after a paragraph", () => {
    expect(items("a. one\nb. two\n\nA note between.\n\nc. three\nd. four")).toBe(4);
  });

  test("a single explicit bullet is still a list, for each bullet character", () => {
    for (const b of ["-", "*", "+", "\u2022"]) expect(html(`${b} one thing`)).toBe(wrap("<ul>\n<li>one thing</li>\n</ul>"));
  });

  test("a numbered list with blank lines between its items keeps its numbers", () => {
    expect(html("1. one\n\n2. two\n\n   more on two\n\n3. three")).toBe(
      wrap('<ol>\n<li>one</li>\n</ol>\n<ol start="2">\n<li>two</li>\n</ol>\n<p>more on two</p>\n<ol start="3">\n<li>three</li>\n</ol>'),
    );
  });

  test("answers by number keep the numbers that were written", () => {
    expect(html("1. yes\n3. no\n4. later")).toBe(wrap('<ol>\n<li>yes</li>\n<li value="3">no</li>\n<li>later</li>\n</ol>'));
  });

  test("numbered points with bullets under them, wrapped lines included", () => {
    const [block] = splitBodyIntoBlocks("1. first\n- detail that\nwraps\n2. second");
    expect(block).toEqual({ kind: "list", leadIn: null, items: ["1. first", "- detail that wraps", "2. second"] });
  });

  test("a mixed body: greeting, prose, bullets, numbers, sign-off", () => {
    const md = "Dr. Example,\n\nOK. Two things:\n- Q1 first\n- (a) second\n\n1. do this\n2. then that\n\nThanks,\nMs. Sample";
    expect(html(md)).toBe(
      wrap(
        "<p>Dr. Example,</p>\n<p>OK. Two things:</p>\n<ul>\n<li>Q1 first</li>\n<li>(a) second</li>\n</ul>\n" +
          "<ol>\n<li>do this</li>\n<li>then that</li>\n</ol>\n<p>Thanks, Ms. Sample</p>",
      ),
    );
    expect(problems(html(md), md)).toEqual([]);
  });
});

describe("a quoted message", () => {
  test("a quotation that opens with a title, or holds a list, is one blockquote with no list in it", () => {
    for (const q of ["> Dr. Example,\n> OK. I agree.", "> 1. one\n> 2. two"]) {
      const out = html(`${q}\n\nMr. Sample is right.`);
      expect(out).toContain("<blockquote");
      expect(out).not.toContain("<li");
      expect(out).toContain("<p>Mr. Sample is right.</p>");
      expect(problems(out, `${q}\n\nMr. Sample is right.`)).toEqual([]);
    }
  });
});

describe("findListProblems: the finished html against the body", () => {
  const md = "Dr. Example,\n\n- one\n- two";
  test("the parts as built pass", () => {
    expect(problems(html(md), md)).toEqual([]);
  });

  test("the defect itself: a greeting rendered as a list item is refused twice over, saying what to change", () => {
    const bad = html(md).replace("<p>Dr. Example,</p>", "<ul>\n<li>Dr. Example,</li>\n</ul>");
    const found = problems(bad, md);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("the html has 3 list item(s) and the body has 2");
    expect(found[0]).toContain('starting "- "');
    expect(found[1]).toContain("Dr. Example,");
    expect(found[1]).toContain("blank line before and after");
  });

  test("a lost list item is refused; so is a greeting in the wrong element when the count agrees", () => {
    expect(problems(html(md).replace("<li>two</li>\n", ""), md)).not.toEqual([]);
    expect(problems(wrap("<ul>\n<li>Dr. Example,</li>\n<li>one two</li>\n</ul>"), md)).not.toEqual([]);
  });

  test("a greeting and a bullet that swapped places are refused although the counts agree", () => {
    const body = "Dr. Example,\n\n- Hello from the team.";
    expect(problems(wrap("<ul>\n<li>Dr. Example,</li>\n</ul>\n<p>Hello from the team.</p>"), body)).not.toEqual([]);
  });

  test("a bullet whose words begin the greeting cannot stand in for it", () => {
    expect(problems(wrap("<ul>\n<li>OK. We agree.</li>\n</ul>\n<p>Next step</p>"), "OK. We agree.\n\n- Next step")).not.toEqual([]);
    expect(problems(wrap("<ul>\n<li>Hello, team.</li>\n</ul>\n<p>Hello</p>"), "Hello, team.\n\n- Hello")).not.toEqual([]);
  });

  test("authored html: a bulleted greeting is refused; a real item that greets, and a greeting in any other element, are not", async () => {
    const dir = mkdtempSync(join(root, "authored-"));
    const load = (body: string, authored: string) => {
      writeFileSync(join(dir, "body.md"), body);
      writeFileSync(join(dir, "body.html"), authored);
      return loadDraftParts({ body: join(dir, "body.md"), html: join(dir, "body.html") });
    };
    await expect(load("Dr. Example,\n\nThank you.", "<ul><li>Dr. Example,</li></ul><p>Thank you.</p>")).rejects.toThrow("a greeting is a list item");
    await expect(load("A. Example,\n\nThank you.", "<ul><li>A. Example,</li></ul><p>Thank you.</p>")).rejects.toThrow("a greeting is a list item");
    await expect(load("**A. Example,**\n\nThank you.", "<ul><li>A. Example,</li></ul><p>Thank you.</p>")).rejects.toThrow("a greeting is a list item");
    await expect(load("A. Example,\nI write about it.", "<ul><li>A. Example,</li></ul><p>I write about it.</p>")).rejects.toThrow("a greeting is a list item");
    await expect(load("Dr. Example,\nWe have news.", "<ul><li>Dr. Example,</ul><p>We have news.</p>")).rejects.toThrow("a greeting is a list item");
    expect((await load("Dr. Example,", "<p>Dr. Example,</p><!-- <li>Dr. Example,</li> -->")).authoredHtml).toContain("<p>");
    expect((await load("Dr. Example,\n\n- Hello", "<div>Dr. Example,</div><ul><li>Hello</li></ul>")).authoredHtml).toContain("Hello");
  });

  test("greetings with emphasis, links or a bullet of their own are not refused", () => {
    for (const body of ["**Dr. Example**,\n\nHi [Sam](https://example.com/a)", "*Dr. Example writes", "`*`Hi is the label", "A. `GET`,\nB. `POST`,\nC. `DELETE`.", "A. **Acme**,\nB. x", "A) Acme,\nC) Contoso", "Options:\n\nA. Acme,\nC. Contoso", "Hello, the key is (`).\n- Type `<q>` to show it.", "- Dr. Example will call\n- Hi", "Hello,\n1. one\n2. two", "Dear\nDr. Example"]) {
      expect(problems(html(body), body)).toEqual([]);
    }
  });

  test("loadDraftParts runs it: a good body passes offline", async () => {
    const file = join(mkdtempSync(join(root, "body-")), "body.md");
    writeFileSync(file, md);
    expect((await loadDraftParts({ body: file })).html).toBe(html(md));
  });

  test("writtenListItems names the items as written", () => {
    expect(writtenListItems("Mr. Sample\n\n1. one\n2. two\n\n> - quoted")).toEqual(["1. one", "2. two"]);
    expect(bodyBlockLines("a\r\n\r\n\r\nb")).toEqual([["a"], ["b"]]);
  });
});
