#!/usr/bin/env bun
/**
 * draft-park.ts — Bun/TypeScript engine for the draft-park skill (notes-commander plugin).
 *
 * Migrated from the standalone draft-hold plugin (2026-07-18) onto the shared notes-core
 * engine, gaining its hardening (skill + engine renamed draft-hold → draft-park 2026-08-12):
 *   • SILENT-FAILURE DETECTION — `new` asserts Notes returned a real note id
 *     (x-coredata://…); on macOS 26 osascript can exit 0 yet create nothing.
 *   • BOUNDED RETRY — transient AppleEvent errors (-600/-1712/"not running") retry with
 *     backoff via runOsa; permission/syntax errors fail fast.
 *   • READ-BACK VERIFY — after `new`, the note is read back and checked for entity leaks
 *     (`&quot` without semicolon) and content presence. `--no-verify` skips.
 *   • The prose-reflow formatter (bodyToHtml) lives in notes-core and is unit-tested there:
 *     prose reflows (blank line = paragraph), lists stay per-item, ``` fences verbatim.
 *
 * Commands:
 *   draft-park.ts new "<title>" [--session UUID] [--project NAME] [--folder NAME] [--no-footer] [--no-verify] [--allow-empty] [--allow-lossy-links]
 *   draft-park.ts get "<title>" [--folder NAME] [--body-only] [--for whatsapp|plain] [--copy] [--no-footer]
 *   draft-park.ts list [--folder NAME]
 *   draft-park.ts sticky "<title>" [--folder NAME]
 * An unknown option, or any argument that is not one, stops the run before Notes is touched.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	bodyToHtml,
	collapseBlanks,
	contentPresent,
	entityLeaks,
	escapeHtml,
	FOLDER_DEFAULT,
	HtmlToTextError,
	htmlToText,
	isNoteId,
	matchNoteIds,
	parseRecords,
	runOsa,
	runOsaOrDie,
} from "./lib/notes-core.ts";

// British Columbia adopted permanent UTC-7 on 2026-11-01 and names it Pacific time, PCT (the same rule as
// tlg's session-footer.ts and the statusline). The system zone database still labels it "MST" (macOS) and
// ICU "PDT", so `date +%Z` alone stamped every footer "MST".
const BC_ZONES = new Set(["America/Vancouver", "Canada/Pacific"]);
/** 2026-11-01 02:00 PDT = 09:00 UTC, the first instant of BC's permanent UTC-7. */
export const BC_PCT_FROM_MS = Date.UTC(2026, 10, 1, 9, 0, 0);

/**
 * The zone label for a footer stamp: the system's own, except "PCT" for British Columbia from 2026-11-01.
 * Only a UTC-7 reading is relabelled: a host whose zone data predates the change reads PST (UTC-8, an hour
 * off), and that label stays visible rather than being covered by a correct-looking one.
 */
export function zoneLabel(systemLabel: string, utcOffset: string, zone: string, atMs: number): string {
	return BC_ZONES.has(zone) && atMs >= BC_PCT_FROM_MS && utcOffset === "-0700" ? "PCT" : systemLabel;
}

/** "YYYY-MM-DD HH:MM <zone>" from `date`'s output "YYYY-MM-DD HH:MM <label> <±hhmm>". */
export function stampFrom(dateOut: string, zone: string, atMs: number): string {
	const m = dateOut.trim().match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) (\S+) ([+-]\d{4})$/);
	if (!m) return dateOut.trim().replace(/ [+-]\d{4}$/, "");
	return `${m[1]} ${zoneLabel(m[2], m[3], zone, atMs)}`;
}

function nowStamp(): string {
	// The wall clock comes from the system's `date` (the host's zone data), only the label is corrected.
	const r = spawnSync("date", ["+%Y-%m-%d %H:%M %Z %z"], { encoding: "utf8" });
	return stampFrom(r.stdout ?? "", Intl.DateTimeFormat().resolvedOptions().timeZone, Date.now());
}

