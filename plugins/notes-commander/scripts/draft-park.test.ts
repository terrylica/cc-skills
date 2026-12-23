/**
 * draft-park.test.ts — the SENDABLE-TEXT contract.
 *
 * `bodyOnly()` produces the exact string a human pastes into WhatsApp, iMessage or an email. It is the
 * last thing that touches an outbound message and the first thing nobody checks, because the Notes UI
 * shows the whole note while only this function decides what actually gets sent.
 *
 * On 2026-08-17 it truncated a real client message to a real client: the author used a six-dash line
 * as a visual divider, `bodyOnly` cut there, and 1,760 of 4,635 characters were what a reviewer
 * received. Nothing warned anyone.
 *
 * These tests exist because that defect is INJECTION-SHAPED, not cosmetic. Drafts to this client quote
 * third-party text verbatim — client review comments, patient transcripts, Drive comments — so the
 * cut point could be chosen by someone who never touched this machine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertNoProvenanceLeak,
	BC_PCT_FROM_MS,
	bodyOnly,
	buildNoteBody,
	FOOTER_LEAD,
	findFooterStart,
	findLossyMarkdownLinks,
	footerLineOf,
	withFooter,
	isReadableNoteBody,
	parseCli,
	ProvenanceLeakError,
	provenanceNotice,
	renderForWhatsApp,
	selfHealTargets,
	stampFrom,
	UsageError,
	zoneLabel,
} from "./draft-park.ts";

// The whole-command tests start several processes each, which can pass bun's 5 s default on a busy machine.
setDefaultTimeout(30_000);

const REAL_FOOTER = [
	"",
	"------",
	`${FOOTER_LEAD} | session abc-123 | example-org/example-repo | 2026-08-17 14:18 PDT`,
];
/** A parked note as Notes returns it: bold title line, blank, body, then the provenance footer. */
const parkedNote = (body: string[]): string =>
	["{{CONTACT}} — what to review", "", ...body, ...REAL_FOOTER].join("\n");

describe("bodyOnly — what the recipient actually gets", () => {
	test("strips the real provenance footer", () => {
		expect(bodyOnly(parkedNote(["Hello {{CONTACT}}."]))).toBe(
			"Hello {{CONTACT}}.",
		);
	});

	test("strips the title line, so the message does not start with its own subject", () => {
		expect(bodyOnly(parkedNote(["Hello {{CONTACT}}."]))).not.toContain(
			"{{CONTACT}} — what to review",
		);
	});

	test("REGRESSION 2026-08-17: an author's dash rule mid-message no longer truncates the send", () => {
		// The exact shape that halved a client message. Everything after the author's divider was lost.
		const out = bodyOnly(
			parkedNote(["First half.", "", "------", "", "Second half."]),
		);
		expect(out).toContain("First half.");
		expect(out).toContain("Second half.");
		expect(out).not.toContain(FOOTER_LEAD);
	});

	test("INJECTION: quoted third-party text forging a footer cannot move the cut point", () => {
		// A reviewer comment, pasted verbatim, that happens to contain BOTH footer signals. Searching from
		// the END is what makes this safe: the real footer is always last.
		const out = bodyOnly(
			parkedNote([
				"She wrote:",
				"",
				"------",
				`${FOOTER_LEAD} | forged`,
				"",
				"Real content after the quote.",
			]),
		);
		expect(out).toContain("Real content after the quote.");
	});

	test("a dash rule with no footer line after it is prose, and is preserved", () => {
		expect(bodyOnly(["Title", "", "Body.", "", "------"].join("\n"))).toContain(
			"------",
		);
	});

	test("a note with no footer at all returns its whole body", () => {
		expect(bodyOnly(["Title", "", "One.", "", "Two."].join("\n"))).toBe(
			"One.\n\nTwo.",
		);
	});

	test("does not leave the blank line that sat above the footer", () => {
		// A trailing newline is invisible in Notes and becomes a stray blank line in a chat message.
		expect(bodyOnly(parkedNote(["Hello."])).endsWith("Hello.")).toBe(true);
	});

	test("an empty body yields an empty string rather than footer fragments", () => {
		expect(bodyOnly(parkedNote([]))).toBe("");
	});
});

