#!/usr/bin/env bun
/**
 * gmail-draft — the CANONICAL Gmail draft builder (create/replace, reply-threaded, wrap-immune).
 *
 * WHY THIS EXISTS (regression 2026-07-23): Gmail's drafts API RE-ENCODES ingested raw messages and
 * HARD-FOLDS long text/plain lines at ~72-76 cols — so any draft built from prose (especially prose
 * a markdown formatter hook has wrapped) shows forced mid-paragraph line breaks in the compose
 * window. The cure is structural, not cosmetic: build the draft the way Gmail's own composer does —
 * multipart/alternative with a text/html part (source newlines never render; paragraphs reflow).
 * Enforced by the global PreToolUse guard `../hooks/gmail-draft-guard.sh` (ad-hoc drafts API calls are blocked).
 *
 * USAGE
 *   bun ~/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts \
 *     --account <tokenbase>                   # token base name in ~/.claude/tools/gmail-tokens/ (or GMAIL_DRAFT_ACCOUNT)
 *     --body /path/to/body.md                 # the body text (markdown-ish; see conversion rules)
 *     --from 'Jane Doe <alias@example.com>' \
 *     [--reply-to <messageId>]                # thread as a reply to this Gmail message id
 *     [--to a@b]... [--cc c@d]... [--subject '…']   # required unless --reply-to supplies them
 *     [--replace <draftId>]                   # delete this stale draft after creating the new one
 *     [--prune-superseded]                    # delete every earlier version this draft repeats (see LINGERING)
 *     [--html /path/to/body.html]             # AUTHORED html part (see AUTHORED HTML below)
 *     [--attach /path/to/file]...             # repeatable; file attachments (see ATTACHMENTS below)
 *     [--github-repo OWNER/REPO]              # bare #N links to this repo; its links read #N (see GITHUB LINKS)
 *     [--github-reader LOGIN]...              # repeatable; GitHub login of everyone who will open the links
 *     [--github-access-ok '<reason>']         # make the draft although a reader cannot open a private repo
 *     [--no-github-access-note]               # never add the access paragraph
 *     [--dry-run]                             # every check, no draft
 *     [--request-exception FILE]              # with --dry-run: what the owner is asked to allow once (docs/sender-rules.md)
 *     [--sender-exception FILE]               # what the owner has signed for exactly this mail
 *     [--google-authuser EMAIL]               # Google file links open in this signed-in account (see GOOGLE ACCOUNT LINKS)
 *
 * Every word has to be known (`gmail-cli/lib/arguments.ts`): an extra word, an unknown flag, a flag without its value and
 * a second value for a flag that takes one are refused before anything is read. `--flag=value` is `--flag value`.
 *
 * REPLYING TO SOMEONE (the house style): quote each passage you answer VERBATIM in its own `> `
 * block and answer it underneath. The HTML part renders every such block as a styled quotation
 * (see QUOTE_BLOCK_STYLE), so the reader sees at a glance whose words are whose.
 *
 * EVERY VERBATIM QUOTATION IS ITALIC (2026-12-03): a `>` block already is (QUOTE_BLOCK_STYLE). A
 * quotation inside a sentence is marked with HTML's inline-quotation element around its quote marks,
 * `#12 says <q>"It needs her yes"</q>`, and the html part reads `#12 says "<i>It needs her yes</i>"`
 * while the plain part reads `#12 says "It needs her yes"`; the marker reaches neither. Ordinary quote
 * marks are never touched. A stray `<q>`, or one without its quote marks, is refused before any
 * network call; code spans are exempt. Rules and rationale: `gmail-cli/lib/inline-quotes.ts`. The
 * read-back (findQuotationProblems) proves on the STORED draft that each marked quotation sits in
 * `<i>`, each `<blockquote>` is italic, and no marker leaked into either part.
 *
 * BODY CONVERSION (deliberately minimal + predictable, not a full markdown renderer):
 *   - Blank-line-separated blocks become paragraphs; single newlines INSIDE a block are unwrapped
 *     to spaces (this is what defeats formatter-wrapped sources).
 *   - A LIST is `- `, `* `, `+ ` or `• ` at the start of a line, or numbers or letters in SEQUENCE (`1. 2.`,
 *     `a. b.`, `i. ii.`). A lone "Dr.", "OK.", "No." or "1." opening a line is prose. The rule and its
 *     evidence: `body-lists.ts`. Before upload findListProblems compares the finished html with the body:
 *     the same number of list items, and a paragraph opening with a greeting or title is a <p>.
 *   - HTML part: paragraphs → <p>; lists → <ul>, or <ol> when numbered; http(s) URLs auto-linked; **bold**, *italic* or _italic_, and `code`
 *     → real rich text (identifier-safe, see renderInlineEmphasis); everything entity-escaped first.
 *   - Named links `[link text](https://…)` → `<a href="URL">link text</a>`, so a long address never
 *     shows in the body. Only http://, https:// and mailto: targets are linked; any other scheme
 *     (javascript:, data:, file:, a relative path) leaves the whole `[text](target)` as literal text.
 *     A target may contain one level of BALANCED parentheses (`…/Parser_(software)`); an unbalanced
 *     `)` ends the target, and a target with whitespace is not a link. The URL inside a named link
 *     is never auto-linked a second time. See MARKDOWN_LINK_PATTERN.
 *   - text/plain part: the same text with the emphasis markers dropped; a named link becomes
 *     `link text (URL)` (just the text when it IS the address), so a plain-text reader still has it.
 *   - text/plain part: the same unwrapped paragraphs (long lines — Gmail may fold THAT part, but
 *     Gmail's editor uses the HTML part, so the visible draft reflows correctly).
 *
 * AUTHORED HTML (--html, 2026-10-12): for a designed email (styled quotation cards, section rules,
 * per-speaker accents) that the minimal converter above cannot express. The file becomes the
 * text/html part VERBATIM; --body still supplies the text/plain part. Before anything is uploaded the
 * html is refused (`findAuthoredHtmlProblems`) if it carries script, iframe/frame, object/embed/
 * applet, form, link, base or <meta http-equiv>, an event-handler attribute, a javascript:/vbscript:/
 * data: URL, loads anything external (src, srcset, background, url()), exceeds Gmail's ~102 KB
 * clipping size, or is missing any word of the --body text in order (each link's href counts where
 * the plain part writes `text (URL)`), so the two parts cannot say different things. The refusal
 * runs before any token or network call. After upload, the html part Gmail stored must
 * equal the file (CRLF-normalised); the forced-line-break check is not applied, because a break in
 * authored html is the author's choice, not a converter's accident.
 *
 * ATTACHMENTS (--attach, 2026-10-30): each file becomes a base64 part of a multipart/mixed message
 * whose first part is the usual multipart/alternative body, so quotes stay styled and the files
 * travel with them. A missing or empty file, or more than 25 MB in total (Gmail's message limit), is
 * refused before any token or network call. After upload, every attachment Gmail stored is
 * downloaded and its SHA-256 compared with the file that was sent. Before this flag existed the only
 * way to put a file on a styled draft was Gmail's web compose, which also rewrote the plain part.
 * Without --attach the message is byte-for-byte what it was before.
 *
 * GITHUB LINKS (2026-11-25; code in `github-links.ts`). Most issue links we send are in PRIVATE
 * repositories, and GitHub answers a reader without access with a plain 404, not "request access",
 * so a link that cannot open looks like a broken email. Three behaviours, all before any Gmail call:
 *   1. References become short text links on the raw body, so both parts agree: a bare
 *      `https://github.com/OWNER/REPO/issues/N` (or /pull/N) → `[#N](URL)` when OWNER/REPO is
 *      --github-repo, else `[OWNER/REPO#N](URL)`; `OWNER/REPO#N` in prose → a link; a bare `#N` →
 *      a link ONLY with --github-repo. Untouched: `>` quotations, code spans and ``` fences, existing
 *      named links, and anything that is part of a longer token (`abc#12`, `#12a`, `#fff`). The plain
 *      part reads `#N (URL)`. Skipped with --html (the authored part is verbatim).
 *   2. Every repository the body links to (any github.com/OWNER/REPO address, quotations included)
 *      is looked up with `gh` (bounded, killed by PID on timeout): visibility, then for a private or
 *      internal one each --github-reader's permission (read is enough to comment and review) and the
 *      pending invitations. Each reader is can-comment, invited-pending, invitation-expired (7-day lapse; refused), no-access or unknown. The run
 *      REFUSES (exit 1, nothing uploaded) when a private repo is linked and no --github-reader was
 *      given, or a reader has no access or could not be verified; --github-access-ok '<reason>'
 *      proceeds knowingly. invited-pending is warned about, not refused. gh missing or signed out:
 *      everything `unknown`, a warning, no refusal, and the access note is added to be safe.
 *   3. When a private (or unknown) repo is linked and no paragraph already mentions access or an
 *      invitation together with GitHub/links/issues (see hasGithubAccessRemark), GITHUB_ACCESS_NOTE
 *      is added before the provenance footer (`Parked by…` / `via Claude Code…`) and any sign-off.
 *      With a pending invitation the remark must mention the invitation. --no-github-access-note
 *      suppresses it; with --html a missing remark is a refusal, since the html cannot be edited.
 *
 * GOOGLE ACCOUNT LINKS (--google-authuser, 2026-11-25; code in `google-authuser.ts`). A recipient who
 * reads mail in a personal Google account but opens the organisation's files in a work account lands
 * in the wrong account from a Docs or Drive link and asks for access from the personal one. Google's
 * web apps honour `authuser=<email>`, which opens the link in that signed-in account. With the flag,
 * before conversion, every link to docs, drive, sheets, slides, forms, sites, script, calendar and
 * meet.google.com (bare, `<…>` or a named-link target) gets `authuser=EMAIL`, replacing any existing
 * one; the rest of the query and the fragment are kept, the parameter goes before `#`, and `@` stays
 * readable. Untouched: mail.google.com (it pins a mailbox itself), other hosts, `>` quotations, code
 * spans and ``` fences. The plain part reads `text (URL)` with the new URL. Skipped with --html (the
 * authored part is verbatim; a warning says so). Given twice, the values must agree.
 *
 * LINGERING DRAFTS (2026-11-21): after the draft is verified, every other draft in the account is
 * read and compared with it (`lingering-drafts.ts`). A draft from the same sender to a shared
 * recipient with the same subject (Braille Tally cells, "Re:" and case ignored) is an earlier
 * version: it is deleted with --prune-superseded, and otherwise the run exits 3 naming it. A draft
 * from the same sender to a shared recipient with a different subject is listed as `related` on
 * stderr and in the JSON, for a person to judge; `gmail-drafts-audit.ts --keep <ids>` sweeps those.
 * New messages (not replies) each start their own thread, so the per-thread check below cannot see
 * an earlier copy of one; this check is what does.
 *
 * OUTPUT: one JSON line {draftId, threadId, account, replaced, attachments, pruned, superseded,
 * related, lingeringCheck, githubAccess: {repos: {"owner/repo": {visibility, readers: {login: status},
 * notes}}, privateRepos, accessOk}, accessNote: present|appended|suppressed|not-needed,
 * googleAuthuser: {email, links} | null} —
 * machine-readable per CLI-first doctrine.
 * GOOGLE'S MCP ROUTE (2026-12-28; `gmail-cli/lib/route.ts`): for an account set to `google-mcp` the same
 * command makes the draft through Google's Gmail MCP server. Google writes the sender and the reply headers,
 * so `notes` (stderr and JSON) say what was read back: whether the reply link is confirmed, whether the owner
 * must choose the sender in Gmail, and that attachments were not verified. --replace makes a
 * new draft and leaves the old one (exit 3 while it is there), and --prune-superseded can only name the drafts,
 * because Google offers no way to delete one.
 *
 * EXIT: 0 done and clean · 1 failed (nothing to rely on) · 3 draft made and verified, but earlier
 * versions still linger (listed in `superseded`) · 4 draft made and verified, but the lingering
 * check could not read or check the Drafts folder · 5 --reply-to a private thread, no draft made ·
 * 6 private-address list unreadable · 7 --reply-to a thread that could not be checked, no draft made ·
 * 9 refused by the sender rules (gmail-cli/lib/sender-rules.ts), no draft made.
 */