/**
 * The separator and the first words of the footer line. `bodyOnly()` matches on BOTH, so a lone
 * dash-rule in the author's prose is no longer mistaken for the start of the footer.
 */
export const FOOTER_SEPARATOR_RE = /^------\s*$/;
export const FOOTER_LEAD = "Parked by Claude Code";

function footerHtml(session: string, project: string): string {
	const sess = session ? `session ${escapeHtml(session)} | ` : "";
	return `<div><br></div><div><tt>------</tt></div><div><tt>${FOOTER_LEAD} | ${sess}${escapeHtml(project)} | ${nowStamp()}</tt></div>`;
}

/**
 * The note's HTML: title, body, then the provenance footer. With `footer` false the note ends at the
 * body's last line, for a note that a person will copy whole and paste into a chat. The formatter
 * closes every paragraph with an empty line, so those are cut too.
 */
export function buildNoteBody(
	title: string,
	body: string,
	session: string,
	project: string,
	footer = true,
): string {
	const titleHtml = `<div><b>${escapeHtml(title)}</b></div><div><br></div>`;
	const note = titleHtml + bodyToHtml(body);
	return footer
		? note + footerHtml(session, project)
		: note.replace(/(?:<div><br><\/div>)+$/, "");
}

/** What the footer would have recorded, for the caller of `new --no-footer` to log. */
export function provenanceNotice(
	session: string,
	project: string,
	stamp: string,
): string {
	return `provenance (not in the note): session ${session || "not given"} | ${project} | ${stamp}`;
}

/**
 * Where the provenance footer begins, or -1 when the note carries none.
 *
 * ── WHY THIS IS NOT "THE FIRST LINE OF DASHES" ───────────────────────────────────────────────────
 *
 * It used to be, and on 2026-08-17 that truncated a real client message to a real client. The author
 * used a six-dash line as a visual divider mid-message; `bodyOnly` stopped there and returned 1,760 of
 * 4,635 characters. Nothing warned anyone — the Notes UI showed the whole message, and the sendable
 * text is only ever inspected by the human who is about to paste it.
 *
 * The severity is not the typo, it is WHOSE TEXT CAN TRIGGER IT. Drafts routinely quote third-party
 * content verbatim — client review comments, patient transcripts, Drive comments. So a dash rule
 * written by someone outside this machine could silently cut an outbound message at a point they
 * chose. That makes it an injection, not a formatting bug.
 *
 * TWO SIGNALS, NOT ONE. The footer is `------` followed by a line starting `Parked by Claude Code`.
 * Requiring both means prose dashes are ignored, and searching from the END means a quoted copy of a
 * footer earlier in the body cannot pull the cut point upwards either.
 */
export function findFooterStart(lines: string[]): number {
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!FOOTER_SEPARATOR_RE.test(lines[i] ?? "")) continue;
		// The footer line is the next non-blank after the rule. Anything else is the author's own rule.
		for (let j = i + 1; j < lines.length; j++) {
			const next = (lines[j] ?? "").trim();
			if (next === "") continue;
			return next.startsWith(FOOTER_LEAD) ? i : -1;
		}
		// A trailing rule with nothing after it is prose, not a footer.
		return -1;
	}
	return -1;
}

export function bodyOnly(full: string): string {
	const lines = full.split("\n");
	const footerAt = findFooterStart(lines);
	const body = footerAt === -1 ? lines : lines.slice(0, footerAt);
	const out: string[] = [];
	let state: "pre" | "title" | "body" = "pre";
	for (const line of body) {
		const blank = line.trim() === "";
		if (state === "pre") {
			if (blank) continue;
			state = "title";
			continue;
		}
		if (state === "title") {
			if (blank) continue;
			state = "body";
		}
		out.push(line);
	}
	// Trailing blank lines are an artefact of cutting the footer off, never authored content.
	while (out.length > 0 && (out.at(-1) ?? "").trim() === "") out.pop();
	return out.join("\n");
}