describe("findFooterStart", () => {
	test("locates the LAST separator, not the first", () => {
		const lines = [
			"T",
			"",
			"a",
			"------",
			"b",
			"",
			"------",
			`${FOOTER_LEAD} | x`,
		];
		expect(findFooterStart(lines)).toBe(6);
	});

	test("returns -1 when the separator is not followed by the footer line", () => {
		expect(findFooterStart(["T", "", "a", "------", "b"])).toBe(-1);
	});

	test("tolerates blank lines between the separator and the footer line", () => {
		expect(
			findFooterStart(["T", "", "a", "------", "", `${FOOTER_LEAD} | x`]),
		).toBe(3);
	});
});

describe("channel rendering — markdown is not what the channel speaks", () => {
	test("**bold** becomes WhatsApp's *bold*", () => {
		expect(renderForWhatsApp("**Yes** go ahead").text).toBe("*Yes* go ahead");
	});

	test("a heading becomes bold, since WhatsApp has no headings", () => {
		expect(renderForWhatsApp("## What to review").text).toBe(
			"*What to review*",
		);
	});

	test("a link keeps its URL as visible text, and says so", () => {
		const r = renderForWhatsApp("see [the portal](https://x.example/p)");
		expect(r.text).toBe("see the portal: https://x.example/p");
		expect(r.warnings.join(" ")).toContain("no link syntax");
	});

	test("a fenced block is left verbatim — rewriting it would corrupt what the author fenced", () => {
		const r = renderForWhatsApp(["```", "**not bold**", "```"].join("\n"));
		expect(r.text).toContain("**not bold**");
	});

	test("plain prose is returned untouched and warns about nothing", () => {
		const r = renderForWhatsApp("Yes — go ahead now.");
		expect(r.text).toBe("Yes — go ahead now.");
		expect(r.warnings).toEqual([]);
	});
});

describe("the provenance leak guard", () => {
	test("FIRES on text still carrying the footer", () => {
		expect(() =>
			assertNoProvenanceLeak(`hi\n${FOOTER_LEAD} | session x`),
		).toThrow(ProvenanceLeakError);
	});

	test("STAYS SILENT on ordinary sendable text", () => {
		expect(() => assertNoProvenanceLeak("Yes — go ahead now.")).not.toThrow();
	});

	test("guards the real bodyOnly output", () => {
		expect(() =>
			assertNoProvenanceLeak(bodyOnly(parkedNote(["Hello."]))),
		).not.toThrow();
	});
});

describe("markdown links whose URL cannot survive read-back", () => {
	test("FIRES on a link that would reach the recipient without its URL", () => {
		const found = findLossyMarkdownLinks(
			"Please review [the portal](https://x.example/p) today.",
		);
		expect(found).toEqual([
			{ label: "the portal", url: "https://x.example/p" },
		]);
	});

	test("STAYS SILENT on a bare URL, which survives intact", () => {
		expect(
			findLossyMarkdownLinks("Please review https://x.example/p today."),
		).toEqual([]);
	});

	test("STAYS SILENT on 'label: url', the form the refusal recommends", () => {
		expect(findLossyMarkdownLinks("the portal: https://x.example/p")).toEqual(
			[],
		);
	});

	test("does NOT flag a link inside a fence — fenced text is literal and its URL survives", () => {
		expect(
			findLossyMarkdownLinks(
				["```", "[x](https://x.example/p)", "```"].join("\n"),
			),
		).toEqual([]);
	});

	test("catches every link in a multi-link message, not just the first", () => {
		expect(
			findLossyMarkdownLinks(
				"[a](https://a.example) and [b](https://b.example)",
			),
		).toHaveLength(2);
	});

	test("ignores a non-http scheme, which renderInline never anchors anyway", () => {
		expect(findLossyMarkdownLinks("[x](file:///etc/passwd)")).toEqual([]);
	});
});

