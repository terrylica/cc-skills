/**
 * notes-core.test.ts — unit tests for the PURE parts of the shared Notes engine.
 * Run: bun test  (from this directory or repo root)
 *
 * Locks in: the formatter guarantee (hard-wrapped prose can never become a permanent
 * mid-sentence break; fences verbatim), plus the hardening helpers (silent-failure id
 * check, transient-error classification, entity-leak detection, read-back presence,
 * record-stream parsing, filename sanitizing).
 */
import { expect, test } from "bun:test";
import {
	bodyToHtml,
	contentPresent,
	entityLeaks,
	escapeHtml,
	FS,
	hasVisibleText,
	htmlToText,
	isNoteId,
	isTransientOsaError,
	matchNoteIds,
	NOTES_NAME_ELLIPSIS,
	noteNameMatchesTitle,
	parseRecords,
	RS,
	renderInline,
	safeFilename,
	sandboxHint,
	terminateLegacyEntities,
} from "./notes-core.ts";

// ── formatter (migrated from draft-park, byte-identical behavior) ────────────

test("escapeHtml encodes the four HTML-significant characters", () => {
	expect(escapeHtml('a & b < c > d "e"')).toBe(
		"a &amp; b &lt; c &gt; d &quot;e&quot;",
	);
});

// ── truncation-tolerant note-name matching (macOS truncates long names with U+2026) ──

test("noteNameMatchesTitle: exact stored name matches its title", () => {
	expect(noteNameMatchesTitle("Short note", "Short note")).toBe(true);
});

test("noteNameMatchesTitle: a name truncated with a trailing ellipsis matches the full title", () => {
	const title =
		"CPC Scanners — Procurement Intelligence & Deliverables (2026-07-20)";
	const stored = `CPC Scanners — Procurement Intelligence & Deliverables (2026-07-20${NOTES_NAME_ELLIPSIS}`;
	expect(noteNameMatchesTitle(stored, title)).toBe(true);
});

test("noteNameMatchesTitle: a truncated name does NOT match a different title", () => {
	const stored = `Weekly report — north region sales and margin bre${NOTES_NAME_ELLIPSIS}`;
	expect(noteNameMatchesTitle(stored, "Completely unrelated title")).toBe(
		false,
	);
});

test("noteNameMatchesTitle: a bare ellipsis (no prefix) never matches", () => {
	expect(noteNameMatchesTitle(NOTES_NAME_ELLIPSIS, "anything")).toBe(false);
});

test("noteNameMatchesTitle: a non-truncated name that merely differs does not match", () => {
	expect(noteNameMatchesTitle("Draft A", "Draft B")).toBe(false);
});

// ── matchNoteIds: the single home for title→note-id resolution (draft-park + move-note) ──

test("matchNoteIds: exact name resolves to its id", () => {
	const index = [
		{ id: "p1", name: "Alpha" },
		{ id: "p2", name: "Beta" },
	];
	expect(matchNoteIds(index, "Beta")).toEqual(["p2"]);
});

test("matchNoteIds: an exact match is preferred over a truncated collision", () => {
	// A short note literally named "Report" AND a long note truncated to "Report…" both exist;
	// the exact one must win so a title never accidentally resolves to a longer note.
	const index = [
		{ id: "pShort", name: "Report" },
		{ id: "pLong", name: `Report${NOTES_NAME_ELLIPSIS}` },
	];
	expect(matchNoteIds(index, "Report")).toEqual(["pShort"]);
});

test("matchNoteIds: falls back to a truncated match when no exact name matches", () => {
	const title =
		"CPC Scanners — Procurement Intelligence & Deliverables (2026-07-20)";
	const index = [
		{ id: "pX", name: "Unrelated" },
		{
			id: "pHit",
			name: `CPC Scanners — Procurement Intelligence${NOTES_NAME_ELLIPSIS}`,
		},
	];
	expect(matchNoteIds(index, title)).toEqual(["pHit"]);
});

test("matchNoteIds: no match yields an empty array", () => {
	expect(matchNoteIds([{ id: "p1", name: "Alpha" }], "Zeta")).toEqual([]);
	expect(matchNoteIds([], "anything")).toEqual([]);
});

test("matchNoteIds: duplicate exact titles surface every id (ambiguity for the caller)", () => {
	const index = [
		{ id: "p1", name: "Done" },
		{ id: "p2", name: "Done" },
	];
	expect(matchNoteIds(index, "Done")).toEqual(["p1", "p2"]);
});