// ── CHANNEL RENDERING ────────────────────────────────────────────────────────────────────────────
//
// A parked draft is written in markdown, and every channel it gets pasted into speaks something else.
// On 2026-08-17 a message to a client reviewer arrived with TWENTY literal `**` in it, because
// WhatsApp bold is a SINGLE asterisk. She read a wall of punctuation and asked whether she was even
// looking at the right thing.
//
// The intervention is deliberately CONVERT-AND-WARN rather than refuse. Refusing to park a draft
// containing a heading would make the tool obstructive for the email and iMessage cases, which have
// different rules again; converting silently would hide from the author that their `[label](url)` no
// longer exists as a link. So: rewrite what maps cleanly, and say on stderr what did not — stdout
// stays exactly the sendable text so `--copy` and shell pipelines are unaffected.

export interface ChannelRenderResult {
	text: string;
	warnings: string[];
}

/**
 * Markdown → WhatsApp. WhatsApp understands `*bold*`, `_italic_`, `~strike~` and ```` ``` ```` blocks,
 * and nothing else — it has no headings, no inline code, and no link syntax at all.
 */
export function renderForWhatsApp(markdown: string): ChannelRenderResult {
	const warnings: string[] = [];
	const lines = markdown.split("\n");
	let inFence = false;
	const out = lines.map((line) => {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			return line;
		}
		// Inside a fence the text is verbatim by contract — rewriting it would corrupt the very thing the
		// author fenced to protect.
		if (inFence) return line;

		let l = line;
		// `**bold**` → `*bold*`. Done before any single-asterisk handling so the pair is consumed first.
		if (l.includes("**")) l = l.replace(/\*\*(.+?)\*\*/g, "*$1*");
		// A markdown heading has no WhatsApp equivalent; bold is the closest honest rendering.
		const heading = /^(#{1,6})\s+(.*)$/.exec(l);
		if (heading) l = `*${heading[2]}*`;
		// `[label](url)` — WhatsApp would show the literal brackets and the URL would not be clickable,
		// so the URL is promoted to visible text. Losing it silently is the failure worth preventing.
		if (/\[[^\]]*\]\([^)]*\)/.test(l)) {
			l = l.replace(
				/\[([^\]]*)\]\(([^)]*)\)/g,
				(_m, label: string, url: string) =>
					label.trim() === "" ? url : `${label}: ${url}`,
			);
			warnings.push(
				"markdown links were flattened to 'label: url' — WhatsApp has no link syntax",
			);
		}
		if (/`[^`]+`/.test(l))
			warnings.push(
				"inline `code` has no WhatsApp equivalent; the backticks will show literally",
			);
		if (/^\s*\|.*\|\s*$/.test(l))
			warnings.push("a markdown TABLE will render as raw pipes in WhatsApp");
		return l;
	});
	return { text: out.join("\n"), warnings: [...new Set(warnings)] };
}

export const CHANNEL_RENDERERS: Record<
	string,
	(s: string) => ChannelRenderResult
> = {
	whatsapp: renderForWhatsApp,
	// `plain` strips nothing and warns about nothing — the explicit "I know what I am doing" choice, so
	// that omitting --for is not silently equivalent to asserting the channel is markdown-aware.
	plain: (s: string) => ({ text: s, warnings: [] }),
};

/**
 * Refuse to hand over text still carrying the provenance footer.
 *
 * The footer reached a client group on 2026-08-17 because the human copied the note out of the Notes
 * UI, where `Parked by Claude Code | session <uuid> | <repo>` is just more selectable text. This is the
 * backstop for that: any path that produces sendable text asserts the footer is gone, so a future
 * change to the stripping logic cannot quietly start leaking it again.
 */
/**
 * Markdown links whose URL provably cannot reach the recipient.
 *
 * ── THE MEASUREMENT ──────────────────────────────────────────────────────────────────────────────
 *
 * Parking `Please review [the rules portal](https://…/rules-portal-…/) today.` and reading it back
 * with --body-only returns, verbatim: `Please review the rules portal today.` The URL is GONE — not
 * mangled, absent. `renderInline` turns the markdown into a real `<a href>` (Notes genuinely stores
 * the href, confirmed in the 2026-08-05 evolution log against NoteStore.sqlite), but AppleScript's
 * body GETTER returns `<u>label</u>` with no href. The markdown is consumed on the way in and the URL
 * is dropped on the way out.
 *
 * ── WHY THIS IS A REFUSAL AND NOT A WARNING ──────────────────────────────────────────────────────
 *
 * The Notes UI shows a working, clickable link, so the author has every reason to believe the message
 * is fine. The recipient gets an instruction to go and look at something, with nothing to click. This
 * tool exists to stage text a human will SEND; a message that silently loses the thing it is asking
 * someone to open is not a formatting nit.
 *
 * It is caught at `new`, because by `get` the URL no longer exists to recover. The fix for the author
 * is one keystroke — write the URL inline — so refusing costs nothing and removes the failure mode
 * rather than announcing it. `--allow-lossy-links` keeps the door open for a note meant to be READ in
 * Notes rather than sent.
 */
export function findLossyMarkdownLinks(
	body: string,
): { label: string; url: string }[] {
	const found: { label: string; url: string }[] = [];
	let inFence = false;
	for (const line of body.split("\n")) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		// A fenced link is literal text by contract and is never turned into an anchor, so its URL
		// survives read-back intact. Flagging it would be a false positive.
		if (inFence) continue;
		for (const m of line.matchAll(
			/\[([^\]]*)\]\((https?:\/\/[^)]+|mailto:[^)]+)\)/g,
		)) {
			found.push({ label: m[1] ?? "", url: m[2] ?? "" });
		}
	}
	return found;
}