describe("isReadableNoteBody — a failed read is never a draft", () => {
	test("a real Notes body (HTML) is readable", () => {
		expect(isReadableNoteBody("<div><b>T</b></div><div>hi</div>")).toBe(true);
	});
	test("the empty, missing-value and vanished-note shapes are failed reads", () => {
		for (const bad of [
			"",
			"  \n",
			"missing value",
			"(no such draft)",
			"(no such draft)\n",
		])
			expect(isReadableNoteBody(bad)).toBe(false);
	});
	test("plain text with no tag is not a Notes body", () => {
		expect(isReadableNoteBody("Hello there")).toBe(false);
	});
});

describe("selfHealTargets — self-heal can never orphan the draft", () => {
	test("deletes older copies only once the new note is listed", () => {
		expect(selfHealTargets(["old1", "new", "old2"], "new")).toEqual([
			"old1",
			"old2",
		]);
	});
	test("deletes nothing when the new note is not listed (the only real copy survives)", () => {
		expect(selfHealTargets(["old1"], "new")).toEqual([]);
		expect(selfHealTargets([], "new")).toEqual([]);
	});
	test("a lone new note has nothing to delete", () => {
		expect(selfHealTargets(["new"], "new")).toEqual([]);
	});
});

describe("withFooter — the session reference travels with every sent message (2026-10-26)", () => {
	test("appends the note's own footer line once, after the body", () => {
		const full = parkedNote(["Hello {{CONTACT}}."]);
		const sent = withFooter(bodyOnly(full), full);
		expect(sent).toBe(`Hello {{CONTACT}}.\n\n------\n${REAL_FOOTER[2]}`);
		expect(sent.split(FOOTER_LEAD).length).toBe(2);
	});
	test("an author's own dash rule is not taken for the footer", () => {
		const full = parkedNote(["Part one", "------", "Part two"]);
		expect(footerLineOf(full)).toBe(REAL_FOOTER[2]);
		expect(withFooter(bodyOnly(full), full)).toStartWith("Part one\n------\nPart two\n\n------\n");
	});
	test("refuses a note with no footer instead of sending one without", () => {
		const bare = ["Title", "", "Hello."].join("\n");
		expect(footerLineOf(bare)).toBeUndefined();
		expect(() => withFooter("Hello.", bare)).toThrow(ProvenanceLeakError);
	});
});

// On 2026-11-11 the operator read a parked scrum note whose footer ended "15:02 MST": macOS's zone
// database labels British Columbia's permanent UTC-7 "MST", and `date +%Z` passed it through. The tlg
// footer and the statusline already said PCT (v34.13.0); this footer had been missed.
describe("footer stamp: British Columbia reads PCT", () => {
	const NOV = Date.UTC(2026, 10, 11, 22, 2, 0);

	test("the system's MST for America/Vancouver after the change becomes PCT", () => {
		expect(stampFrom("2026-11-11 15:02 MST -0700\n", "America/Vancouver", NOV)).toBe("2026-11-11 15:02 PCT");
		expect(zoneLabel("PDT", "-0700", "Canada/Pacific", BC_PCT_FROM_MS)).toBe("PCT");
	});

	test("before the change PDT and PST stay, they were correct then", () => {
		expect(zoneLabel("PDT", "-0700", "America/Vancouver", BC_PCT_FROM_MS - 1)).toBe("PDT");
		expect(stampFrom("2026-01-15 12:00 PST -0800", "America/Vancouver", Date.UTC(2026, 0, 15, 20))).toBe("2026-01-15 12:00 PST");
	});

	test("a stale host an hour off (PST, UTC-8, after the change) is not covered by a correct-looking label", () => {
		expect(stampFrom("2026-11-11 14:02 PST -0800", "America/Vancouver", NOV)).toBe("2026-11-11 14:02 PST");
	});

	test("other UTC-7 zones are never relabelled", () => {
		expect(stampFrom("2026-11-11 15:02 MST -0700", "America/Phoenix", NOV)).toBe("2026-11-11 15:02 MST");
		expect(stampFrom("2026-11-11 15:02 MST -0700", "America/Edmonton", NOV)).toBe("2026-11-11 15:02 MST");
	});

	test("output that is not the expected shape passes through without its offset, never empty", () => {
		expect(stampFrom("2026-11-11 15:02 UTC +0000", "UTC", NOV)).toBe("2026-11-11 15:02 UTC");
		expect(stampFrom("garbled", "America/Vancouver", NOV)).toBe("garbled");
		expect(stampFrom("", "America/Vancouver", NOV)).toBe("");
	});
});