test("hard-wrapped prose reflows into ONE paragraph (the core guarantee)", () => {
	const html = bodyToHtml(
		"This is a long sentence\nthat was hard wrapped\nat a fixed column width.",
	);
	expect(html).toContain(
		"<div>This is a long sentence that was hard wrapped at a fixed column width.</div>",
	);
	expect((html.match(/<div>This is a long/g) ?? []).length).toBe(1);
	expect(html).not.toContain("<div>that was hard wrapped</div>");
});

test("a blank line starts a new paragraph", () => {
	const html = bodyToHtml("Paragraph one.\n\nParagraph two.");
	expect(html).toContain("<div>Paragraph one.</div>");
	expect(html).toContain("<div>Paragraph two.</div>");
});

test("list markers each get their own line; a wrapped continuation joins its item", () => {
	const html = bodyToHtml(
		"- first item\n- second item that is\n  wrapped onto two lines\n- third item",
	);
	expect(html).toContain("<li>first item</li>");
	expect(html).toContain("<li>second item that is wrapped onto two lines</li>");
	expect(html).toContain("<li>third item</li>");
});

test("a lead-in line directly above a list does NOT absorb the list items", () => {
	// Regression (2026-07-27): renderTextBlock classified a paragraph by its FIRST line only,
	// so "Pick one:\n- a\n- b" (no blank line) was treated as prose and reflowJoin()ed the
	// markers into the lead-in — the list silently vanished. Hit twice while staging a real
	// draft; the author had to know an undocumented "blank line before a list" rule.
	const html = bodyToHtml(
		"解决办法有两个，你倾向哪个？\n- 升级到 Heavy\n- 调高默认值",
	);
	expect(html).toContain("<div>解决办法有两个，你倾向哪个？</div>");
	expect(html).toContain("<li>升级到 Heavy</li>");
	expect(html).toContain("<li>调高默认值</li>");
});

test("a lead-in above a numbered list keeps each item on its own line", () => {
	const html = bodyToHtml(
		"Pick one:\n1. promote the devices\n2. raise the default",
	);
	expect(html).toContain("<div>Pick one:</div>");
	expect(html).toContain("<div>1. promote the devices</div>");
	expect(html).toContain("<div>2. raise the default</div>");
});

test("multi-line lead-in prose above a list reflows, then the list splits", () => {
	const html = bodyToHtml(
		"First half\nsecond half of the same sentence:\n- item one",
	);
	expect(html).toContain(
		"<div>First half second half of the same sentence:</div>",
	);
	expect(html).toContain("<li>item one</li>");
});

test("numbered and lettered list markers are recognized", () => {
	const html = bodyToHtml("1. alpha\n2) beta\na. gamma");
	expect(html).toContain("<div>1. alpha</div>");
	expect(html).toContain("<div>2) beta</div>");
	expect(html).toContain("<div>a. gamma</div>");
});

test("``` fenced block preserves each line verbatim in monospace with aligned columns", () => {
	const html = bodyToHtml(
		"Intro line.\n\n```\nID    AMOUNT\n255   26,170.00\n```\n\nAfter.",
	);
	expect(html).toContain(
		"<div><tt>ID&nbsp;&nbsp;&nbsp;&nbsp;AMOUNT</tt></div>",
	);
	expect(html).toContain("<div><tt>255&nbsp;&nbsp;&nbsp;26,170.00</tt></div>");
	expect(html).not.toContain("```");
	expect(html).toContain("<div>Intro line.</div>");
	expect(html).toContain("<div>After.</div>");
});

test("entities inside prose and fences are escaped", () => {
	expect(bodyToHtml("Ben & Jerry's <tag>")).toContain(
		"Ben &amp; Jerry's &lt;tag&gt;",
	);
	expect(bodyToHtml("```\n<x> & y\n```")).toContain(
		"<div><tt>&lt;x&gt;&nbsp;&amp;&nbsp;y</tt></div>",
	);
});

test("hard-wrapped CJK reflows with NO stray space at the fold", () => {
	const html = bodyToHtml("关于本次电汇诈骗\n的取证结论如下。");
	expect(html).toContain("<div>关于本次电汇诈骗的取证结论如下。</div>");
});

test("mixed CJK↔Latin fold keeps a single space (conventional)", () => {
	const html = bodyToHtml("金额为\nUSD 26,170");
	expect(html).toContain("<div>金额为 USD 26,170</div>");
});