export class ProvenanceLeakError extends Error {}

/** The note's own provenance line (`Parked by Claude Code | session … | … | <time>`), or undefined when it has none. */
export function footerLineOf(full: string): string | undefined {
	const lines = full.split("\n");
	const at = findFooterStart(lines);
	if (at === -1) return undefined;
	return lines.slice(at + 1).find((l) => l.trim() !== "")?.trim();
}

/**
 * The sendable text WITH its provenance footer: the default since 2026-10-26, when the operator ruled
 * the session reference mandatory on every outbound message on every channel, extending the
 * 2026-10-25 Telegram footer ruling. A message can then always be traced back to the session that
 * drafted it. `--no-footer` is the explicit opt-out. Refuses a note with no footer rather than sending
 * a message that silently lacks one.
 */
export function withFooter(sendable: string, full: string): string {
	const line = footerLineOf(full);
	if (!line) throw new ProvenanceLeakError(`the note has no "${FOOTER_LEAD}" line to attach (parked with --no-footer, or the line was deleted) — pass --no-footer to get the text without one, or re-park it`);
	return `${sendable}\n\n------\n${line}`;
}

export function assertNoProvenanceLeak(sendable: string): void {
	if (sendable.includes(FOOTER_LEAD)) {
		// THROWS rather than calling die(). A guard that exits the process is a guard no test can assert
		// on in both directions, which is the exact failure class this hardening pass exists to remove.
		// The CLI catches it and dies there, so the operator-facing behaviour is unchanged.
		throw new ProvenanceLeakError(
			`the sendable text still contains "${FOOTER_LEAD}" — that is internal provenance and must never reach a recipient`,
		);
	}
}

// ---- AppleScript payloads ----
// Create-only: make the note and return its id. Dedup of any older same-title note now happens in TS
// (folderNoteIndex + noteNameMatchesTitle) so it is TRUNCATION-TOLERANT — a long title whose derived
// NAME Notes stored truncated-with-ellipsis is still matched. The new note is created FIRST, so a
// transient failure can never orphan the draft; the old copy is removed only after the new one exists.
const OSA_NEW = `on run {folderName, bodyHTML}
  tell application "Notes"
    if not (exists folder folderName) then make new folder with properties {name:folderName}
    set n to make new note at folder folderName with properties {body:bodyHTML}
    return id of n
  end tell
end run`;

// Read a note's body by its stable id — truncation of the derived NAME cannot affect an id lookup.
const OSA_GET_BY_ID = `on run {noteId}
  tell application "Notes"
    if not (exists note id noteId) then return "(no such draft)"
    return body of note id noteId
  end tell
end run`;