// A note that a person copies whole and pastes into a chat took its "Parked by" line along.
describe("buildNoteBody — with and without the footer (2026-12-23)", () => {
	const TITLE_HTML = "<div><b>T</b></div><div><br></div>";

	test("by default the note still ends with the separator and the footer line", () => {
		expect(buildNoteBody("T", "Hello.", "abc-123", "example-repo")).toMatch(
			/^<div><b>T<\/b><\/div><div><br><\/div><div>Hello\.<\/div><div><br><\/div><div><br><\/div><div><tt>------<\/tt><\/div><div><tt>Parked by Claude Code \| session abc-123 \| example-repo \| [^<]+<\/tt><\/div>$/,
		);
	});

	test("without it the note ends at the body's last line, whatever kind of line that is", () => {
		const bare = (body: string) => buildNoteBody("T", body, "abc-123", "example-repo", false);
		expect(bare("Hello.\n\n\n")).toBe(`${TITLE_HTML}<div>Hello.</div>`);
		expect(bare("One.\n\nTwo.")).toBe(`${TITLE_HTML}<div>One.</div><div><br></div><div>Two.</div>`);
		expect(bare("- a\n- b")).toBe(`${TITLE_HTML}<ul><li>a</li><li>b</li></ul>`);
		expect(bare("```\nx\n```")).toBe(`${TITLE_HTML}<div><tt>x</tt></div>`);
		expect(bare("## End")).toBe(`${TITLE_HTML}<div><b>End</b></div>`);
	});

	test("without it an author's own closing dash rule is kept", () => {
		expect(buildNoteBody("T", "Hello.\n\n------", "", "p", false)).toEndWith("<div>------</div>");
	});

	test("a title-only note is the title alone", () => {
		expect(buildNoteBody("T", "", "", "p", false)).toBe("<div><b>T</b></div>");
	});

	test("the notice carries what the footer would have said, and says so when there is no session", () => {
		expect(provenanceNotice("abc-123", "example-repo", "2026-12-23 09:00 PCT")).toBe(
			"provenance (not in the note): session abc-123 | example-repo | 2026-12-23 09:00 PCT",
		);
		expect(provenanceNotice("", "p", "t")).toContain("session not given");
	});
});