import { describe as describeDraft, droppedLine, findLingering, listDraftMeta, withoutPrivateThreads } from "./lingering-drafts.ts";
import {
  PRIVATE_LIST_EXIT,
  PrivateMessageError,
  RunStoppedError,
  ApprovalNeededError,
  ClosedLabelsError,
  IncompleteAnswerError,
  UncheckedThreadError,
  assertStillOpen,
  assertMessageNotPrivate,
  gmailHttpError,
  gmailJson,
  READER_LINE,
  assertDraftMayGo,
  forReader,
  loadPrivateAddresses,
  privateThreadsOrThrow,
  restThreadSource,
  screeningRun,
  withheldLine,
  type MessageRef,
  type PrivateAddresses,
  type ThreadSource,
} from "./gmail-cli/lib/private-addresses.ts";
import { getTokenPath } from "./gmail-cli/lib/config.ts";
import { RouteCannotError, oldDraftStays, openMcpMailbox, type McpMailbox } from "./gmail-cli/lib/google-mcp.ts";
import { ClosedLabels } from "./gmail-cli/lib/closed-labels.ts";
import { AddressError, addressesAsked, entriesOf } from "./gmail-cli/lib/addresses.ts";
import { ArgumentError, atMost, readArguments, type Arguments, type Flag } from "./gmail-cli/lib/arguments.ts";
import { DropRules, withDropHeaders } from "./gmail-cli/lib/drop-rules.ts";
import { SenderError, checkOutgoing, envelopeLines, envelopeOfDraft, envelopeToShow, guardedGmail, judgeAsked, loadSenderRules, judgeSenders, envelopeOf, type Exception } from "./gmail-cli/lib/sender-rules.ts";
import { exceptionFrom, requestFor, type SignedException } from "./gmail-cli/lib/sender-exception.ts";
import { readMime } from "./gmail-cli/lib/mime.ts";
import { RouteConfigError, closedLabelsOf, dropsOf, readsOf, routeOf, signInOf } from "./gmail-cli/lib/route.ts";
import { SignInError } from "./gmail-cli/lib/sign-in-error.ts";
import { assertSafeStart } from "./gmail-cli/lib/start-program.ts";
import { vaultSignIn } from "./gmail-cli/lib/vault-sign-in.ts";
import { GITHUB_LOGIN, GITHUB_REPO_SLUG, prepareGithubLinks } from "./github-links.ts";
import { bodyBlockLines, findBulletedGreetings, findListProblems, isQuoteBlock, listItemFlags, QUOTE_LINE_PATTERN } from "./body-lists.ts";
import { addGoogleAuthuser, GOOGLE_AUTHUSER_EMAIL } from "./google-authuser.ts";
import {
  ESCAPED_INLINE_QUOTE_MARKER,
  INLINE_QUOTE_MARKER,
  literalInlineQuoteMarkers,
  splitInlineQuotes,
} from "./gmail-cli/lib/inline-quotes.ts";

interface Args {
  account: string;
  body: string;
  from: string;
  replyTo?: string | undefined;
  // `| undefined` is REQUIRED, not noise: tsconfig sets exactOptionalPropertyTypes, under which
  // `to?: string` accepts an ABSENT key but rejects an explicit `undefined`. parseArgs() always
  // supplies every key (get() returns undefined for a missing flag), so the explicit form is the
  // honest type. Latent since the file was written; surfaced 2026-07-29.
  to?: string | undefined;
  cc?: string | undefined;
  /** Each `--to` and `--cc` as it was given, to be checked one by one. */
  recipients: Array<{ flag: string; value: string }>;
  subject?: string | undefined;
  replace?: string | undefined;
  /** Delete every earlier version of this draft that the lingering check finds. */
  pruneSuperseded: boolean;
  html?: string | undefined;
  /** Every `--attach` value, in the order given. Empty when the flag is absent. */
  attach: string[];
  /** `--github-repo OWNER/REPO`: the repository a bare `#N` refers to, and whose links read `#N`. */
  githubRepo?: string | undefined;
  /** Every `--github-reader LOGIN`: the people who will open the GitHub links. */
  githubReaders: string[];
  /** `--github-access-ok '<reason>'`: make the draft although a reader may not open a private repo's links. */
  githubAccessOk?: string | undefined;
  /** `--no-github-access-note`: never add the access paragraph. */
  noGithubAccessNote: boolean;
  /** `--google-authuser EMAIL`: Google web-app links open in this signed-in account. */
  googleAuthuser?: string | undefined;
  /** `--dry-run`: every check, no draft. */
  dryRun: boolean;
  /** `--request-exception FILE`, with --dry-run: where to write what the owner is asked to allow once. */
  requestException?: string | undefined;
  /** `--sender-exception FILE`: what the owner has signed for exactly this mail. */
  senderException?: string | undefined;
}

export const USAGE =
  "usage: gmail-draft.ts --account <tokenbase> --body <file> --from '<Name <addr>>' [--reply-to <msgId>] [--to …]... [--cc …]... [--subject …] [--replace <draftId>] [--prune-superseded] [--html <file.html>] [--attach <file>]... [--github-repo <owner/repo>] [--github-reader <login>]... [--github-access-ok '<reason>'] [--no-github-access-note] [--google-authuser <email>] [--dry-run [--request-exception <file>]] [--sender-exception <file>]";

const FLAGS: Record<string, Flag> = {
  account: { value: "a token base name" },
  body: { value: "a file path" },
  from: { value: "an address" },
  "reply-to": { value: "a message id" },
  to: { value: "an address", many: true },
  cc: { value: "an address", many: true },
  subject: { value: "a text" },
  replace: { value: "a draft id" },
  "prune-superseded": {},
  html: { value: "a file path" },
  attach: { value: "a file path", many: true },
  "github-repo": { value: "OWNER/REPO" },
  "github-reader": { value: "a GitHub login", many: true },
  "github-access-ok": { value: "a reason" },
  "no-github-access-note": {},
  "google-authuser": { value: "an email address", many: true },
  "dry-run": {},
  "request-exception": { value: "a file path" },
  "sender-exception": { value: "a file path" },
};

/** Parse the command line. Throws with USAGE when a word is not known or a required flag is missing (main prints it and exits 1). */
export function parseArgs(argv: string[] = process.argv): Args {
  let given: Arguments;
  try {
    given = readArguments(argv.slice(2), FLAGS);
    atMost(0, given.words);
  } catch (e) {
    throw e instanceof ArgumentError ? new Error(`REFUSED: ${e.message}. No draft was made.\n${USAGE}`) : e;
  }
  const account = given.one("account") ?? process.env.GMAIL_DRAFT_ACCOUNT;
  const body = given.one("body");
  const from = given.one("from");
  if (!account || !body || !from) throw new Error(USAGE);
  if (given.has("request-exception") && !given.has("dry-run")) throw new Error(`--request-exception goes with --dry-run\n${USAGE}`);
  // The owner is shown the plain text; an authored html part could say something else.
  if ((given.has("request-exception") || given.has("sender-exception")) && given.has("html")) throw new Error(`a mail with an exception cannot have an authored --html part\n${USAGE}`);
  const githubReaders = [...new Set(given.all("github-reader"))];
  const badLogin = githubReaders.find((l) => !GITHUB_LOGIN.test(l));
  if (badLogin !== undefined) throw new Error(`--github-reader ${JSON.stringify(badLogin)} is not a GitHub login\n${USAGE}`);
  const githubRepo = given.one("github-repo");
  if (githubRepo !== undefined && !GITHUB_REPO_SLUG.test(githubRepo)) throw new Error(`--github-repo ${JSON.stringify(githubRepo)} is not OWNER/REPO\n${USAGE}`);
  const authusers = [...new Set(given.all("google-authuser"))];
  if (authusers.length > 1) throw new Error(`--google-authuser was given different addresses (${authusers.join(", ")}); a link opens in one account\n${USAGE}`);
  const googleAuthuser = authusers[0];
  if (googleAuthuser !== undefined && !GOOGLE_AUTHUSER_EMAIL.test(googleAuthuser)) throw new Error(`--google-authuser ${JSON.stringify(googleAuthuser)} is not an email address\n${USAGE}`);
  return {
    account,
    body,
    from,
    replyTo: given.one("reply-to"),
    to: given.all("to").join(", ") || undefined,
    cc: given.all("cc").join(", ") || undefined,
    recipients: ["to", "cc"].flatMap((flag) => given.all(flag).map((value) => ({ flag: `--${flag}`, value }))),
    subject: given.one("subject"),
    replace: given.one("replace"),
    pruneSuperseded: given.has("prune-superseded"),
    html: given.one("html"),
    attach: given.all("attach"),
    githubRepo,
    githubReaders,
    githubAccessOk: given.one("github-access-ok"),
    noGithubAccessNote: given.has("no-github-access-note"),
    googleAuthuser,
    dryRun: given.has("dry-run"),
    requestException: given.one("request-exception"),
    senderException: given.one("sender-exception"),
  };
}

// ── attachments ──

/** One file to attach: its name as the recipient sees it, its MIME type, and its exact bytes. */
export interface Attachment {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** Gmail refuses a message larger than this (attachments included, before base64 inflation). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/**
 * Guess a MIME type from the file extension; anything unknown is `application/octet-stream`, which
 * Gmail shows as a plain download. The same table as `gmail-cli/lib/gmail-drafts.ts`, copied rather
 * than imported because this script deliberately imports no package (only its siblings `body-lists.ts`, `lingering-drafts.ts`, `github-links.ts`, `google-authuser.ts` and `gmail-cli/lib/inline-quotes.ts`, which have none): it must run with bare `bun` on a
 * machine where the CLI's node_modules are missing (plugin updates delete them).
 */
export function guessMimeType(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    pdf: "application/pdf",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    html: "text/html",
    htm: "text/html",
    csv: "text/csv",
    xml: "application/xml",
    zip: "application/zip",
    gz: "application/gzip",
    tar: "application/x-tar",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    wav: "audio/wav",
  };
  return map[ext] ?? "application/octet-stream";
}

/**
 * Read every `--attach` file. Runs BEFORE any token or network call, so a bad path costs nothing.
 * Throws naming each missing or empty file, or the total when it exceeds MAX_ATTACHMENT_BYTES.
 */
export async function loadAttachments(paths: string[]): Promise<Attachment[]> {
  const problems: string[] = [];
  const out: Attachment[] = [];
  for (const path of paths) {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      problems.push(`not found: ${path}`);
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length === 0) {
      problems.push(`empty file: ${path}`);
      continue;
    }
    const filename = path.split("/").pop() ?? path;
    out.push({ filename, mimeType: guessMimeType(filename), bytes });
  }
  const total = out.reduce((n, a) => n + a.bytes.length, 0);
  if (total > MAX_ATTACHMENT_BYTES) problems.push(`attachments total ${total} bytes, over Gmail's ${MAX_ATTACHMENT_BYTES}-byte message limit`);
  if (problems.length > 0) throw new Error(`REFUSED --attach:\n  ${problems.join("\n  ")}`);
  return out;
}

/**
 * Read --body (and --html) and produce the two parts. Pure apart from reading the two files, and
 * run BEFORE any token or network call, so a refused --html costs nothing and is testable offline.
 * Throws `REFUSED --html …` naming every problem when the authored part may not be uploaded.
 */
export async function loadDraftParts(
  args: Pick<Args, "body" | "html">,
  bodyText?: string,
): Promise<{ plain: string; html: string; authoredHtml?: string; blocks: BodyBlock[] }> {
  // bodyText: the body after the GitHub step (prepareGithubLinks); the file is read when it is absent.
  const source = bodyText ?? (await Bun.file(args.body).text());
  const blocks = splitBodyIntoBlocks(source);
  // Throws on a stray or unmarked inline quotation (splitInlineQuotes), before any network call.
  const plain = blocksToPlainText(blocks);
  if (args.html === undefined) {
    const html = blocksToHtml(blocks);
    const quoteProblems = findQuotationProblems(html, plain, blocks);
    if (quoteProblems.length > 0) throw new Error(`REFUSED: quotations would not render as the house style requires:\n  ${quoteProblems.join("\n  ")}`);
    const listProblems = findListProblems(html, source, visibleTextOfHtml, escapeAndLinkify);
    if (listProblems.length > 0) throw new Error(`REFUSED: the html part shows a list the body does not have, or the reverse:\n  ${listProblems.join("\n  ")}`);
    return { plain, html, blocks };
  }
  const authoredHtml = await Bun.file(args.html).text();
  const problems = [...findAuthoredHtmlProblems(authoredHtml, plain), ...findQuotationProblems(authoredHtml, plain, blocks, true), ...findBulletedGreetings(authoredHtml, source, visibleTextOfHtml, escapeAndLinkify)];
  if (problems.length > 0) throw new Error(`REFUSED --html ${args.html}:\n  ${problems.join("\n  ")}`);
  return { plain, html: authoredHtml, authoredHtml, blocks };
}