// Delete a note by id (best-effort self-heal of an older duplicate).
const OSA_DELETE_BY_ID = `on run {noteId}
  tell application "Notes"
    if (exists note id noteId) then delete note id noteId
  end tell
end run`;

// (id, name) index of a folder's notes — FS (U+0001) between fields, RS (U+0002) after each note — so
// title->id resolution (exact, else truncation-tolerant) happens in JS via parseRecords + noteNameMatchesTitle.
const OSA_FOLDER_NOTE_INDEX = `on run {folderName}
  tell application "Notes"
    if not (exists folder folderName) then return ""
    set out to ""
    repeat with n in notes of folder folderName
      set out to out & (id of n) & (ASCII character 1) & (name of n) & (ASCII character 2)
    end repeat
    return out
  end tell
end run`;

const OSA_LIST = `on run {folderName}
  tell application "Notes"
    if not (exists folder folderName) then return "(folder not found: " & folderName & ")"
    set out to ""
    repeat with n in notes of folder folderName
      set out to out & (name of n) & linefeed
    end repeat
    return out
  end tell
end run`;

function die(msg: string): never {
	process.stderr.write(`${msg}\n`);
	process.exit(2);
}

// ---- how draft-park reaches Notes: osascript, and nothing else ----
// A one-folder broker that carried drafts into Claude Code's sandbox shipped in v32.3.0 and was
// retired with the managed sandbox policy the same day (operator ruling 2026-09-27); it is
// recoverable from the tag archive/pre-retire-managed-sandbox-policy. Inside a sandbox with Apple
// Events blocked, runOsaOrDie() now says so rather than leaving a bare -10810.

/** All (id, name) pairs for a folder's notes (empty if the folder is missing). */
function folderNoteIndex(folder: string): Array<{ id: string; name: string }> {
	return parseRecords(runOsaOrDie(OSA_FOLDER_NOTE_INDEX, [folder])).map(
		([id, name]) => ({ id: id ?? "", name: name ?? "" }),
	);
}

/** Resolve a title to a note id within a folder (exact-then-truncation-tolerant; first match). */
function resolveNoteIdInFolder(folder: string, title: string): string | null {
	return matchNoteIds(folderNoteIndex(folder), title)[0] ?? null;
}

const NO_SUCH_DRAFT = "(no such draft)"; // what OSA_GET_BY_ID returns if the note vanished mid-call

/**
 * A Notes body read that can be trusted. A Notes body is always HTML, so "" and "missing value"
 * (the macOS 26 osascript no-op, see the header), the vanished-note sentinel, and anything with no
 * tag at all are FAILED reads. Before 2026-09-27 each of them reached `get --body-only`, which
 * stripped the one line as the title heading and printed nothing with exit 0.
 */
export function isReadableNoteBody(raw: string): boolean {
	const t = raw.trim();
	return (
		t !== "" && t !== NO_SUCH_DRAFT && t !== "missing value" && t.includes("<")
	);
}

/**
 * The older same-title copies self-heal may delete: NONE unless the new note is itself listed.
 * Deleting "every match except the new id" without that check removes the only real copy whenever
 * Notes hands back an id it then cannot list — a draft orphaned by the step meant to tidy it.
 */
export function selfHealTargets(matches: string[], newId: string): string[] {
	return matches.includes(newId) ? matches.filter((m) => m !== newId) : [];
}

const folderFlag = (folder: string): string =>
	folder === FOLDER_DEFAULT ? "" : ` --folder "${folder}"`;

/** Body HTML of the note whose (possibly truncated) name matches `title`; a missing or unreadable draft DIES. */
function getBodyByTitle(folder: string, title: string): string {
	const id = resolveNoteIdInFolder(folder, title);
	const body = id ? runOsaOrDie(OSA_GET_BY_ID, [id]) : NO_SUCH_DRAFT;
	if (body.trim() === NO_SUCH_DRAFT)
		die(
			`✗ no draft titled "${title}" in Notes -> ${folder} (check the exact title with: draft-park list${folderFlag(folder)})`,
		);
	if (!isReadableNoteBody(body))
		die(
			`✗ READ-FAILED: Notes returned no readable body for "${title}" (got: "${body.trim().slice(0, 40)}"). Open Notes once, re-grant Automation permission if asked, then retry.`,
		);
	return body;
}