test("empty fence line renders a non-collapsing monospace row", () => {
	const html = bodyToHtml("```\na\n\nb\n```");
	expect(html).toContain("<div><tt>&nbsp;</tt></div>");
});

// ── hardening helpers ────────────────────────────────────────────────────────

test("isNoteId accepts a real Notes core-data id and rejects silent-failure outputs", () => {
	expect(isNoteId("x-coredata://ABC-123/ICNote/p2748")).toBe(true);
	expect(isNoteId("  x-coredata://ABC/ICNote/p1\n")).toBe(true);
	expect(isNoteId("")).toBe(false);
	expect(isNoteId("missing value")).toBe(false);
	expect(isNoteId("execution error: Notes got an error (-1712)")).toBe(false);
});

test("isTransientOsaError matches retry-worthy AppleEvent failures only", () => {
	expect(
		isTransientOsaError(
			"execution error: Notes got an error: AppleEvent timed out. (-1712)",
		),
	).toBe(true);
	expect(
		isTransientOsaError("execution error: application isn’t running. (-600)"),
	).toBe(true);
	expect(isTransientOsaError("connection is invalid (-609)")).toBe(true);
	// NOT transient: permission + syntax errors — retrying can never fix these
	expect(
		isTransientOsaError(
			"execution error: Not authorized to send Apple events to Notes. (-1743)",
		),
	).toBe(false);
	expect(
		isTransientOsaError("syntax error: Expected end of line (-2741)"),
	).toBe(false);
	expect(isTransientOsaError("")).toBe(false);
});

test("entityLeaks flags semicolon-less legacy entities, not well-formed ones", () => {
	expect(entityLeaks("he said &quot hello &quot")).toEqual(["&quot"]);
	expect(entityLeaks("a &amp b &lt c")).toEqual(["&amp", "&lt"]);
	// properly terminated or word-boundary → clean
	expect(entityLeaks("a &amp; b &quot; c")).toEqual([]);
	expect(entityLeaks("the &amplifier works")).toEqual([]);
	expect(entityLeaks("no entities at all")).toEqual([]);
});

test("contentPresent tolerates reflow and CJK joins but catches missing content", () => {
	expect(
		contentPresent(
			"Hello world this is a draft",
			"Hello world this is a draft and footer",
		),
	).toBe(true);
	// reflowed with different whitespace → still present
	expect(
		contentPresent(
			"Hello world\nthis is a draft",
			"Hello   world this\nis a draft",
		),
	).toBe(true);
	// CJK reflow (no spaces) → still present
	expect(
		contentPresent(
			"关于本次电汇诈骗\n的取证结论",
			"关于本次电汇诈骗的取证结论如下",
		),
	).toBe(true);
	// truncated/empty read-back → caught
	expect(contentPresent("Hello world this is a draft", "")).toBe(false);
	expect(contentPresent("Hello world this is a draft", "(no such draft)")).toBe(
		false,
	);
	// empty input asserts nothing
	expect(contentPresent("", "anything")).toBe(true);
	// fence-only input asserts nothing (fences may legitimately transform)
	expect(contentPresent("```\ncol1  col2\n```", "whatever")).toBe(true);
});

test("parseRecords splits FS/RS streams and drops empty records", () => {
	const raw =
		["F", "iCloud", "Notes", "141"].join(FS) +
		RS +
		["F", "iCloud", "To-Do / Done", "11"].join(FS);
	expect(parseRecords(raw)).toEqual([
		["F", "iCloud", "Notes", "141"],
		["F", "iCloud", "To-Do / Done", "11"],
	]);
	expect(parseRecords("")).toEqual([]);
	expect(parseRecords(RS)).toEqual([]);
});

test("safeFilename strips path-hostile characters and bounds length", () => {
	expect(safeFilename('a/b\\c:d*e?f"g<h>i|j', "x")).toBe("a_b_c_d_e_f_g_h_i_j");
	expect(safeFilename("", "fallback")).toBe("fallback");
	expect(safeFilename("正常中文名", "x")).toBe("正常中文名");
	expect(safeFilename("x".repeat(300), "f").length).toBeLessThanOrEqual(120);
});