const TOKENS_DIR = `${process.env.HOME}/.claude/tools/gmail-tokens`;

export async function accessToken(account: string, waitMs = 15_000): Promise<string> {
  assertSafeStart();
  const tok = await Bun.file(getTokenPath(account)).json();
  const app = await Bun.file(`${TOKENS_DIR}/${account}.app-credentials.json`).json().catch(() => ({}));
  const clientId = tok.client_id ?? app.client_id;
  const clientSecret = tok.client_secret ?? app.client_secret;
  if (!clientId || !clientSecret || !tok.refresh_token) throw new Error(`token files for '${account}' missing client_id/client_secret/refresh_token`);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: tok.refresh_token, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(waitMs),
  }).catch((e: Error) => {
    throw e.name === "TimeoutError" ? new Error(`the sign-in: no answer from Google within ${waitMs / 1000} seconds; try again`) : e;
  });
  if (!res.ok) throw new Error(`token refresh failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** A request with the sender rules in it (gmail-cli/lib/sender-rules.ts): it makes drafts, and sends or overwrites nothing. */
export const api = (at: string, path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> =>
  guardedGmail((p, m, b) => request(at, p, m, b))(path, method, body);

/** The bare request. Only for the two guarded ways above and below. */
async function request(at: string, path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${at}`, "content-type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, init);
  if (!res.ok) throw await gmailHttpError(res, method);
  return method === "DELETE" ? {} : gmailJson(res);
}

/** A request to Gmail by its REST path, over whichever route the account has. */
export type Call = (path: string, method?: string, body?: unknown) => Promise<Record<string, unknown>>;

export interface Connection {
  call: Call;
  source: ThreadSource;
  /** Set when the account's route is `google-mcp`. */
  mailbox?: McpMailbox;
}

/** What the closed labels need to know, over the REST paths. */
const labelAnswers = (call: Call) => ({
  all: async () => ((await call(`labels?fields=${encodeURIComponent("labels(id,name)")}`)).labels ?? []) as Array<{ id: unknown; name: unknown }>,
  sent: async () => {
    const found: Record<string, unknown> = await call(`messages?labelIds=SENT&includeSpamTrash=true&maxResults=1&fields=${encodeURIComponent("messages(id)")}`).catch((e: unknown) => {
      if (e instanceof IncompleteAnswerError && e.noContent) return {}; // no sent message
      throw e;
    });
    const [m] = (found.messages ?? []) as Array<{ id: string }>;
    return m ? [await call(`messages/${m.id}?format=minimal&fields=${encodeURIComponent("id,labelIds")}`)] : [];
  },
});

/** Sign in to an account and reach it over the route its settings name (gmail-cli/lib/route.ts). */
export async function connect(account: string, list: PrivateAddresses | null, exception?: Exception): Promise<Connection> {
  const route = routeOf(account); // before the sign-in, so that a broken setting sends nothing
  const reads = readsOf(account);
  forReader(list, reads); // the same for a reader that does not fit the list
  const at = (await vaultSignIn(account))?.access ?? (await accessToken(signInOf(account)));
  if (route === "google-mcp") {
    const mailbox = openMcpMailbox(account, async () => at, list);
    return { call: (path, method, body) => mailbox.rest(path, method, body), source: mailbox.source, mailbox };
  }
  const call: Call = guardedGmail((path, method, body) => request(at, path, method, body), exception);
  const names = closedLabelsOf(account);
  const drops = dropsOf(account);
  return { call, source: restThreadSource(call, names.length > 0 ? new ClosedLabels(names, labelAnswers(call)) : undefined, drops && new DropRules(drops), reads) };
}

// ── body conversion ──

/** One rendered block: reflowed prose, a verbatim quotation, or a list whose items must each keep their own line. */
export type BodyBlock =
  | { kind: "prose"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "list"; leadIn: string | null; items: string[] };

/**
 * THE QUOTATION CONVENTION (the marker itself is QUOTE_LINE_PATTERN in `body-lists.ts`). When a draft
 * quotes someone (their own words, from a message being answered or any other source), it quotes them VERBATIM, one `> ` block per passage, never paraphrased inside the
 * marker. The text/plain part keeps the `> ` prefix (the plain-text mail convention); the text/html
 * part renders the passage as a <blockquote> in its own colour with a left bar, so the reader can tell
 * at a glance whose words are whose. A block counts as a quotation only when EVERY line of it carries
 * the marker; a block that merely contains a `>` (an arrow, a comparison) stays prose.
 *
 * Inline because Gmail drops <style> blocks; muted purple, italic, with a left bar.
 */
export const QUOTE_BLOCK_STYLE =
  "margin:0 0 12px 0;padding:2px 0 2px 12px;border-left:3px solid #8e44ad;color:#6c3483;font-style:italic";

/**
 * Split the body into blocks, unwrapping prose but PRESERVING list structure.
 *
 * WHY THIS IS NOT JUST "unwrap every newline" (regression found 2026-07-29)
 * ------------------------------------------------------------------------
 * It used to be. Every blank-line block had its internal newlines replaced with spaces, which is
 * correct and necessary for prose — it is what makes the draft immune to a formatter having
 * hard-wrapped the source. But it silently destroyed every list. A nine-item question checklist,
 * written one item per line, arrived in the recipient's inbox as a single run-on paragraph:
 *
 *     - Q1 - OWNER - Do you want... - Q2 - EITHER - "second phase"... - Q3 - EITHER - ...
 *
 * That is worse than ugly. The whole point of that checklist was to let two busy clients answer by
 * number without reading the message twice, and collapsing it removed exactly the structure that made
 * it usable. Five separate lists in one client email were affected, including the explanation of the
 * five-stage model the message is organised around.
 *
 * THE LEAD-IN CASE, which is the one that is easy to get wrong: a block may begin with a sentence and
 * then continue into a list. Classifying the block by its FIRST line alone would treat the whole thing
 * as prose and fold the items back in. So the block is split at the FIRST list item
 * (`listItemFlags`, body-lists.ts): everything before it reflows as prose, everything from it on renders per item. (The
 * notes-commander engine hit precisely this bug on 2026-07-27 and fixed it the same way; the rule is
 * duplicated here rather than shared because these two engines have no common package.)
 *
 * A wrapped continuation line — indented, no marker — is joined back onto its item, so a long item
 * that a formatter wrapped stays one item.
 */
export function splitBodyIntoBlocks(md: string): BodyBlock[] {
  const blocks: BodyBlock[] = [];
  const blockLines = bodyBlockLines(md);
  const flags = listItemFlags(blockLines);
  for (const [b, lines] of blockLines.entries()) {
    const isItem = flags[b]!;

    if (isQuoteBlock(lines)) {
      const text = lines.map((l) => l.replace(QUOTE_LINE_PATTERN, "")).join(" ").replaceAll(/\s+/g, " ").trim();
      if (text) blocks.push({ kind: "quote", text });
      continue;
    }

    const firstMarkerIndex = isItem.indexOf(true);
    if (firstMarkerIndex === -1) {
      const text = lines.join(" ").replaceAll(/\s+/g, " ").trim();
      if (text) blocks.push({ kind: "prose", text });
      continue;
    }

    const leadInLines = lines.slice(0, firstMarkerIndex);
    const leadIn = leadInLines.join(" ").replaceAll(/\s+/g, " ").trim() || null;

    const items: string[] = [];
    for (const [l, line] of lines.entries()) {
      if (l < firstMarkerIndex) continue;
      if (isItem[l]) {
        items.push(line.trim());
      } else if (items.length > 0) {
        // A wrapped continuation of the previous item, not a new one.
        items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`.replaceAll(/\s+/g, " ");
      }
    }
    blocks.push({ kind: "list", leadIn, items });
  }
  return blocks;
}

/** Render blocks as the text/plain part: prose reflowed, list items one per line. */
export function blocksToPlainText(blocks: BodyBlock[]): string {
  return `${blocks
    .map((b) =>
      b.kind === "quote"
        ? `> ${renderPlainInline(b.text)}`
        : renderPlainInline(b.kind === "prose" ? b.text : [b.leadIn, ...b.items].filter(Boolean).join("\n")),
    )
    .join("\n\n")}\n`;
}

const escapeHtml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
/**
 * A bare http(s) URL, as a SPLIT pattern so the surrounding prose can be escaped separately.
 *
 * Parentheses are deliberately ALLOWED inside the match. RFC 3986 permits them in a path, and the
 * previous character class excluded them, so `https://en.wikipedia.org/wiki/Parser_(software)` linked
 * only as far as `…/Parser` and left `_(software)` as loose text beside a broken link. Where the URL
 * genuinely ends before a paren — prose like "(see https://x.dev/a)" — the trailing paren is removed
 * afterwards by a BALANCE test, which is the only way to tell those two cases apart.
 */
const URL_SPLIT_PATTERN = /(https?:\/\/[^\s<>"'[\]]+)/g;

/** Sentence punctuation that trails a URL in prose and is not part of the address. */
const URL_TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/**
 * Split a matched URL into the address and whatever prose punctuation trailed it.
 *
 * Two passes, because they interact: "…/Foo_(bar)." must lose the full stop and KEEP the paren,
 * while "(see …/a)." must lose both.
 */
function splitUrlFromTrailingProse(raw: string): { url: string; tail: string } {
  let url = raw;
  let tail = "";
  const punctuation = URL_TRAILING_PUNCTUATION.exec(url);
  if (punctuation) {
    tail = punctuation[0];
    url = url.slice(0, -punctuation[0].length);
  }
  // An unbalanced ")" closes a bracket the PROSE opened, not one the URL did.
  while (url.endsWith(")") && (url.match(/\)/g) ?? []).length > (url.match(/\(/g) ?? []).length) {
    url = url.slice(0, -1);
    tail = `)${tail}`;
  }
  return { url, tail };
}

/**
 * Inline markdown emphasis on ALREADY-ESCAPED prose: `**bold**` → <b>, `*italic*` / `_italic_` → <i>,
 * `` `code` `` → <code>.
 *
 * WHY: recipients read the HTML part, so the author's emphasis must arrive as real rich text rather
 * than as literal asterisks.
 *
 * Anchoring keeps technical prose literal: an identifier can never open or close emphasis, so
 * `snake_case_name`, `2*3*4` and `a * b` survive; code spans are lifted out first so markers inside
 * backticks stay verbatim. Same rules as notes-commander's renderMarkup.
 */
export function renderInlineEmphasis(escaped: string): string {
  const codes: string[] = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_m, c: string) => {
    codes.push(c);
    return `\uE000${codes.length - 1}\uE000`;
  });
  s = s.replace(/(^|[^\w*])\*\*(?=\S)([^*]+?)(?<=\S)\*\*(?![\w*])/g, "$1<b>$2</b>");
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^\w])_(?=\S)([^_]+?)(?<=\S)_(?!\w)/g, "$1<i>$2</i>");
  return s.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => `<code>${codes[Number(i)]}</code>`);
}

/** The text/plain twin of renderInlineEmphasis: the markers are dropped, the words kept. */
export function stripInlineEmphasis(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/(^|[^\w*])\*\*(?=\S)([^*]+?)(?<=\S)\*\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]+?)(?<=\S)_(?!\w)/g, "$1$2");
}

/**
 * Escape text and linkify bare URLs in ONE pass over the RAW string.
 *
 * Escaping first and linkifying after runs the matcher over "&amp;" and "&gt;", so a URL written
 * inside angle brackets absorbs a trailing "&gt" into its href. Splitting the raw text and escaping
 * each side separately avoids that class entirely.
 */
export function escapeAndLinkify(text: string): string {
  return splitInlineQuotes(text)
    .map((seg) => (seg.kind === "text" ? escapeAndLinkifyProse(seg.text) : inlineQuoteHtml(seg.open, seg.words, seg.close)))
    .join("");
}

/**
 * One marked inline quotation as html: the author's quote marks stay upright and the words go in
 * `<i>`, the same italic a `>` block gets (see inline-quotes.ts for the convention).
 */
const inlineQuoteHtml = (open: string, words: string, close: string): string =>
  `${escapeHtml(open)}<i>${escapeAndLinkifyProse(words)}</i>${escapeHtml(close)}`;