const USAGE =
	"usage: draft-park.ts {new <title>|get <title>|list|sticky <title>} [--session UUID] [--project NAME] [--folder NAME]\n" +
	"  new: [--no-footer] [--no-verify] [--allow-empty] [--allow-lossy-links]\n" +
	"  get: [--body-only] [--for whatsapp|plain] [--copy] [--no-footer]";

const VALUE_OPTIONS = ["--session", "--project", "--folder", "--for"] as const;
const FLAG_OPTIONS = [
	"--body-only",
	"--copy",
	"--allow-lossy-links",
	"--allow-empty",
	"--no-footer",
	"--no-verify",
] as const;
type ValueOption = (typeof VALUE_OPTIONS)[number];
type FlagOption = (typeof FLAG_OPTIONS)[number];
const isValueOption = (a: string): a is ValueOption =>
	(VALUE_OPTIONS as readonly string[]).includes(a);
const isFlagOption = (a: string): a is FlagOption =>
	(FLAG_OPTIONS as readonly string[]).includes(a);

export class UsageError extends Error {}

export interface CliArgs {
	cmd: string;
	title: string;
	values: Partial<Record<ValueOption, string>>;
	flags: Set<FlagOption>;
}

/**
 * Parse the command line, or throw UsageError. Until 2026-12-23 an argument the parser did not know
 * was skipped, so a mistyped `--no-footer` would park the note with the footer and say nothing.
 */
export function parseCli(argv: string[]): CliArgs {
	const cmd = argv[0] ?? "";
	const args: CliArgs = { cmd, title: "", values: {}, flags: new Set() };
	// An unknown command gets the usage text from main(); its arguments mean nothing.
	if (!["new", "get", "list", "sticky"].includes(cmd)) return args;
	let i = 1;
	if (cmd !== "list") {
		args.title = argv[1] ?? "";
		if (/^--\w/.test(args.title))
			throw new UsageError(
				`"${args.title}" stands where the title belongs; the title comes first: ${cmd} "<title>" [options]`,
			);
		i = 2;
	}
	for (; i < argv.length; i++) {
		const a = argv[i] ?? "";
		if (isFlagOption(a)) {
			args.flags.add(a);
		} else if (isValueOption(a)) {
			const value = argv[++i] ?? "";
			// `--session $UNSET --no-footer` would otherwise take "--no-footer" as the session.
			if (isFlagOption(value) || isValueOption(value))
				throw new UsageError(`${a} needs a value, but "${value}" follows it`);
			args.values[a] = value;
		} else {
			throw new UsageError(
				a.startsWith("-")
					? `unknown option "${a}"`
					: `unexpected argument "${a}" (quote a title that has spaces)`,
			);
		}
	}
	return args;
}