// Regression: a note storing `Write-Host "x"; $y` comes back from Notes raw as
// `Write-Host &quotx&quot; $y`. Without terminating the bare entities first,
// textutil consumes the author's `;` as the closing `&quot;` and the semicolon
// vanishes — silently corrupting any staged PowerShell/C/Java/JS. Verified live
// against macOS Notes 2026-07-20.
test("terminateLegacyEntities preserves an author semicolon that follows a quote", () => {
	expect(terminateLegacyEntities("Write-Host &quotx&quot; $y.Remove()")).toBe(
		"Write-Host &quot;x&quot;; $y.Remove()",
	);
});

test("terminateLegacyEntities terminates bare entities so a parser decodes them", () => {
	expect(terminateLegacyEntities("a &amp b &lt c &gt d")).toBe(
		"a &amp; b &lt; c &gt; d",
	);
	expect(terminateLegacyEntities("&quot")).toBe("&quot;");
});

test("terminateLegacyEntities does not rescan its own replacements", () => {
	// A literal `&amp;` typed by the author is stored by Notes as `&ampamp;`
	// (Notes escapes the `&`). One substitution must yield `&amp;amp;`, which a
	// parser decodes back to the literal `&amp;` — not a runaway rewrite.
	expect(terminateLegacyEntities("&ampampquot")).toBe("&amp;ampquot");
	expect(terminateLegacyEntities("the &amplifier works")).toBe(
		"the &amp;lifier works",
	);
});

test("terminateLegacyEntities leaves entity-free text untouched", () => {
	expect(terminateLegacyEntities("plain; text with no entities")).toBe(
		"plain; text with no entities",
	);
});

// ── inline markdown links ─────────────────────────────────────────────────────
// Notes' AppleScript `body` SETTER stores a real link attribute for `<a href>`; the GETTER
// strips it to `<u>label</u>`. So these tests are the ONLY place the href is observable —
// a live read-back can never confirm it (verified 2026-08-05 against NoteStore.sqlite).

test("renderInline promotes [label](url) to a real anchor", () => {
	expect(renderInline("see [#470](https://github.com/o/r/pull/470) now")).toBe(
		'see <a href="https://github.com/o/r/pull/470">#470</a> now',
	);
});

test("renderInline handles several links on one line and keeps surrounding text", () => {
	expect(renderInline("[a](https://x.test/1) and [b](https://x.test/2).")).toBe(
		'<a href="https://x.test/1">a</a> and <a href="https://x.test/2">b</a>.',
	);
});

test("renderInline still escapes HTML outside and inside the label", () => {
	expect(renderInline('a < b & [x"y](https://x.test/p)')).toBe(
		'a &lt; b &amp; <a href="https://x.test/p">x&quot;y</a>',
	);
});

test("renderInline refuses non-http(s)/mailto schemes, rendering them as literal text", () => {
	// A live `javascript:` link in a document a human will click is the failure this prevents.
	expect(renderInline("[click](javascript:alert(1))")).toBe(
		"[click](javascript:alert(1))",
	);
	expect(renderInline("[f](file:///etc/passwd)")).toBe(
		"[f](file:///etc/passwd)",
	);
	expect(renderInline("[rel](/local/path)")).toBe("[rel](/local/path)");
});

test("renderInline leaves ordinary brackets and bare URLs alone", () => {
	expect(renderInline("array[0] and https://x.test/bare")).toBe(
		"array[0] and https://x.test/bare",
	);
});

test("bodyToHtml links inside list items and prose, but NOT inside a fence", () => {
	const html = bodyToHtml(
		"- ref [#470](https://x.test/470)\n\n```\nliteral [#470](https://x.test/470)\n```",
	);
	expect(html).toContain('<a href="https://x.test/470">#470</a>');
	// the fenced copy must survive as visible characters, not become a second anchor
	expect(html).toContain("[#470](https://x.test/470)");
	expect(html.match(/<a href=/g)?.length).toBe(1);
});

// ── rich text: Notes renders bold/italic/mono, so markup must never reach it literally ──
// Regression 2026-09-09: a parked weekly report carried 274 literal `**` and 9 literal `#`
// heading markers, because the formatter escaped every markup character. Apple Notes is a
// rich-text target; there is no reason to make an author hand-strip markup for it.

test("bold **…** becomes a real <b> run, markers consumed", () => {
	expect(renderInline("a **bold** b")).toBe("a <b>bold</b> b");
	expect(renderInline("**one** and **two**")).toBe("<b>one</b> and <b>two</b>");
});

test("inline code becomes <tt> and protects markup inside it", () => {
	expect(renderInline("run `a ** b` now")).toBe("run <tt>a ** b</tt> now");
	expect(renderInline("`**not bold**`")).toBe("<tt>**not bold**</tt>");
});