describe("parseCli — nothing on the command line is skipped in silence", () => {
	test("reads every documented option", () => {
		const a = parseCli(["new", "T", "--session", "s", "--project", "p", "--folder", "F", "--no-footer", "--no-verify", "--allow-empty", "--allow-lossy-links"]);
		expect(a).toEqual({
			cmd: "new",
			title: "T",
			values: { "--session": "s", "--project": "p", "--folder": "F" },
			flags: new Set(["--no-footer", "--no-verify", "--allow-empty", "--allow-lossy-links"]),
		});
		const g = parseCli(["get", "T", "--body-only", "--for", "whatsapp", "--copy"]);
		expect(g.values["--for"]).toBe("whatsapp");
		expect(g.flags).toEqual(new Set(["--body-only", "--copy"]));
		expect(parseCli(["list", "--folder", "F"]).values["--folder"]).toBe("F");
	});

	test("an unknown option is named in the error", () => {
		expect(() => parseCli(["new", "T", "--no-foter"])).toThrow(new UsageError('unknown option "--no-foter"'));
		expect(() => parseCli(["list", "--json"])).toThrow(UsageError);
	});

	test("a stray word is refused: an unquoted title, or a dash that autocorrect lengthened", () => {
		expect(() => parseCli(["new", "My", "title"])).toThrow(/unexpected argument "title"/);
		expect(() => parseCli(["new", "T", "—no-footer"])).toThrow(UsageError);
	});

	test("an option is never taken for the title or for another option's value", () => {
		expect(() => parseCli(["new", "--no-footer", "T"])).toThrow(/title comes first/);
		expect(() => parseCli(["new", "T", "--session", "--no-footer"])).toThrow(/--session needs a value/);
	});

	test("an empty value stays allowed, as an unset variable gives one", () => {
		expect(parseCli(["new", "T", "--session", ""]).values["--session"]).toBe("");
		expect(parseCli(["new", "T", "--session"]).values["--session"]).toBe("");
	});
});

/**
 * The whole command against a stand-in for Notes: `osascript` and `textutil` are small scripts that
 * keep the notes in a JSON file. PATH holds that one folder only, so on a Mac the real osascript, and
 * with it the owner's Notes, is out of reach. It proves draft-park's own steps, not AppleScript.
 */