function main(): void {
	let cli: CliArgs;
	try {
		cli = parseCli(process.argv.slice(2));
	} catch (e) {
		if (e instanceof UsageError)
			die(`✗ ${e.message} — nothing was done\n${USAGE}`);
		throw e;
	}
	const { cmd, title, values, flags } = cli;
	const folder = values["--folder"] ?? FOLDER_DEFAULT;
	const session = values["--session"] ?? process.env.CLAUDE_SESSION_ID ?? "";
	const project =
		values["--project"] ??
		spawnSync("basename", [process.cwd()], { encoding: "utf8" }).stdout.trim();
	const channel = values["--for"] ?? "";
	const bodyOnlyFlag = flags.has("--body-only");
	const copyToClipboard = flags.has("--copy");
	const allowLossyLinks = flags.has("--allow-lossy-links");
	const allowEmpty = flags.has("--allow-empty");
	const noFooter = flags.has("--no-footer");
	const verify = !flags.has("--no-verify");

	switch (cmd) {
		case "new": {
			if (!title) die("usage: draft-park.ts new <title>  (body on stdin)");
			const raw = readFileSync(0, "utf8");
			// An empty body is almost always an upstream failure (`cat missing | draft-park new T`
			// without pipefail), and parking it would later copy "0 chars" to a human as a success.
			if (raw.trim() === "" && !allowEmpty)
				die(
					"✗ REFUSING: the body on stdin is empty, so there is nothing to park. Pass --allow-empty to park a title-only note deliberately.",
				);
			const lossy = findLossyMarkdownLinks(raw);
			if (lossy.length > 0 && !allowLossyLinks) {
				die(
					`✗ REFUSING: ${lossy.length} markdown link(s) whose URL CANNOT survive read-back.\n` +
						lossy.map((l) => `    [${l.label}](${l.url})`).join("\n") +
						`\n\n  Notes stores the href but its AppleScript getter strips it, so \`get --body-only\` would\n` +
						`  return "${lossy[0]?.label}" with no URL — and the Notes UI would still show a working link,\n` +
						`  so nothing would look wrong. Write the URL inline instead:\n` +
						`    ${lossy[0]?.label}: ${lossy[0]?.url}\n` +
						`  Or pass --allow-lossy-links if this note is meant to be READ in Notes, not sent.`,
				);
			}
			if (noFooter) {
				// `get` output piped back in brings the old footer along as body text.
				try {
					assertNoProvenanceLeak(raw);
				} catch (e) {
					die(
						`✗ REFUSING: --no-footer was passed, but ${(e as Error).message}. To re-park an existing draft, read it with: get "<title>" --body-only --no-footer`,
					);
				}
			}
			const body = buildNoteBody(title, raw, session, project, !noFooter);
			const id = runOsaOrDie(OSA_NEW, [folder, body]);
			if (!isNoteId(id))
				die(
					`✗ SILENT-FAILURE: Notes returned no note id (got: "${id}"). The draft was NOT saved — open Notes once and re-grant Automation permission, then retry.`,
				);
			// Printed as soon as the note exists, so a failed read-back below cannot lose it.
			if (noFooter)
				console.error(provenanceNotice(session, project, nowStamp()));
			if (verify) {
				// Read back BY ID (not by title): macOS truncates a long note's derived NAME, so a title
				// lookup would spuriously miss it and report a false CONTENT-MISMATCH.
				const backRaw = runOsaOrDie(OSA_GET_BY_ID, [id]);
				if (!isReadableNoteBody(backRaw))
					die(
						`✗ READ-BACK FAILED: Notes returned no readable body for the new note ${id}. Older copies were left untouched; check Notes -> ${folder} before trusting it.`,
					);
				const back = htmlToText(backRaw);
				const leaks = entityLeaks(back);
				if (leaks.length)
					die(
						`✗ ENTITY-LEAK on read-back (${leaks.join(", ")}): the draft saved but decoding drifted — do not trust get output until fixed.`,
					);
				// `--allow-lossy-links` is an explicit statement that the author accepts the link text not
				// round-tripping, so the content check must not then fail for that very reason. It is
				// relaxed only for that flag, and said out loud — a silently skipped verify is how the
				// original defect stayed hidden.
				if (allowLossyLinks)
					console.error(
						"⚠ content-presence check relaxed: --allow-lossy-links was passed, so the read-back is expected to differ",
					);
				else if (!contentPresent(raw, back))
					die(
						"✗ CONTENT-MISMATCH: the saved note does not contain the drafted text. Check the note in Notes before trusting it.",
					);
			}
			// Self-heal: remove any OLDER note in this folder sharing the (possibly truncated) title —
			// but only once the new note is itself listed there, so it can never orphan the draft.
			const matches = matchNoteIds(folderNoteIndex(folder), title);
			if (!matches.includes(id))
				console.error(
					`⚠ the new note ${id} is not listed under "${title}" in ${folder} yet; older copies were left in place`,
				);
			for (const otherId of selfHealTargets(matches, id))
				runOsa(OSA_DELETE_BY_ID, [otherId]);
			console.log(id);
			break;
		}
		case "get": {
			if (!title)
				die(
					"usage: draft-park.ts get <title> [--body-only] [--for whatsapp|plain] [--copy] [--no-footer]",
				);
			const full = htmlToText(getBodyByTitle(folder, title));
			// --for and --copy both imply the SENDABLE text: rendering the title heading and the
			// provenance footer for a channel, or onto the clipboard, is never what anyone wants.
			const wantsSendable = bodyOnlyFlag || channel !== "" || copyToClipboard;
			let text = wantsSendable ? bodyOnly(full) : collapseBlanks(full);
			if (wantsSendable && text.trim() === "")
				die(
					`✗ the draft "${title}" has no sendable text below its title — nothing was printed or copied`,
				);
			if (channel !== "") {
				const render = CHANNEL_RENDERERS[channel];
				if (!render)
					die(
						`✗ unknown --for channel '${channel}'; known: ${Object.keys(CHANNEL_RENDERERS).join(", ")}`,
					);
				const rendered = render(text);
				text = rendered.text;
				// stderr, so stdout stays exactly the sendable bytes for piping and --copy.
				for (const w of rendered.warnings) console.error(`⚠ ${w}`);
			}
			if (wantsSendable) {
				try {
					// The BODY must never carry a footer of its own (a stray or quoted one); the note's real
					// footer is then attached once, at the end, unless --no-footer.
					assertNoProvenanceLeak(text);
					if (!noFooter) text = withFooter(text, full);
				} catch (e) {
					die(`✗ REFUSING: ${(e as Error).message}`);
				}
			}
			if (copyToClipboard) {
				// Removes the hand-copy step that leaked the footer into a client group. Announced on
				// stderr rather than done quietly: the clipboard is global state, and silently replacing
				// whatever the human had copied is its own small betrayal.
				const p = spawnSync("pbcopy", { input: text });
				if (p.status !== 0)
					die(
						"✗ pbcopy failed — the text was NOT copied; paste manually from the printed output",
					);
				console.error(
					`✓ ${text.length} chars copied to the clipboard — your previous clipboard contents were replaced`,
				);
			}
			console.log(text);
			break;
		}
		case "list": {
			const listing = runOsaOrDie(OSA_LIST, [folder]);
			// OSA_LIST reports a missing folder as text; to a script that read as a one-note listing.
			if (listing.startsWith("(folder not found:")) die(`✗ ${listing}`);
			console.log(listing);
			break;
		}
		case "sticky": {
			if (!title) die("usage: draft-park.ts sticky <title>");
			const plain = `Draft (edit in Notes -> ${folder} -> ${title})\n\n${htmlToText(getBodyByTitle(folder, title))}`;
			// Stickies is fed by pasting, so a failed pbcopy would paste whatever was already on the
			// clipboard and label it as this draft.
			if (spawnSync("pbcopy", [], { input: plain }).status !== 0)
				die("✗ pbcopy failed — nothing was mirrored to Stickies");
			const gui = `tell application "Stickies" to activate
delay 0.6
tell application "System Events" to tell process "Stickies"
  keystroke "n" using command down
  delay 0.4
  keystroke "v" using command down
end tell`;
			const r = spawnSync("osascript", ["-"], { input: gui, encoding: "utf8" });
			if (r.status !== 0) {
				console.log(
					"Stickies mirror failed (grant Accessibility). Notes copy is authoritative.",
				);
			} else {
				console.log(
					`Mirrored to Stickies (view-only). Edit the real draft in Notes -> ${folder} -> ${title}.`,
				);
			}
			break;
		}
		default:
			die(USAGE);
	}
}

// Only run the CLI when executed directly (bun draft-park.ts …), not when imported by tests.
if (import.meta.main) {
	try {
		main();
	} catch (e) {
		// A failed conversion must stop the run loudly: its old silent "" read as a lost note.
		if (e instanceof HtmlToTextError) die(`✗ ${e.message}`);
		throw e;
	}
}