test("underscore emphasis renders, but an IDENTIFIER can neither open nor close it", () => {
	expect(renderInline("the _headline_ result")).toBe(
		"the <i>headline</i> result",
	);
	// THE regression this anchoring exists for: two unrelated identifiers on one line must
	// not italicise the span between them.
	expect(renderInline("analytics.model_predictions and nan_policy")).toBe(
		"analytics.model_predictions and nan_policy",
	);
	expect(renderInline("gate_series feeds fillna_zero")).toBe(
		"gate_series feeds fillna_zero",
	);
});

test("star emphasis renders, but arithmetic and list markers stay literal", () => {
	expect(renderInline("an *emphasis* here")).toBe("an <i>emphasis</i> here");
	expect(renderInline("2*3*4 = 24")).toBe("2*3*4 = 24");
	// a lone marker with a space after it is inert (this is how list lines arrive)
	expect(renderInline("* not italic")).toBe("* not italic");
});

test("unmatched or spaced markers stay literal rather than eating the line", () => {
	expect(renderInline("**dangling start")).toBe("**dangling start");
	expect(renderInline("a ** b ** c")).toBe("a ** b ** c");
});

test("markup never defeats HTML escaping", () => {
	expect(renderInline("**<script>**")).toBe("<b>&lt;script&gt;</b>");
	expect(renderInline("a < b & **c**")).toBe("a &lt; b &amp; <b>c</b>");
});

test("bold survives inside a link label and around a link", () => {
	expect(renderInline("**see** [#470](https://x.test/470)")).toBe(
		'<b>see</b> <a href="https://x.test/470">#470</a>',
	);
});

test("ATX headings become bold runs and lose their # markers", () => {
	const html = bodyToHtml("## For everyone\n\nSome prose.");
	expect(html).toContain("<b>For everyone</b>");
	expect(html).not.toContain("## For everyone");
});

test("a heading with no blank line under it still separates from the prose", () => {
	const html = bodyToHtml("### 1. What stands\nThe model wins.");
	expect(html).toContain("<b>1. What stands</b>");
	// must NOT have been reflowed into one run-on line with the prose beneath
	expect(html).not.toContain("1. What stands The model wins.");
});

test("#600 is an issue reference, NOT a heading", () => {
	const html = bodyToHtml("#600 is still open");
	expect(html).toContain("#600 is still open");
	expect(html).not.toContain("<b>600");
});

test("bold renders inside a list item", () => {
	const html = bodyToHtml("- **Closed** merged 2026-09-06");
	expect(html).toContain("<b>Closed</b>");
	expect(html).not.toContain("**Closed**");
});

// ── the verifier must not call rendered markup "corruption" ────────────────────
// Regression 2026-09-09, found by an end-to-end probe rather than a unit test: once the
// formatter rendered `**bold**` as a real bold run, contentPresent() still compared the RAW
// input against the read-back, so `draft-park new` exited 2 with ✗ CONTENT-MISMATCH on a note
// that had saved perfectly. It hid all session because every real park passed
// --allow-lossy-links, which relaxes this same check for an unrelated reason.

test("contentPresent accepts a read-back whose markup the formatter consumed", () => {
	expect(
		contentPresent(
			"Probe line with **bold word** here.",
			"Probe line with bold word here.",
		),
	).toBe(true);
	expect(contentPresent("## For everyone", "For everyone")).toBe(true);
	expect(
		contentPresent("- first bullet item here", "first bullet item here"),
	).toBe(true);
	expect(
		contentPresent("A `code span` inside a line", "A code span inside a line"),
	).toBe(true);
	expect(
		contentPresent(
			"The _italic_ opener of a draft",
			"The italic opener of a draft",
		),
	).toBe(true);
	expect(
		contentPresent(
			"See [the portal](https://x.test/p) now",
			"See the portal now",
		),
	).toBe(true);
});

test("contentPresent still catches a genuinely missing or truncated save", () => {
	expect(contentPresent("Probe line with **bold word** here.", "")).toBe(false);
	expect(
		contentPresent(
			"Probe line with **bold word** here.",
			"something else entirely",
		),
	).toBe(false);
});

test("stripMarkup must not eat an identifier's underscore", () => {
	// if it did, the needle would stop matching a read-back that legitimately kept them
	expect(
		contentPresent(
			"analytics.model_predictions and nan_policy",
			"analytics.model_predictions and nan_policy",
		),
	).toBe(true);
});