/** escapeAndLinkify for a stretch with no inline-quotation marker in it. */
function escapeAndLinkifyProse(text: string): string {
  return mapNamedLinks(
    unwrapAutolinks(text),
    (label, url) => `<a href="${escapeHtml(url)}">${renderInlineEmphasis(escapeHtml(label))}</a>`,
    linkifyBareUrlsAndEscape,
  );
}

/** Escape prose and link its bare URLs — the pre-named-link body of escapeAndLinkify. */
function linkifyBareUrlsAndEscape(raw: string): string {
  // Odd indices are the captured URLs; even indices are the prose between them.
  return raw
    .split(URL_SPLIT_PATTERN)
    .map((part, index) => {
      if (index % 2 === 0) return renderInlineEmphasis(escapeHtml(part));
      const { url, tail } = splitUrlFromTrailingProse(part);
      if (!url) return escapeHtml(part);
      const safe = escapeHtml(url);
      return `<a href="${safe}">${safe}</a>${escapeHtml(tail)}`;
    })
    .join("");
}

/**
 * A Markdown autolink `<https://…>` (what formatters turn a bare URL into) is just the URL: without
 * this, the angle brackets reach the recipient as visible text around the link. Also unwraps the
 * CommonMark form `[text](<https://…>)`, which then reads as an ordinary named link.
 */
const unwrapAutolinks = (text: string): string => text.replace(/<(https?:\/\/[^\s<>]+)>/g, "$1");

/**
 * A Markdown named link `[link text](target)`, matched on the RAW (unescaped) text.
 *
 * WHY: a 270-character tracking or sign-in URL pasted bare into a message to a non-technical reader
 * wrapped into five broken-looking lines. A named link shows the words and hides the address.
 *
 * - The text may not contain `[`, `]` or a newline (no nesting, no spanning paragraphs).
 * - The target is one run without whitespace. It may contain ONE level of balanced parentheses, so
 *   `[x](https://en.wikipedia.org/wiki/Parser_(software))` keeps its `(software)`; the first `)`
 *   that does not close a `(` opened inside the target ends it. A target with a nested or unbalanced
 *   `)` is therefore NOT supported: it ends early and the rest stays as prose. Percent-encode such a
 *   paren as `%29` instead.
 * - `?`, `&`, `=`, `%`, `#`, `+`, `@` and any length are fine: nothing in the target is interpreted.
 */