describe("new, get and list with and without the footer (stand-in for Notes)", () => {
	let dir = "";
	let store = "";
	type Note = { id: string; name: string; body: string };
	const notes = (): Note[] => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : []);

	const FAKE_OSASCRIPT = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const store = process.env.FAKE_NOTES_STORE;
const db = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : [];
const save = (d) => writeFileSync(store, JSON.stringify(d));
const script = readFileSync(0, "utf8");
const [, a, b] = process.argv.slice(2);
if (script.includes("make new note")) {
	const id = "x-coredata://FAKE/ICNote/p" + (Math.max(0, ...db.map((n) => Number(n.id.split("/p")[1]))) + 1);
	save([...db, { id, name: b.split("</div>")[0].replace(/<[^>]*>/g, ""), body: b }]);
	console.log(id);
} else if (script.includes("then delete note id")) save(db.filter((n) => n.id !== a));
else if (script.includes("return body of note id")) console.log(db.find((n) => n.id === a)?.body ?? "(no such draft)");
else if (script.includes("ASCII character 1")) console.log(db.map((n) => n.id + "\\u0001" + n.name + "\\u0002").join(""));
else if (script.includes("(name of n) & linefeed")) console.log(db.map((n) => n.name + "\\n").join(""));
else process.exit(9);
`;
	const FAKE_TEXTUTIL = `
import { readFileSync } from "node:fs";
const text = readFileSync(0, "utf8").replace(/<\\/(div|li)>/g, "\\n").replace(/<[^>]*>/g, "");
const named = { nbsp: " ", quot: '"', lt: "<", gt: ">", amp: "&" };
process.stdout.write(text.replace(/&(nbsp|quot|lt|gt|amp);/g, (_, e) => named[e]));
`;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "draft-park-test-"));
		store = join(dir, "notes.json");
		const bin = join(dir, "bin");
		mkdirSync(bin);
		for (const [name, code] of [["osascript", FAKE_OSASCRIPT], ["textutil", FAKE_TEXTUTIL]] as const) {
			writeFileSync(join(dir, `${name}.mjs`), code);
			writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${join(dir, `${name}.mjs`)}' "$@"\n`);
			chmodSync(join(bin, name), 0o755);
		}
		for (const tool of ["date", "basename"]) symlinkSync(Bun.which(tool) as string, join(bin, tool));
	});
	beforeEach(() => rmSync(store, { force: true }));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const run = (args: string[], stdin = "") => {
		const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "draft-park.ts"), ...args], {
			stdin: Buffer.from(stdin),
			env: { PATH: join(dir, "bin"), HOME: dir, FAKE_NOTES_STORE: store },
		});
		return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
	};
	const NEW = ["new", "T", "--session", "abc-123", "--project", "example-repo"];

	test("--no-footer: the note is title and body, and the provenance goes to stderr", () => {
		const r = run([...NEW, "--no-footer"], "Hello.\n\nBye.\n");
		expect(r.code).toBe(0);
		expect(r.out).toBe("x-coredata://FAKE/ICNote/p1\n");
		expect(r.err).toMatch(/^provenance \(not in the note\): session abc-123 \| example-repo \| \d{4}-\d\d-\d\d \d\d:\d\d \S+\n$/);
		expect(run(["get", "T"]).out.trimEnd()).toBe("T\n\nHello.\n\nBye.");
		expect(run(["list"]).out.trim()).toBe("T");
	});

	test("without the option nothing is said on stderr and the footer is there", () => {
		const r = run(NEW, "Hello.");
		expect(r).toEqual({ code: 0, out: "x-coredata://FAKE/ICNote/p1\n", err: "" });
		expect(run(["get", "T", "--body-only"]).out).toMatch(/^Hello\.\n\n------\nParked by Claude Code \| session abc-123 \| example-repo \| /);
	});

	test("sendable text of a note without a footer needs get --no-footer, and the refusal says so", () => {
		run([...NEW, "--no-footer"], "Hello.");
		const refused = run(["get", "T", "--body-only"]);
		expect(refused.code).toBe(2);
		expect(refused.out).toBe("");
		expect(refused.err).toContain("pass --no-footer");
		expect(run(["get", "T", "--body-only", "--no-footer"]).out).toBe("Hello.\n");
	});

	test("parked again under the same title, either way round, it is one note in the new form", () => {
		run(NEW, "First.");
		expect(run([...NEW, "--no-footer"], "Second.").code).toBe(0);
		expect(notes()).toHaveLength(1);
		expect(run(["get", "T"]).out.trimEnd()).toBe("T\n\nSecond.");

		expect(run(NEW, "Third.").code).toBe(0);
		expect(notes()).toHaveLength(1);
		expect(run(["get", "T"]).out).toContain(FOOTER_LEAD);
	});

	test("read-back verification runs with --no-footer, and its two relaxations still work", () => {
		expect(run([...NEW, "--no-footer", "--no-verify"], "Hello.").code).toBe(0);
		const lossy = run([...NEW, "--no-footer", "--allow-lossy-links"], "[a](https://x.example/p)");
		expect(lossy.code).toBe(0);
		expect(lossy.err).toContain("content-presence check relaxed");
		expect(run([...NEW, "--no-footer", "--allow-empty"], "").code).toBe(0);
		expect(notes().map((n) => n.body)).toEqual(["<div><b>T</b></div>"]);
	});

	test("a body that already carries a footer is refused with --no-footer, and nothing is written", () => {
		run(NEW, "Hello.");
		const before = notes();
		const r = run([...NEW, "--no-footer"], run(["get", "T", "--body-only"]).out);
		expect(r.code).toBe(2);
		expect(r.err).toContain("--body-only --no-footer");
		expect(notes()).toEqual(before);
	});

	test("an unknown option exits 2 with its name and the usage, and nothing is written", () => {
		const r = run([...NEW, "--no-foter"], "Hello.");
		expect(r.code).toBe(2);
		expect(r.out).toBe("");
		expect(r.err).toContain('unknown option "--no-foter"');
		expect(r.err).toContain("--no-footer");
		expect(notes()).toEqual([]);
	});
});