// ── nested lists: an outline must survive as an outline ────────────────────────
// Regression 2026-09-09: a two-level scrum outline arrived in Notes as one flat column of
// `-` lines. Reported as "without the indentation, they can't be separated enough".

test("a nested list item is indented, and a flat list is not", () => {
	const html = bodyToHtml("- top\n  - sub\n- top2");
	// a real Notes list: markers stripped, Notes draws its own glyph
	expect(html).toContain("<li>top</li>");
	expect(html).toContain("<li>top2</li>");
	expect(html).not.toContain("- top");
	// the sub-item sits inside a NESTED <ul>, not inline with its parent
	expect(html).toContain("<ul><li>sub</li></ul>");
	// a flat list opens exactly one level
	expect(bodyToHtml("- a\n- b")).toContain("<ul><li>a</li><li>b</li></ul>");
});

test("depth is relative, so a wholly-indented list is not double-indented", () => {
	const html = bodyToHtml("  - a\n  - b");
	expect(html).toContain("<ul><li>a</li><li>b</li></ul>");
	expect(html).not.toContain("<ul><ul>");
});

test("a continuation line's own indentation does not move its item", () => {
	const html = bodyToHtml("- first line\n      wrapped continuation\n- second");
	expect(html).toContain("<li>first line wrapped continuation</li>");
	expect(html).toContain("<li>second</li>");
});

test("a fenced block keeps every markup character literal", () => {
	const html = bodyToHtml("```\n**not bold** and _not italic_\n```");
	expect(html).toContain("**not");
	expect(html).toContain("_not");
	expect(html).not.toContain("<b>");
	expect(html).not.toContain("<i>");
});

// ---- htmlToText must never answer "" for a note that has text (2026-09-27) ----
// Inside Claude Code's sandbox textutil writes nothing and exits 0, which read as a lost note.
// These cases give the same answer inside and outside the sandbox.

test("hasVisibleText: tags and nbsp alone are not text", () => {
	expect(hasVisibleText("")).toBe(false);
	expect(hasVisibleText("<div><br></div><div>&nbsp;</div>")).toBe(false);
	expect(hasVisibleText("<div><b>Hi</b></div>")).toBe(true);
	expect(hasVisibleText("<div>&amp;</div>")).toBe(true);
});

// htmlToText shells out to textutil, which exists only on macOS (Apple Notes is macOS-only too). On a
// Linux host the converter is absent, so these tests would only measure that (2026-10-19, gpu-host).
const NO_TEXTUTIL = process.platform !== "darwin" || Boolean(process.env.SANDBOX_RUNTIME);

test.skipIf(NO_TEXTUTIL)("htmlToText: an empty note converts to empty without error", () => {
	expect(htmlToText("<div><br></div>", {}).trim()).toBe("");
});

test("sandboxHint: names the sandbox only when SANDBOX_RUNTIME is set", () => {
	expect(sandboxHint({})).toBe("");
	expect(sandboxHint({ SANDBOX_RUNTIME: "" })).toBe("");
	expect(sandboxHint({ SANDBOX_RUNTIME: "1" })).toContain(
		"inside Claude Code's sandbox",
	);
	// The retired broker must not be advertised as a way out.
	expect(sandboxHint({ SANDBOX_RUNTIME: "1" })).not.toMatch(
		/host-notes|install/,
	);
});

test("hasVisibleText: numeric non-breaking spaces are not text", () => {
	for (const nbsp of ["&#160;", "&#xa0;", "&#xA0;", "&#x00a0;"])
		expect(hasVisibleText(`<div>${nbsp}</div>`)).toBe(false);
});

// Bun's spawnSync default buffer (~1 MiB) returned status 0 + ENOBUFS with TRUNCATED stdout, which
// htmlToText used to hand back as a success (measured 2026-09-27). textutil cannot run inside Claude
// Code's sandbox, so this one needs the real converter and skips there.
test.skipIf(NO_TEXTUTIL)(
	"htmlToText returns the WHOLE text past the old 1 MiB spawn ceiling",
	() => {
		const line = "abcdefghij".repeat(10);
		const lines = 20_000; // ~2 MB of visible text
		const html = `<div>${Array(lines).fill(line).join("</div><div>")}</div>`;
		const out = htmlToText(html, {});
		expect(out.split("\n").filter((l) => l === line).length).toBe(lines);
	},
);