const MARKDOWN_LINK_PATTERN = /\[([^[\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

/** The only targets a named link may point at; anything else stays literal text. */
const LINKABLE_TARGET = /^(?:https?:\/\/[^\s/?#]|mailto:[^\s])/i;

/**
 * Walk `text`, handing each ACCEPTED named link to `onLink` and every other stretch (including a
 * rejected `[text](javascript:…)`, verbatim) to `onProse`. Keeping the link out of `onProse` is what
 * stops the bare-URL autolinker from linking the address inside a named link a second time.
 */
function mapNamedLinks(text: string, onLink: (label: string, url: string) => string, onProse: (raw: string) => string): string {
  let out = "";
  let pending = "";
  let last = 0;
  for (const m of text.matchAll(MARKDOWN_LINK_PATTERN)) {
    const [whole, label = "", url = ""] = m;
    pending += text.slice(last, m.index);
    last = m.index + whole.length;
    if (!LINKABLE_TARGET.test(url)) {
      pending += whole;
      continue;
    }
    out += onProse(pending) + onLink(label, url);
    pending = "";
  }
  return out + onProse(pending + text.slice(last));
}

/**
 * The text/plain twin of escapeAndLinkify: emphasis markers dropped, a named link written as
 * `link text (URL)`. The URL is kept because a plain-text reader has no other way to reach it, and
 * the parenthesised form reads as an aside in a sentence where `text: URL` would not. URLs, named
 * or bare, are shielded from the emphasis stripper so `…/_draft_/…` keeps its underscores.
 */
export function renderPlainInline(text: string): string {
  return splitInlineQuotes(text)
    .map((seg) => (seg.kind === "text" ? renderPlainProse(seg.text) : `${seg.open}${renderPlainProse(seg.words)}${seg.close}`))
    .join("");
}

/** renderPlainInline for a stretch with no inline-quotation marker in it. */
function renderPlainProse(text: string): string {
  return mapNamedLinks(
    unwrapAutolinks(text),
    (label, url) => {
      const words = stripInlineEmphasis(label);
      if (words === url || `mailto:${words}` === url) return words;
      return `${words} (${url})`;
    },
    (raw) =>
      raw
        .split(URL_SPLIT_PATTERN)
        .map((part, index) => (index % 2 === 0 ? stripInlineEmphasis(part) : part))
        .join(""),
  );
}

/**
 * Render blocks as the text/html part.
 *
 * Lists become real `<ul><li>` so the recipient's client lays them out as a list; the leading marker
 * character is stripped because the `<li>` supplies its own bullet. Ordered markers are kept as text
 * inside the item, since the author's numbering (Q1, Q9, (a), (b)) is meaningful and must not be
 * renumbered by the client.
 */
export function blocksToHtml(blocks: BodyBlock[]): string {
  const render = (s: string): string => escapeAndLinkify(s);
  const body = blocks
    .map((b) => {
      if (b.kind === "prose") return `<p>${render(b.text)}</p>`;
      if (b.kind === "quote") return `<blockquote style="${QUOTE_BLOCK_STYLE}">${render(b.text)}</blockquote>`;
      const lead = b.leadIn ? `<p>${render(b.leadIn)}</p>\n` : "";
      // A list numbered "1." "2." throughout becomes a real <ol>, its numbers stripped from the text: left in a
      // <ul>, the reader saw a bullet AND the number ("• 1. …", 2026-11-25). The first number is kept as `start`.
      const numbered = b.items.map((item) => /^\s{0,3}(\d{1,2})[.)]\s+/.exec(item));
      if (numbered.every(Boolean)) {
        const first = Number(numbered[0]![1]);
        // A number that is not the next one ("1." then "3.") is written out, or the client would renumber it. All "1." is
        // Markdown's lazy numbering, meant to count up.
        const values = numbered.map((m) => Number(m![1]));
        const lazy = values.every((v) => v === 1);
        const items = b.items
          .map((item, i) => {
            const jump = !lazy && i > 0 && values[i] !== values[i - 1]! + 1;
            return `<li${jump ? ` value="${values[i]}"` : ""}>${render(item.replace(/^\s{0,3}\d{1,2}[.)]\s+/, ""))}</li>`;
          })
          .join("\n");
        return `${lead}<ol${first === 1 ? "" : ` start="${first}"`}>\n${items}\n</ol>`;
      }
      // An item that keeps its own marker as text ("a.", or "2." among bullets) shows no bullet beside it.
      const items = b.items
        .map((item) => {
          const bullet = /^\s{0,3}[-*+\u2022]\s+/;
          return bullet.test(item) ? `<li>${render(item.replace(bullet, ""))}</li>` : `<li style="list-style-type:none">${render(item)}</li>`;
        })
        .join("\n");
      return `${lead}<ul>\n${items}\n</ul>`;
    })
    .join("\n");
  return `<div dir="ltr">\n${body}\n</div>`;
}

/**
 * Find forced line breaks in the rendered HTML — the defect this whole tool exists to prevent.
 *
 * WHY THIS EXISTS (2026-08-07). Every guard around this builder is PREVENTIVE: use the right tool,
 * from the right copy, with green tests. Not one of them ever looked at the draft that came out. So
 * a correct invocation was trusted and never verified, and the one failure mode the tool is named
 * for — a paragraph arriving with hard breaks mid-sentence — had no detector anywhere in the stack.
 * On 2026-08-07 a client email was staged three times with exactly that defect; each time it was
 * caught by a human reading the compose window, which is not a control.
 *
 * THE INVARIANT, from `blocksToHtml`: newlines separate TAGS (`</p>\n<ul>`, `</li>\n<li>`) and never
 * appear INSIDE a `<p>` or `<li>` text run, because prose blocks are reflowed to a single line
 * before rendering. So a newline inside a text run means the source's hard wrapping survived, and a
 * `<br>` means something injected an explicit break. Either is the bug.
 *
 * Pure and exported so the suite can exercise it in both directions without touching the network.
 */
const snippetForViolation = (s: string): string => {
  const flat = s.replace(/\n/g, "\\n");
  return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
};

export function findForcedLineBreaksInRenderedHtml(html: string): string[] {
  const violations: string[] = [];

  if (/<br\b/i.test(html)) {
    violations.push(`explicit <br> in rendered HTML — this builder never emits one: ${snippetForViolation(/.{0,40}<br\b.{0,40}/is.exec(html)?.[0] ?? "")}`);
  }
  for (const tag of ["p", "li", "blockquote"] as const) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gi");
    for (const m of html.matchAll(re)) {
      if (m[1]?.includes("\n")) {
        violations.push(`newline inside <${tag}> — source hard-wrapping survived into the render: ${snippetForViolation(m[1])}`);
      }
    }
  }
  return violations;
}

// ── every verbatim quotation is italic (2026-12-03) ──

/** What the parts must show for the quotations in these blocks: each marked inline quotation, rendered both ways. */
export interface InlineQuoteExpectation {
  /** The quote marks and the words as html, WITHOUT the italic tag, so the checker adds `<i>`/`<em>` itself. */
  openHtml: string;
  wordsHtml: string;
  closeHtml: string;
  /** The quotation as the plain part must read it, quote marks included. */
  plain: string;
}

export function inlineQuoteExpectations(blocks: BodyBlock[]): { quotes: InlineQuoteExpectation[]; literalMarkers: number } {
  const texts = blocks.flatMap((b) => (b.kind === "list" ? [b.leadIn ?? "", ...b.items] : [b.text]));
  const quotes: InlineQuoteExpectation[] = [];
  let literalMarkers = 0;
  for (const text of texts) {
    const segments = splitInlineQuotes(text);
    literalMarkers += literalInlineQuoteMarkers(segments);
    for (const seg of segments) {
      if (seg.kind === "quote") {
        quotes.push({
          openHtml: escapeHtml(seg.open),
          wordsHtml: escapeAndLinkifyProse(seg.words),
          closeHtml: escapeHtml(seg.close),
          plain: `${seg.open}${renderPlainProse(seg.words)}${seg.close}`,
        });
      }
    }
  }
  return { quotes, literalMarkers };
}

const countOf = (haystack: string, needle: string): number => (needle === "" ? 0 : haystack.split(needle).length - 1);
const countMatches = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

/**
 * Prove the convention on the parts as built AND as Gmail stored them: every `>` block's
 * <blockquote> is italic, every marked inline quotation sits in `<i>` in the html and keeps its
 * quote marks in the plain part, and no `<q>` marker reached either part (a `<q>` written inside a
 * code span is literal text and is allowed, in `<code>` in the html and as many times in the plain
 * part as the body has it). `authoredHtml` skips the html checks: an authored part is the author's,
 * and a real `<q>` element is legitimate html there. Whitespace in the plain part is compared
 * collapsed, because Gmail may fold that part's long lines. Pure; returns one line per problem.
 */
export function findQuotationProblems(html: string, plain: string, blocks: BodyBlock[], authoredHtml = false): string[] {
  const problems: string[] = [];
  const { quotes, literalMarkers } = inlineQuoteExpectations(blocks);
  const want = new Map<string, InlineQuoteExpectation & { n: number }>();
  for (const q of quotes) {
    const key = `${q.openHtml}${q.wordsHtml}${q.closeHtml}\u0000${q.plain}`;
    const prev = want.get(key);
    want.set(key, { ...q, n: (prev?.n ?? 0) + 1 });
  }
  if (!authoredHtml) {
    for (const m of html.matchAll(/<blockquote\b[^>]*>/gi)) {
      if (!/font-style\s*:\s*italic/i.test(m[0])) problems.push(`a > quotation is not italic: ${snippetForViolation(m[0])}`);
    }
    for (const q of want.values()) {
      const found = ["i", "em"].reduce((n, tag) => n + countOf(html, `${q.openHtml}<${tag}>${q.wordsHtml}</${tag}>${q.closeHtml}`), 0);
      if (found < q.n) {
        problems.push(`inline quotation not in <i> or <em> in the html part (${found} of ${q.n}): ${snippetForViolation(`${q.openHtml}${q.wordsHtml}${q.closeHtml}`)}`);
      }
    }
    const outsideCode = html.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, "");
    const leaked = countMatches(outsideCode, INLINE_QUOTE_MARKER) + countMatches(outsideCode, ESCAPED_INLINE_QUOTE_MARKER);
    if (leaked > 0) problems.push(`${leaked} inline-quotation marker(s) (<q> or </q>) leaked into the html part`);
  }
  const flatPlain = plain.replace(/\s+/g, " ");
  for (const q of want.values()) {
    const found = countOf(flatPlain, q.plain.replace(/\s+/g, " "));
    if (found < q.n) problems.push(`inline quotation missing from the plain part (${found} of ${q.n}): ${snippetForViolation(q.plain)}`);
  }
  const plainMarkers = countMatches(plain, INLINE_QUOTE_MARKER);
  if (plainMarkers !== literalMarkers) {
    problems.push(`the plain part carries ${plainMarkers} <q>/</q> marker(s); the body has ${literalMarkers} inside code spans, so ${plainMarkers - literalMarkers} leaked`);
  }
  return problems;
}

// ── authored html (--html) ──

/** Gmail truncates a body past ~102 KB behind "[Message clipped]"; refuse a little before that. */
export const GMAIL_CLIP_SAFE_BYTES = 100 * 1024;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…",
  // Not prose entities: listed so an attribute written `javascript&colon;` or `java&Tab;script:`
  // decodes to the scheme a browser would see.
  colon: ":", tab: "\t", newline: "\n",
};

/** A numeric reference outside Unicode would make String.fromCodePoint throw; keep it as written. */
const codePointOrSelf = (cp: number, original: string): string =>
  Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : original;

/** Decode numeric references and the NAMED_ENTITIES; anything else is kept as written. */
const decodeEntities = (s: string): string =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => codePointOrSelf(Number.parseInt(h, 16), m))
    .replace(/&#(\d+);/g, (m, d: string) => codePointOrSelf(Number(d), m))
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED_ENTITIES[n.toLowerCase()] ?? m);

/** The text a reader sees: head/style/script dropped, tags become spaces, common entities decoded. */
export function visibleTextOfHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

const ANCHOR_WITH_HREF = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi;
const HREF_ATTRIBUTE = /(?:^|[\s/])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/**
 * The html's visible text with every link written the way the text/plain part writes it:
 * `<a href="URL">words</a>` reads as `words (URL)`. This is the text the --body words are aligned
 * against. Since #24 the plain part renders `[words](URL)` as `words (URL)`, so the address is
 * something the plain text SAYS; the html says it through href. Reading href in that position keeps
 * the check honest in both directions: a named link passes, and an html part that drops the link or
 * points it somewhere else is refused, which comparing against visible text with the URLs removed
 * from the plain side could not catch. As in renderPlainInline, an anchor whose words already are
 * its address (or `mailto:` + words) gets no `(URL)`, so `<a href="X">X</a>.` still reads `X.`.
 */
export function linkAwareTextOfHtml(html: string): string {
  return visibleTextOfHtml(
    html.replace(ANCHOR_WITH_HREF, (whole, attrs: string, inner: string) => {
      const m = HREF_ATTRIBUTE.exec(attrs);
      const href = m?.[1] ?? m?.[2] ?? m?.[3];
      // The href stays entity-encoded; visibleTextOfHtml decodes it with the rest. A quoted href may
      // hold a raw `<` or `>`, blanked here so the tag stripper cannot read it as a tag.
      if (href === undefined) return whole;
      // Same rule as renderPlainInline: when the words already are the address, no `(URL)` follows.
      const words = visibleTextOfHtml(inner);
      const url = decodeEntities(href).trim();
      if (words === url || `mailto:${words}` === url) return inner;
      return `${inner} (${href.replace(/[<>]/g, " ")})`;
    }),
  );
}

interface HtmlTag {
  name: string;
  attrs: Array<{ name: string; value: string }>;
}

/**
 * Every start tag with its attributes, read the way a browser tokenises them: a quoted value may
 * hold `>`, and `/` separates attributes (`<svg/onload=…>`). Text between tags is never read, so
 * prose such as "set online=true" is not an attribute. Comments are skipped.
 */
function startTagsOf(html: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  const noComments = html.replace(/<!--[\s\S]*?-->/g, " ");
  for (const t of noComments.matchAll(/<([a-z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs: HtmlTag["attrs"] = [];
    for (const a of (t[2] ?? "").matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attrs.push({ name: (a[1] ?? "").toLowerCase(), value: a[2] ?? a[3] ?? a[4] ?? "" });
    }
    tags.push({ name: (t[1] ?? "").toLowerCase(), attrs });
  }
  return tags;
}

/** Attributes whose value a client may fetch or navigate to. */
const URL_ATTRIBUTES = new Set([
  "href", "src", "srcset", "action", "formaction", "background", "poster", "lowsrc", "dynsrc",
  "xlink:href", "data", "codebase", "cite", "longdesc", "ping",
]);
/** Of those, the ones that LOAD something when the message is opened (href only navigates on a click). */
const LOADING_ATTRIBUTES = new Set(["src", "background", "poster", "lowsrc", "dynsrc", "data", "codebase"]);
/** Elements that run, embed or submit something; none belongs in an email body. */
const FORBIDDEN_ELEMENTS = ["script", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "link", "base"];

/** The value as a browser resolves its scheme: entities decoded, ASCII whitespace and controls removed. */
const schemeView = (value: string): string => decodeEntities(value).replace(/[\u0000-\u0020]/g, "").toLowerCase();
const isExternal = (v: string): boolean => /^(?:https?:)?\/\//.test(v);

// A word must hold a letter or digit, so list markers ("-", "•") and separators ("·") never count.
const wordsOf = (s: string): string[] =>
  s.replace(/\u00a0/g, " ").match(/[\p{L}\p{N}@.'’_-]*[\p{L}\p{N}][\p{L}\p{N}@.'’_-]*/gu) ?? [];

/**
 * How far ahead in the html one word may be found. Bounded on purpose: an unbounded search lets a
 * single dropped common word ("is") match one much later, which then reports every word after it as
 * missing and hides the one that actually is. Presentation text the html adds between two words of
 * the plain text (a meta label, a separator) is far shorter than this.
 */
const WORD_LOOKAHEAD = 40;

/** MIME transport is CRLF; compare authored html with what Gmail stored on LF, ends trimmed. */
const normaliseLineEndings = (h: string): string => h.replace(/\r\n/g, "\n").trim();

/**
 * Why an authored html part must not be uploaded. Empty means it may be.
 *
 * The word check is the one that matters: the text/plain part is what a plain-text client, a
 * forward and a search index see, so the two parts must carry the same words. Every word of the
 * plain text must appear in the html's visible text, in order, with each link's href read where
 * the plain part writes its `(URL)` (see linkAwareTextOfHtml). The html may ADD presentation-only
 * text (a separator, a label); it may never drop or reorder a word the plain text has.
 */
export function findAuthoredHtmlProblems(html: string, plain: string): string[] {
  // A blocklist, so defence in depth only: Gmail strips most of this itself. Its job is to stop an
  // author's mistake (a pasted tracking pixel, a leftover script) before it reaches a draft.
  const problems: string[] = [];
  const tags = startTagsOf(html);
  const tagNames = new Set(tags.map((t) => t.name));
  for (const el of FORBIDDEN_ELEMENTS) if (tagNames.has(el)) problems.push(`contains <${el}>`);
  if (tags.some((t) => t.name === "meta" && t.attrs.some((a) => a.name === "http-equiv"))) {
    problems.push("contains <meta http-equiv> (refresh/redirect)");
  }
  const handlers = [...new Set(tags.flatMap((t) => t.attrs.filter((a) => /^on[a-z]+$/.test(a.name)).map((a) => a.name)))];
  if (handlers.length > 0) problems.push(`contains an inline event handler (on…=: ${handlers.join(", ")})`);
  // formaction only matters as a submit target, and a draft never submits anything.
  if (tags.some((t) => t.attrs.some((a) => a.name === "formaction"))) problems.push("contains a formaction attribute");

  const urlAttrs = tags.flatMap((t) => t.attrs.filter((a) => URL_ATTRIBUTES.has(a.name)));
  const scriptSchemes = urlAttrs.filter((a) => /^(?:javascript|vbscript|data):/.test(schemeView(a.value)));
  if (scriptSchemes.length > 0 || /url\(\s*["']?\s*(?:javascript|vbscript|data):/i.test(html)) {
    problems.push(
      `uses a javascript:, vbscript: or data: URL (${[...new Set(scriptSchemes.map((a) => a.name))].join(", ") || "url()"})`,
    );
  }
  const loadsExternal =
    urlAttrs.some((a) => LOADING_ATTRIBUTES.has(a.name) && isExternal(schemeView(a.value))) ||
    urlAttrs.some((a) => a.name === "srcset" && decodeEntities(a.value).split(",").some((c) => isExternal(c.trim().toLowerCase()))) ||
    /url\(\s*["']?\s*(?:https?:)?\/\//i.test(html);
  if (loadsExternal) {
    problems.push("loads an external resource (src/srcset/background/url()); mail clients block or track these");
  }
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > GMAIL_CLIP_SAFE_BYTES) problems.push(`is ${bytes} bytes; Gmail clips past ~102 KB (limit used: ${GMAIL_CLIP_SAFE_BYTES})`);

  const want = wordsOf(plain);
  const have = wordsOf(linkAwareTextOfHtml(html));
  let j = 0;
  const missing: string[] = [];
  for (const [i, w] of want.entries()) {
    let k = j;
    const stop = Math.min(have.length, j + WORD_LOOKAHEAD);
    while (k < stop && have[k] !== w) k++;
    // A match that skips over the NEXT expected word is a false match: the html dropped THIS word,
    // and what was found is a later occurrence of it. Count it missing and do not advance.
    const next = want[i + 1];
    const skippedNext = next !== undefined && have.slice(j, k).includes(next);
    if (k === stop || skippedNext) missing.push(w);
    else j = k + 1;
  }
  if (missing.length > 0) {
    problems.push(
      `${missing.length} word(s) of the --body text are missing from the html or out of order (first: ${missing
        .slice(0, 5)
        .map((w) => JSON.stringify(w))
        .join(", ")})`,
    );
  }
  return problems;
}

function toHtml(paras: string[]): string {
  const body = paras.map((p) => `<p>${escapeAndLinkify(p)}</p>`).join("\n");
  return `<div dir="ltr">\n${body}\n</div>`;
}

// ── MIME (multipart/alternative, the shape Gmail's own composer produces) ──

const b64url = (s: string): string => Buffer.from(s).toString("base64url");
const b64wrap = (s: string): string => (Buffer.from(s, "utf-8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");

/**
 * RFC 2047 encoded-word for any header value containing non-ASCII.
 *
 * WHY (regression 2026-07-29, and why the earlier body fix did not cover it):
 * RFC 5322 headers are 7-bit ASCII ONLY. The BODY of this message is already correct — it declares
 * `charset="UTF-8"` and base64-encodes, which is why body prose renders fine. The Subject header was
 * emitted RAW, so its UTF-8 bytes travelled unlabelled and Gmail rendered them as Latin-1:
 *
 *     "Charting update — privacy matter"   →   "Charting update â€" privacy matter"
 *
 * An em dash is `e2 80 94`; read as Latin-1 that is exactly `â`, `€`, `"`. Any non-ASCII character
 * hits this — em dash, curly quotes, accented names, CJK.
 *
 * This was NOT a regression of the earlier hard-fold fix. That fix addressed body WRAPPING. Subject
 * encoding is an adjacent surface on the same message that was never covered — which is the more
 * useful lesson: a message has several independently-encoded parts, and fixing one proves nothing
 * about its siblings.
 *
 * Base64 (`B`) rather than quoted-printable (`Q`) because the payload is usually punctuation-dense
 * prose where Q-encoding is barely shorter and far harder to eyeball. Encoded-words are capped at 75
 * chars each per the RFC, so long subjects are split into multiple whitespace-separated words, which
 * every mail client re-joins.
 */
export function encodeHeaderValueAsRfc2047EncodedWordIfNonAscii(headerValue: string): string {
  // UTF-8 byte length exceeds JS string length if and only if some character is outside ASCII:
  // every code point below 0x80 encodes to exactly one byte, and everything above needs two or more.
  // Preferred over a `[^\x00-\x7F]` regex, which smuggles control characters into the source.
  const containsNonAscii = Buffer.byteLength(headerValue, "utf-8") !== headerValue.length;
  if (!containsNonAscii) return headerValue;

  // 75 = RFC 2047 limit for a whole encoded-word, minus the `=?UTF-8?B?` prefix and `?=` suffix.
  const maxBase64PayloadLength = 75 - "=?UTF-8?B?".length - "?=".length;
  // Base64 expands 3 bytes -> 4 chars, so chunk the SOURCE BYTES to stay under the char budget.
  const maxSourceBytesPerWord = Math.floor(maxBase64PayloadLength / 4) * 3;

  const sourceBytes = Buffer.from(headerValue, "utf-8");
  const encodedWords: string[] = [];
  for (let offset = 0; offset < sourceBytes.length; offset += maxSourceBytesPerWord) {
    // Slicing BYTES can split a multi-byte character; Buffer.toString("base64") is byte-exact, and
    // the decoder concatenates the decoded bytes of adjacent words before interpreting them as
    // UTF-8, so a character split across two words still reassembles correctly.
    const chunk = sourceBytes.subarray(offset, offset + maxSourceBytesPerWord);
    encodedWords.push(`=?UTF-8?B?${chunk.toString("base64")}?=`);
  }
  // Adjacent encoded-words are joined with a space, which RFC 2047 defines as non-significant.
  return encodedWords.join(" ");
}

/**
 * RFC 5322 §3.2.3 `specials`: "Special characters that do not appear in atext". A display name that
 * contains one is valid only as a quoted-string (`display-name = phrase`, `phrase = 1*word / obs-phrase`,
 * `word = atom / quoted-string`); unquoted, it parses only as the obsolete `obs-phrase`, which §4 says
 * "MUST NOT be generated".
 */
const RFC5322_SPECIALS = /[()<>[\]:;@\\,."]/;

/**
 * Write every mailbox of an address header so its display name is valid RFC 5322: a name holding a
 * special (a period, a comma) is put in quotes, with backslash and `"` escaped; names already quoted, plain
 * names and bare addresses are left as they are. A comment behind an address is left out.
 *
 * Why (2026-11-28): `From: Dr. Example W. Name Inc. <…@gmail.com>` sent through smtp.gmail.com left
 * WITHOUT a DKIM signature, and gmail.com receivers rejected it, "550 5.7.30 Your email has been blocked
 * because DKIM authentication didn't pass for this message". The same name in quotes was signed
 * (`d=gmail.com`) and passed dkim, spf and dmarc.
 */
export function formatAddressHeader(value: string): string {
  return entriesOf(value)
    .map(({ name, address: addr }) => {
      if (name === undefined) return addr;
      if (!name) return `<${addr}>`;
      if (/^"(?:[^"\\]|\\.)*"$/.test(name) || !RFC5322_SPECIALS.test(name)) return `${name} <${addr}>`;
      return `"${name.replace(/[\\"]/g, (c) => `\\${c}`)}" <${addr}>`;
    })
    .join(", ");
}

/**
 * Headers whose ENTIRE value is free text and may therefore be encoded wholesale.
 *
 * Address headers (From/To/Cc/Bcc/Reply-To) are deliberately EXCLUDED. RFC 2047 forbids an
 * encoded-word inside an address specification: encoding `Jane Doe <alias@example.com>` wholesale
 * would produce `=?UTF-8?B?...?=` where a parser expects an addr-spec, and the message would become
 * undeliverable rather than merely ugly. Only the display-name PART of an address may be encoded,
 * which needs a real address parser — out of scope here, and unnecessary while every sender identity
 * in this repo is ASCII. If a non-ASCII display name is ever needed, encode just that token; do not
 * add address headers to this set.
 */
const FREE_TEXT_HEADERS_SAFE_TO_ENCODE = new Set(["Subject"]);

/**
 * Assemble the multipart/alternative message.
 *
 * EXPORTED FOR TESTS (2026-07-30). The suite covered every piece — block splitting, plain-text
 * rendering, HTML rendering, header encoding — and never once assembled a whole message, so the two
 * defects that actually reached the client (welded list bullets, and a mojibake em-dash Subject) were
 * both caught by a human reading Gmail rather than by a test. A builder whose output is never
 * assembled in a test is a builder whose output is never checked.
 *
 * With attachments (2026-10-30) the alternative body becomes the first part of a multipart/mixed
 * message and each file follows as a base64 part. Without them the output is exactly the
 * multipart/alternative message this function always produced.
 */
export function buildMime(headers: Record<string, string>, plain: string, html: string, attachments: Attachment[] = []): string {
  const boundary = `b${crypto.randomUUID().replaceAll("-", "")}`;
  const head = Object.entries(headers)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${FREE_TEXT_HEADERS_SAFE_TO_ENCODE.has(k) ? encodeHeaderValueAsRfc2047EncodedWordIfNonAscii(v) : v}`)
    .join("\r\n");
  const alternativeContentType = `Content-Type: multipart/alternative; boundary="${boundary}"`;
  const alternativeBody = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64wrap(plain),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64wrap(html),
    `--${boundary}--`,
    "",
  ];
  if (attachments.length === 0) return [head, "MIME-Version: 1.0", alternativeContentType, "", ...alternativeBody].join("\r\n");
  const mixed = `m${crypto.randomUUID().replaceAll("-", "")}`;
  const fileParts = attachments.flatMap((a) => {
    const name = mimeParameterFilename(a.filename);
    return [
      `--${mixed}`,
      `Content-Type: ${a.mimeType}; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64",
      "",
      b64wrapBytes(a.bytes),
    ];
  });
  return [
    head,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    "",
    `--${mixed}`,
    alternativeContentType,
    "",
    ...alternativeBody,
    ...fileParts,
    `--${mixed}--`,
    "",
  ].join("\r\n");
}

/** Base64 of raw bytes, wrapped at 76 columns as RFC 2045 requires. */
const b64wrapBytes = (bytes: Uint8Array): string => (Buffer.from(bytes).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");

/**
 * A filename safe inside a quoted MIME parameter: quotes and backslashes escaped, control characters
 * dropped, and a non-ASCII name sent as an RFC 2047 encoded-word, which is what Gmail itself emits.
 */
export function mimeParameterFilename(filename: string): string {
  const cleaned = [...filename].filter((c) => c >= " " && c !== "\u007f").join("");
  const escaped = cleaned.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return encodeHeaderValueAsRfc2047EncodedWordIfNonAscii(escaped);
}

// ── round-trip verification (Layer 1: the builder verifies its own output) ──
//
// After creating a draft, immediately read it back from the Gmail API and assert that what Gmail
// reports matches what we sent. This is the strongest defense against encoding regressions because
// it checks the RESULT, not pattern-matching known bad outputs — so it catches encoding surfaces
// nobody has thought of yet, which is exactly how both the 2026-07-23 and 2026-07-29 bugs escaped.
//
// WHY THIS IS ESSENTIAL: when a message has multiple MIME parts and headers, fixing one part can
// leave sibling parts broken. The earlier 2026-07-23 fix addressed body HARD-FOLDING. The 2026-07-29
// regression was on Subject HEADER ENCODING — an adjacent surface that was never covered. A guard
// never seen to fire is not known to work.

interface VerificationFailure {
  headerName?: string;
  detail: string;
}

/**
 * Read the draft back from Gmail and assert it round-trips correctly.
 * Fail loudly and non-zero on any mismatch, naming the header or MIME part that differs.
 *
 * This is Layer 1 verification: the builder checks its own output. A round-trip mismatch
 * indicates a structural encoding bug (like Subject header mojibake, or a corrupted MIME
 * part) that might evade pattern-based checkers. This check catches regressions nobody
 * anticipated, as both 2026-07-23 and 2026-07-29 regressions did.
 */
/** A MIME part as the Gmail API returns it with format=full (only the fields this file reads). */
export interface GmailMimePart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailMimePart[];
}

/**
 * Every leaf part, depth first. With attachments the text parts sit one level down, inside the
 * multipart/alternative that is the first child of multipart/mixed, so a search of the top level
 * alone would report a correct message as broken.
 */
export function flattenMimeParts(parts: GmailMimePart[] = []): GmailMimePart[] {
  return parts.flatMap((p) => (p.parts && p.parts.length > 0 ? flattenMimeParts(p.parts) : [p]));
}

/**
 * Compare what Gmail stored with the files that were sent: the same names in the same order, and for
 * each one the downloaded bytes' SHA-256 equal to the original's. Size alone would miss a re-encoded
 * or truncated file of the same length; the hash cannot.
 */
async function assertAttachmentsRoundTrip(call: Call, messageId: string, leaves: GmailMimePart[], sent: Attachment[]): Promise<void> {
  const stored = leaves.filter((p) => p.filename);
  const names = stored.map((p) => decodeRfc2047EncodedWordSequence(p.filename ?? ""));
  const expected = sent.map((a) => a.filename);
  if (names.join("\n") !== expected.join("\n")) {
    throw new Error(`Attachments did not round-trip: sent [${expected.join(", ")}], Gmail stored [${names.join(", ")}]`);
  }
  for (const [i, part] of stored.entries()) {
    const original = sent[i];
    if (!original || !part.body?.attachmentId) throw new Error(`Attachment ${names[i]} has no attachmentId in the stored draft`);
    const fetched = await call(`messages/${messageId}/attachments/${part.body.attachmentId}`);
    const bytes = Buffer.from(String(fetched.data ?? ""), "base64url");
    if (sha256Hex(bytes) !== sha256Hex(original.bytes)) {
      throw new Error(`Attachment ${original.filename} changed in transit: sent ${original.bytes.length} bytes (sha256 ${sha256Hex(original.bytes)}), Gmail stored ${bytes.length} bytes (sha256 ${sha256Hex(bytes)})`);
    }
  }
}

export const sha256Hex = (b: Uint8Array): string => new Bun.CryptoHasher("sha256").update(b).digest("hex");

async function assertCreatedDraftMatchesWhatWeSent(
  call: Call,
  draftId: string,
  originalSubject: string,
  authoredHtml?: string,
  attachments: Attachment[] = [],
  blocks: BodyBlock[] = [],
): Promise<void> {
  // Fetch the draft we just created, fully decoded (format=full).
  //
  // NOTE the shape: the drafts endpoint returns `{ id, message: { payload } }` — the payload is
  // nested under `message`, NOT at the top level. Reading `fetchedDraft.payload` yields undefined and
  // this verifier then throws on every single draft, which is exactly what it did when first written
  // (2026-07-29): a verification layer that fails closed on correct input blocks all mail and teaches
  // people to delete it.
  const fetchedDraft = await call(`drafts/${draftId}?format=full`);
  const draftMessage = (fetchedDraft.message ?? {}) as Record<string, unknown>;
  const payload = draftMessage.payload as {
    headers?: Array<{ name: string; value: string }>;
    mimeType?: string;
    parts?: GmailMimePart[];
  };
  const headers = Object.fromEntries((payload.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));

  // ── verify Subject round-trips exactly ──
  // Gmail returns the Subject header as-is (either raw ASCII, or RFC 2047 encoded-word if it was sent
  // that way). It is ALWAYS safe to decode — a raw ASCII string just passes through unchanged.
  // We verify that what Gmail returns, when decoded, matches the original subject EXACTLY.
  // A mismatch indicates the subject was corrupted in transit: either our encoder is broken (returns
  // raw UTF-8 → mojibake), or the Gmail API mangled the transmission (network/API regression).
  const fetchedSubject = headers.subject ?? "";
  const decodedSubject = decodeRfc2047EncodedWordSequence(fetchedSubject);
  if (decodedSubject !== originalSubject) {
    // Report the full chain: input → sent → received → decoded.
    // This surfaces WHICH surface failed (encoding, transmission, or Gmail's re-encoding).
    throw new Error(
      `Subject round-trip FAILED:\n` +
        `  Original:    "${originalSubject}"\n` +
        `  Sent as:     (RFC 2047 encoded if needed)\n` +
        `  Gmail:       "${fetchedSubject}"\n` +
        `  Decoded:     "${decodedSubject}"`,
    );
  }

  // ── attachments: same names, same order, byte-identical ──
  // Checked before the html comparison below, which returns early for authored html.
  const leaves = flattenMimeParts(payload.parts ?? []);
  await assertAttachmentsRoundTrip(call, String(draftMessage.id ?? ""), leaves, attachments);

  // ── sanity-check the text/plain part is non-empty ──
  // If the MIME structure is corrupted (malformed boundary, missing part, empty body),
  // text/plain might be missing or empty. This catches structural corruption. The text parts are
  // looked for among the LEAVES, because with attachments they are nested one level down.
  const parts = leaves.filter((p) => !p.filename);
  const textPlainPart = parts.find((p) => p.mimeType === "text/plain");
  if (!textPlainPart?.body?.data) {
    throw new Error(
      `MIME structure broken in draft ${draftId}: text/plain part missing or empty ` +
        `(mimeType: ${payload.mimeType}, parts: ${parts.length})`,
    );
  }

  // ── the draft must actually RENDER as reflowed paragraphs ──
  //
  // This is the detective half of the wrap guarantee. Everything else in this stack is preventive
  // (right tool, right copy, green tests), and preventive controls verify the INPUT. Until
  // 2026-08-07 nothing ever read the produced draft to confirm the one property the tool is named
  // for, so three client emails were staged with forced mid-sentence breaks and each was caught by
  // a human squinting at the compose window. Gmail's editor renders the text/html part, so that is
  // the part whose rendering has to be asserted.
  const textHtmlPart = parts.find((p) => p.mimeType === "text/html");
  if (!textHtmlPart?.body?.data) {
    throw new Error(
      `MIME structure broken in draft ${draftId}: text/html part missing or empty. Gmail's compose ` +
        `window renders this part; without it the draft falls back to text/plain, which Gmail ` +
        `hard-folds at ~72 cols — the exact defect this builder exists to prevent.`,
    );
  }
  const renderedHtml = Buffer.from(textHtmlPart.body.data, "base64url").toString("utf8");

  // ── every verbatim quotation arrived italic, and no <q> marker reached the reader ──
  // Read from what Gmail STORED, both parts: the pre-upload check proved the build, this proves the draft.
  const storedPlain = Buffer.from(textPlainPart.body.data, "base64url").toString("utf8");
  const quoteProblems = findQuotationProblems(renderedHtml, storedPlain, blocks, authoredHtml !== undefined);
  if (quoteProblems.length > 0) {
    throw new Error(`Quotations in draft ${draftId} did not arrive in the house style:\n  ${quoteProblems.join("\n  ")}`);
  }

  if (authoredHtml !== undefined) {
    // An authored part is checked for identity, not for converter defects: Gmail must have stored
    // what the author wrote.
    if (normaliseLineEndings(renderedHtml) !== normaliseLineEndings(authoredHtml)) {
      throw new Error(
        `Authored html did not round-trip in draft ${draftId}: Gmail stored ${renderedHtml.length} chars, ${authoredHtml.length} were sent.`,
      );
    }
    return;
  }
  const forcedBreaks = findForcedLineBreaksInRenderedHtml(renderedHtml);
  if (forcedBreaks.length > 0) {
    throw new Error(
      `Rendered HTML contains ${forcedBreaks.length} forced line break(s) in draft ${draftId} — the ` +
        `recipient would see hard breaks mid-sentence:\n  ${forcedBreaks.join("\n  ")}`,
    );
  }

  // Success: the draft round-trips correctly.
  // (This function throws on any mismatch; the caller interprets silence as success.)
}

/**
 * The same proof for a draft made through Google's MCP server. Google builds that message itself: it may
 * reorder the html and puts the answered message below the text, so the stored draft must hold our words in
 * order, and its subject must be ours. Attachments are not shown there; the route's notes say so.
 */
async function assertDraftHoldsWhatWeSent(call: Call, draftId: string, subject: string, plain: string, html: string): Promise<void> {
  const stored = (await call(`drafts/${draftId}?format=full`)).message as { payload: { headers: Array<{ name: string; value: string }>; mimeType?: string; body?: { data?: string }; parts?: GmailMimePart[] } };
  const storedSubject = decodeRfc2047EncodedWordSequence(stored.payload.headers.find((h) => h.name.toLowerCase() === "subject")?.value ?? "");
  if (storedSubject !== subject) throw new Error(`the subject of draft ${draftId} is not the one that was sent`); // the stored one could be private
  const parts = stored.payload.parts ? flattenMimeParts(stored.payload.parts) : [stored.payload as GmailMimePart];
  const textOf = (type: string) => {
    const data = parts.find((p) => p.mimeType === type && !p.filename)?.body?.data;
    if (!data) throw new Error(`draft ${draftId} has no ${type} part; Gmail would show it with broken lines`);
    return Buffer.from(data, "base64url").toString("utf-8");
  };
  const words = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
  if (!words(visibleTextOfHtml(textOf("text/html"))).includes(words(visibleTextOfHtml(html)))) throw new Error(`the html of draft ${draftId} does not hold the text that was sent`);
  if (!words(textOf("text/plain")).includes(words(plain))) throw new Error(`the plain text of draft ${draftId} is not the text that was sent`);
}

/**
 * RFC 2047 base64 encoded-word sequence decoder (shared with test suite).
 * Handles multi-word sequences by concatenating the decoded bytes before UTF-8 interpretation.
 */
function decodeRfc2047EncodedWordSequence(encoded: string): string {
  if (!encoded.includes("=?UTF-8?B?")) return encoded;
  const decodedChunks = encoded
    .split(" ")
    .map((word) => Buffer.from(word.replace(/^=\?UTF-8\?B\?/, "").replace(/\?=$/, ""), "base64"));
  return Buffer.concat(decodedChunks).toString("utf8");
}

// ── MIME validation (Layer 2: static validation before API call) ──
//
// After buildMime constructs the message, validate that when we decode what we're about to send,
// it round-trips correctly. This catches encoder bugs and MIME construction errors BEFORE they
// reach Gmail, preventing wasted API calls and stale drafts.
//
// WHY THIS MATTERS: Layer 1 (read-back verification) catches everything, but costs one API call.
// Layer 2 is cheaper (string parsing only) and prevents bad data from leaving this machine.
// Together, they form a seal on the encoder: if Layer 2 passes, we're safe to send; if Layer 1
// also passes, we're safe to use.

/**
 * Parse MIME headers from a raw MIME string and return them as a lowercase-keyed object.
 * Stops at the first blank line (which terminates the header block).
 */
function parseMimeHeaders(mimeString: string): Record<string, string> {
  const headerBlock = mimeString.split(/\r?\n\r?\n/)[0] ?? "";
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split(/\r?\n/)) {
    const match = line.match(/^([^:]+):\s*(.*)$/);
    if (match) {
      const [, name, value] = match;
      if (name !== undefined && value !== undefined) headers[name.toLowerCase()] = value.trim();
    }
  }
  return headers;
}

/**
 * Validate that the MIME message we built can be decoded back to its original values.
 * This is Layer 2 verification: catch encoder and MIME construction bugs before sending.
 * Fail loud if encoding is broken, so the operator can investigate immediately.
 */
export function validateMimeBeforeUpload(mimeString: string, originalSubject: string, expectedAttachments = 0): void {
  // Extract and validate the Subject header.
  const headers = parseMimeHeaders(mimeString);
  const subjectHeader = headers.subject ?? "";
  const decodedSubject = decodeRfc2047EncodedWordSequence(subjectHeader);

  if (decodedSubject !== originalSubject) {
    throw new Error(
      `LAYER 2 VALIDATION FAILED: Subject header encoding is broken before upload.\n` +
        `  Original:  "${originalSubject}"\n` +
        `  Header:    "${subjectHeader}"\n` +
        `  Decoded:   "${decodedSubject}"`,
    );
  }

  // Sanity-check: MIME structure should have a boundary declaration.
  if (!mimeString.includes("Content-Type: multipart/alternative; boundary=")) {
    throw new Error(
      `LAYER 2 VALIDATION FAILED: MIME structure missing multipart/alternative boundary.`,
    );
  }

  // Every file asked for must be in the message, and in a multipart/mixed wrapper.
  const attachmentParts = mimeString.split("\r\nContent-Disposition: attachment;").length - 1;
  if (attachmentParts !== expectedAttachments) {
    throw new Error(`LAYER 2 VALIDATION FAILED: ${expectedAttachments} attachment(s) requested, ${attachmentParts} in the built message.`);
  }
  if (expectedAttachments > 0 && !mimeString.includes("Content-Type: multipart/mixed; boundary=")) {
    throw new Error(`LAYER 2 VALIDATION FAILED: attachments present but the message is not multipart/mixed.`);
  }
}

/** A finding as the JSON output reports it. */
const brief = (d: { id: string; subject: string }) => ({ id: d.id, subject: d.subject });

// ── main ──
//
// Guarded so the module can be IMPORTED for unit tests. Without this, `import { … }` executed
// parseArgs() at import time and exited with a usage error — which is why the header encoder had no
// test until 2026-07-29. A script whose functions cannot be imported cannot be proven correct.
if (import.meta.main) {
  // A fault of the route (its setting, the day's limit, something Google cannot do) is one sentence, not a trace.
  process.on("uncaughtException", (e) => {
    const plain = e instanceof RunStoppedError || e instanceof RouteCannotError || e instanceof RouteConfigError || e instanceof AddressError || e instanceof SenderError;
    const refused = e instanceof PrivateMessageError || e instanceof UncheckedThreadError || e instanceof ClosedLabelsError || e instanceof ApprovalNeededError; // --replace of a draft that may not be read
    console.error(plain || refused ? e.message : e);
    process.exit(refused || e instanceof SignInError || e instanceof SenderError ? e.exitCode : 1);
  });


  let args: Args;
  let parts: Awaited<ReturnType<typeof loadDraftParts>>;
  let attachments: Attachment[];
  let github: Awaited<ReturnType<typeof prepareGithubLinks>>;
  let googleAuthuser: { email: string; links: number } | null = null;
  try {
    args = parseArgs();
    // Before anything is asked or made: a recipient that is not certain ends it here.
    for (const { flag, value } of [...args.recipients, { flag: "--from", value: args.from }]) addressesAsked(flag, value, formatAddressHeader);
    // The sender rules on what was typed. What counts is the same check at the last step before Gmail.
    if (!args.senderException && !args.requestException) judgeAsked(args.recipients.flatMap((r) => addressesAsked(r.flag, r.value)), addressesAsked("--from", args.from));
    let rawBody = await Bun.file(args.body).text();
    // Google account step: Google web-app links open in the --google-authuser account (not with --html, which is verbatim).
    if (args.googleAuthuser !== undefined) {
      if (args.html === undefined) {
        const r = addGoogleAuthuser(rawBody, args.googleAuthuser);
        rawBody = r.body;
        googleAuthuser = { email: args.googleAuthuser, links: r.links };
      } else {
        googleAuthuser = { email: args.googleAuthuser, links: 0 };
        console.error("GOOGLE: --google-authuser does not rewrite an authored --html part; add authuser= to its Google links (and the --body's) yourself.");
      }
    }
    // GitHub step next: links, reader access (gh only) and the access note, before any Gmail call.
    github = await prepareGithubLinks(rawBody, {
      githubRepo: args.githubRepo,
      readers: args.githubReaders,
      accessOk: args.githubAccessOk,
      noAccessNote: args.noGithubAccessNote,
      authoredHtml: args.html === undefined ? undefined : await Bun.file(args.html).text(),
    });
    for (const w of github.warnings) console.error(w);
    if (github.refusal) throw new Error(github.refusal);
    parts = await loadDraftParts(args, github.body);
    attachments = await loadAttachments(args.attach);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof SenderError ? e.exitCode : 1);
  }
  const { plain, html, authoredHtml, blocks } = parts;
  // Private addresses (see gmail-cli/lib/private-addresses.ts): an unreadable list refuses the run.
  let privateList: PrivateAddresses | null;
  try {
    privateList = loadPrivateAddresses();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(PRIVATE_LIST_EXIT);
  }
  const exception = args.senderException ? exceptionFrom((await Bun.file(args.senderException).json()) as SignedException, { dryRun: args.dryRun }) : undefined;
  const { call, source, mailbox } = await connect(args.account, privateList, exception);
  privateList = forReader(privateList, source.reads);
  const checks = screeningRun(); // one time budget for every check of this run
  const screenThreads = (refs: MessageRef[]) => privateThreadsOrThrow(source, refs, privateList, checks);

  let threadId: string | undefined;
  let subject = args.subject;
  let inReplyTo: string | undefined;
  let references: string | undefined;
  let inheritedTo: string | undefined;
  if (args.replyTo) {
    // Refuse to reply into a private thread, decided from its metadata before the parent is read.
    const refused = (e: unknown): never => {
      if (!(e instanceof PrivateMessageError || e instanceof UncheckedThreadError)) throw e;
      console.error(e.message);
      process.exit(e.exitCode);
    };
    await assertMessageNotPrivate(source, args.replyTo, privateList, checks).catch(refused);
    const m = await call(
      `messages/${args.replyTo}?format=metadata&${withDropHeaders(["Message-ID", "References", "Subject", "From", "Reply-To"], source.drops).map((h) => `metadataHeaders=${h}`).join("&")}`,
    );
    const hs = Object.fromEntries(((m.payload as { headers: Array<{ name: string; value: string }> }).headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));
    await assertStillOpen(source, m, privateList).catch(refused);
    threadId = m.threadId as string;
    mailbox?.answering(args.replyTo);
    inReplyTo = hs["message-id"];
    references = `${hs.references ?? ""} ${hs["message-id"] ?? ""}`.trim() || undefined;
    subject = subject ?? (hs.subject?.startsWith("Re:") ? hs.subject : `Re: ${hs.subject}`);
    // A reply with no --to produced a draft addressed to NOBODY: `To` defaulted to "" and was then
    // dropped by buildMime's empty-value filter, so the operator got a clean success line and a draft
    // that could never be sent. Inherit the parent's Reply-To/From, which is what a reply means.
    inheritedTo = hs["reply-to"] ?? hs.from;
  }
  if (!subject) throw new Error("no --subject and no --reply-to to derive it from");

  const to = args.to ?? inheritedTo;
  if (inheritedTo && !args.to) addressesAsked("the message that is answered (pass --to)", inheritedTo, formatAddressHeader);
  if (!to && !args.cc) {
    throw new Error("draft would have no recipient: pass --to (or --cc), or --reply-to a message whose sender can be inherited");
  }
  if (!to) console.error("NOTE: this draft has no recipient in To, only in Cc.");

  const mime = buildMime(
    {
      From: formatAddressHeader(args.from),
      To: formatAddressHeader(to ?? ""),
      Cc: formatAddressHeader(args.cc ?? ""),
      Subject: subject,
      "In-Reply-To": inReplyTo ?? "",
      References: references ?? "",
    },
    plain,
    html,
    attachments,
  );

  // ── LAYER 2: Validate the MIME before sending ──
  try {
    validateMimeBeforeUpload(mime, subject, attachments.length);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }

  const { replace } = args;
  if (replace && !mailbox) await assertDraftMayGo(source, replace, async () => (await call(`drafts/${replace}?format=metadata`)).message as MessageRef, privateList);

  const message = { raw: b64url(mime), ...(threadId ? { threadId } : {}) };

  if (args.dryRun) {
    if (args.requestException) {
      const built = readMime(message.raw);
      const rules = loadSenderRules();
      const envelope = envelopeOf(built.headers);
      const refused = rules && judgeSenders(rules, envelope);
      if (!refused) throw new SenderError("No exception is needed for this sender and these recipients; nothing was written.");
      if (mailbox || rules.exceptionKeys.length === 0 || !refused.rule.exceptionSenders.includes(envelope.senders[0]?.toLowerCase() ?? "")) {
        throw new SenderError(`${refused.why} An exception is not possible either: it needs an exception-key line, this sender on an exception-sender line, and an account on the direct route.`);
      }
      await Bun.write(args.requestException, JSON.stringify(requestFor(built, envelope, refused.rule.name)));
      console.error(`No draft was made. The owner can allow this one mail: bun sender-exception.ts approve ${args.requestException} --out <signed.json>`);
      process.exit(0);
    }
    const shown = mailbox ? await mailbox.tryDraft(message) : envelopeToShow((await checkOutgoing(call, message, exception)).mime.headers, false);
    for (const line of ["Dry run: every check passed, and no draft was made.", ...envelopeLines(shown)]) console.error(line);
    console.log(JSON.stringify({ dryRun: true, draftId: null, envelope: shown }));
    process.exit(0);
  }

  // REPLACING A DRAFT: create the new one, delete the old one, then PROVE only one is left.
  //
  // The old path did the first two and swallowed a delete failure with `.catch()`, so a failed
  // delete left TWO drafts in the account and still printed a success line on stdout with exit 0.
  // For an operator whose standing rule is "everything aggregates into ONE draft, never split",
  // that is the worst available failure mode, and it is silent.
  //
  // `drafts.update` (PUT) looks like the better answer — it revises in place, so no window exists in
  // which zero or two drafts live, and the id stays stable across revisions. It was tried and
  // MEASURED against the live account on 2026-07-30, and it does not work for the case that matters:
  //
  //   standalone draft  → HTTP 200, body updated, id unchanged
  //   threaded REPLY    → HTTP 400 "Message not a draft", for all four request shapes
  //                       (message only / +threadId / +id / +id+threadId)
  //
  // Almost every client draft is a threaded reply, so PUT would fail exactly where it is needed.
  // Create-then-delete therefore stays. What changes is that the outcome is VERIFIED rather than
  // assumed: the delete failure is fatal, and afterwards the thread is listed and must contain
  // exactly one draft. The guarantee comes from the check, not from which endpoint was called.
  // Google's MCP server cannot delete a draft and offers no conditional update, so there the old one stays.
  const leaves = mailbox ? args.replace : undefined;
  const draft = await call("drafts", "POST", { message });
  if (leaves) mailbox?.notes.push(oldDraftStays(leaves));
  for (const note of mailbox?.notes ?? []) console.error(`NOTE: ${note}`);
  const envelope = envelopeOfDraft(draft);
  for (const line of envelope ? envelopeLines(envelope) : []) console.error(line);

  // ── LAYER 1: Verify the draft round-trips correctly ──
  const createdDraftId = draft.id as string;
  if (!createdDraftId || createdDraftId === args.replace) {
    console.error("Gmail did not name a new draft. Nothing was deleted; check the Drafts folder.");
    process.exit(1);
  }
  const createdThreadId = ((draft.message as Record<string, unknown>)?.threadId as string) ?? threadId;
  try {
    if (mailbox) await assertDraftHoldsWhatWeSent(call, createdDraftId, subject, plain, html);
    else await assertCreatedDraftMatchesWhatWeSent(call, createdDraftId, subject, authoredHtml, attachments, blocks);
  } catch (e) {
    // The draft was created but round-trip verification failed. Report it clearly and exit non-zero.
    console.error(`LAYER 1 VERIFICATION FAILED on draft ${createdDraftId}:`);
    console.error((e as Error).message);
    process.exit(1);
  }

  if (args.replace && !mailbox) {
    // NOT swallowed. If the stale draft survives, the operator has two drafts of the same message
    // and no way to know which one they are about to send.
    try {
      await call(`drafts/${args.replace}`, "DELETE");
    } catch (e) {
      console.error(
        `FAILED to delete the superseded draft ${args.replace} after creating ${createdDraftId}: ${(e as Error).message}\n` +
          `TWO drafts of this message now exist. Delete ${args.replace} before sending anything.`,
      );
      process.exit(1);
    }
  }

  // ── LAYER 5 (2026-07-30): prove the one-draft invariant instead of assuming it ──
  //
  // Both steps above can report success and still leave the account in the wrong state — a delete
  // that 204s against an id that was never the live draft, or an earlier revision nobody cleaned up.
  // The only claim worth making is about what is actually there NOW, so ask.
  if (createdThreadId) {
    const listed = (await call("drafts?maxResults=100")) as {
      drafts?: Array<{ id: string; message?: { threadId?: string } }>;
    };
    const inThread = (listed.drafts ?? []).filter((d) => d.message?.threadId === createdThreadId && d.id !== leaves);
    if (inThread.length > 1) {
      console.error(
        `ONE-DRAFT INVARIANT VIOLATED: thread ${createdThreadId} now holds ${inThread.length} drafts ` +
          `(${inThread.map((d) => d.id).join(", ")}). Exactly one was expected — a message must not be ` +
          `split across drafts. Delete the superseded ones before sending.`,
      );
      process.exit(1);
    }
  }

  // ── LAYER 6 (2026-11-21): no earlier version of this email may linger in another thread ──
  let exitCode = 0;
  const pruned: string[] = [];
  let superseded: ReturnType<typeof findLingering>["superseded"] = [];
  let related: ReturnType<typeof findLingering>["related"] = [];
  let lingeringError: string | null = null;
  try {
    const all = await listDraftMeta(call, 8, privateList, source.drops);
    // Compare the draft as Gmail STORED it, not as it was asked for: Gmail rewrites a From that is
    // not one of the account's send-as aliases to the account's own address (measured 2026-11-21),
    // and the earlier versions were stored the same way.
    const stored = all.find((d) => d.id === createdDraftId);
    if (!stored) throw new Error(`the new draft ${createdDraftId} is not in the Drafts listing, so nothing could be compared with it`);
    // A reader is told the same whether the old one exists or not.
    if (leaves && (source.reads || all.some((d) => d.id === leaves))) exitCode = 3; // named in the notes; nothing else about it is said
    const raw = findLingering(stored, all.filter((d) => d.id !== args.replace));
    // Only drafts outside private threads are ever printed or deleted; the rest are counted.
    const found = { superseded: await withoutPrivateThreads(raw.superseded, screenThreads), related: await withoutPrivateThreads(raw.related, screenThreads) };
    const dropped = all.filter((d) => d.dropped && d.id !== stored.id).length;
    if (dropped > 0 && !source.reads) console.error(droppedLine(dropped) + " They are neither listed nor pruned here.");
    const withheld = all.filter((d) => d.private && !d.dropped && d.id !== stored.id).length + raw.superseded.length - found.superseded.length + raw.related.length - found.related.length;
    if (source.reads) console.error(READER_LINE);
    else if (withheld > 0) console.error(withheldLine(withheld, "draft", !!source.closed) + " They are neither listed nor pruned here.");
    related = found.related;
    if (args.pruneSuperseded && mailbox) {
      superseded = found.superseded;
      if (superseded.length > 0) console.error("--prune-superseded: this account uses Google's MCP connection, which cannot delete a draft. The owner deletes the drafts named below in Gmail.");
    } else if (args.pruneSuperseded) {
      for (const d of found.superseded) {
        await call(`drafts/${d.id}`, "DELETE");
        pruned.push(d.id);
      }
      const left = new Set((await listDraftMeta(call, 8, privateList, source.drops)).map((d) => d.id));
      superseded = found.superseded.filter((d) => left.has(d.id));
    } else {
      superseded = found.superseded;
    }
  } catch (e) {
    lingeringError = (e as Error).message;
  }
  if (pruned.length > 0) console.error(`Pruned ${pruned.length} earlier version(s) of this draft: ${pruned.join(", ")}`);
  if (superseded.length > 0) {
    exitCode = 3;
    console.error(
      `LINGERING: ${superseded.length} earlier version(s) of this draft are still in the Drafts folder ` +
        `(same sender, a shared recipient, the same subject):\n  ${superseded.map(describeDraft).join("\n  ")}\n` +
        `Delete them before anything is sent: ${mailbox ? "the owner does that in Gmail." : "re-run with --prune-superseded, or pass --replace <id> next time."}`,
    );
  }
  if (related.length > 0) {
    console.error(
      `NOTE: ${related.length} other draft(s) from this sender to the same people are open. If any was replaced, merged ` +
        `or withdrawn, delete it (gmail-drafts-audit.ts --keep <the ids still in play> --prune):\n  ${related.map(describeDraft).join("\n  ")}`,
    );
  }
  if (lingeringError) {
    exitCode = 4;
    console.error(`LINGERING CHECK COULD NOT RUN: ${lingeringError}\nThe draft is made; check the Drafts folder for earlier versions by hand.`);
  }

  const out = {
    draftId: createdDraftId,
    threadId: createdThreadId ?? null,
    account: args.account,
    replaced: mailbox ? null : (args.replace ?? null),
    attachments: attachments.map((a) => ({ filename: a.filename, bytes: a.bytes.length, sha256: sha256Hex(a.bytes) })),
    pruned,
    superseded: superseded.map(brief),
    related: related.map(brief),
    lingeringCheck: lingeringError ? `failed: ${lingeringError}` : "ok",
    githubAccess: github.githubAccess,
    accessNote: github.accessNote,
    googleAuthuser,
    ...(envelope ? { envelope } : {}),
    ...(mailbox ? { notes: mailbox.notes } : {}),
  };
  console.log(JSON.stringify(out));
  process.exit(exitCode);
}
