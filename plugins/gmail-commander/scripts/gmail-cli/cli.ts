#!/usr/bin/env bun
/**
 * Gmail CLI - Access Gmail via command line
 *
 * Configuration via environment variables from the calling process (an
 * interactive shell, or a deployment that injects them):
 * - GMAIL_OP_UUID: 1Password item UUID for OAuth credentials
 * - GMAIL_OP_VAULT: 1Password vault (optional, default: Employee)
 */

import {
  createGmailClient,
  listEmails,
  searchEmails,
  readEmailWithImages,
  saveAttachments,
  exportEmails,
  createDraft,
  listDrafts,
  deleteDraft,
  updateDraft,
  printEmails,
  printJson,
  printProgress,
  messageExists,
  ProbeUsageError,
  CANNOT_DOWNLOAD,
  mailboxOf,
  incompleteOf,
  threadSourceOf,
  authorizeVault,
  grantedPermissions,
  WIDER_STAYS,
  getOpUuid,
} from "./lib/index.ts";
import { vaultOf } from "./lib/route.ts";
import { SignInError } from "./lib/sign-in-error.ts";
import { assertReadsOnly, readsOnly } from "./lib/permissions.ts";
import { addressesAsked } from "./lib/addresses.ts";
import { SENDER_EXIT, SenderError, checkSenderRules, envelopeLines, judgeAsked } from "./lib/sender-rules.ts";
import { ArgumentError, atMost, readArguments, type Flag } from "./lib/arguments.ts";
import { approve } from "./lib/approval.ts";
import type { SavedImage, SavedAttachment } from "./lib/types.ts";
import { ApprovalNeededError, ClosedLabelsError, IncompleteAnswerError, PrivateListError, UNCHECKED_EXIT, PrivateMessageError, UncheckedThreadError, checkCandidate, httpReason, loadPrivateAddresses, probeMessageId } from "./lib/private-addresses.ts";

/**
 * Resolve the email body from --body OR --body-file (mutually exclusive).
 *
 * --body wins if both are provided (with a stderr warning) so users who
 * accidentally pass both don't get an opaque "no body" error.
 */
async function resolveBody(
  body: string | undefined,
  bodyFile: string | undefined
): Promise<string | undefined> {
  if (body && bodyFile) {
    console.error("Warning: both --body and --body-file given. Using --body and ignoring --body-file.");
    return body;
  }
  if (body) return body;
  if (bodyFile) {
    const file = Bun.file(bodyFile);
    if (!(await file.exists())) {
      throw new Error(`--body-file path not found: ${bodyFile}`);
    }
    return await file.text();
  }
  return undefined;
}

/**
 * Format an unknown error into something a human can act on.
 *
 * The googleapis library (via gaxios) throws errors whose .message is
 * often empty — particularly for HTTP 5xx responses from a proxy that
 * can't tunnel to the API host. The default `error.message` rendering
 * surfaces an empty "Error:" with no signal. This helper gives the HTTP
 * status, a fixed reason and a category-specific hint. It never prints
 * the request URL or the answer: both can repeat an address or mail.
 */
function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const e = error as Error & {
    response?: { status?: number; statusText?: string; data?: unknown };
    config?: { url?: string; method?: string };
    code?: string;
  };

  if (e.response?.status) {
    const status = e.response.status;
    const method = e.config?.method?.toUpperCase() ?? "?";
    let hint = "";
    if (status === 502 || status === 503 || status === 504) {
      hint = "\n  hint: HTTP 5xx from a gateway often means a proxy can't tunnel to Google. This CLI auto-injects *.googleapis.com into NO_PROXY at startup — if you still see this, check that HTTPS_PROXY is set BEFORE the CLI runs (NO_PROXY is only injected when a proxy is detected).";
    } else if (status === 401) {
      hint = "\n  hint: token expired or revoked. Try `rm ~/.claude/tools/gmail-tokens/$GMAIL_OP_UUID.json` to force re-auth on next run.";
    } else if (status === 403) {
      hint = "\n  hint: OAuth scope insufficient (drafts/attachments need gmail.compose) or 'Send As' alias not configured. Check token scopes with `jq .scope $TOKEN_FILE`.";
    } else if (status === 404) {
      hint = "\n  hint: message / draft ID not found. List existing drafts with `gmail drafts` first.";
    } else if (status === 413) {
      hint = "\n  hint: attachment(s) exceed Gmail's 25 MB per-message limit. Split or use Drive links.";
    }
    return `HTTP ${status} ${method}: ${httpReason(status, e.response.data)}${hint}`;
  }

  // No answer at all: the client's message names the whole request, so only its code is shown.
  if (e.config) return `${e.code ?? "no answer"}: Gmail could not be reached, or its answer could not be read`;

  if (e.code) {
    return `${e.code}${e.message ? ": " + e.message : ""}`;
  }

  return e.message || `(empty Error; type=${e.name ?? "unknown"})`;
}

/** Exit code when mail is shown, or none is, and it is not certain that this is all. */
const INCOMPLETE_EXIT = 8;

/**
 * Print a list. One that may not be complete says so in every form: a line, `complete: false` around the JSON, the exit
 * code. What the drop rules left out is said in the same places, but it is no doubt about the list, so the exit code stays.
 */
function printList(client: Awaited<ReturnType<typeof createGmailClient>>, results: unknown[], asJson: boolean, print: () => void, noun = "message"): void {
  const left = threadSourceOf(client).drops?.leftOut(noun);
  const why = incompleteOf(client);
  if (why) process.exitCode = INCOMPLETE_EXIT;
  if (asJson) {
    printJson(why || left ? { ...(why ? { complete: false, why } : {}), ...(left ? { left_out: left } : {}), results } : results);
    for (const line of [left?.why, why]) if (line) console.error(line);
    return;
  }
  print();
  for (const line of [left?.why, why]) if (line) console.log(line);
}

const USAGE = `
Gmail CLI - Access Gmail via command line

USAGE:
  gmail <command> [options]

COMMANDS:
  auth              Complete browser consent for GMAIL_OP_UUID (or confirm its token works)
                    --read-only: a sign-in that can only read mail. It asks Google for
                    gmail.readonly alone and stores nothing that may do more
                    --show-permissions: only print the permission names that Google gives
                    for the stored sign-in. It opens no consent and changes nothing
  approve [query]   Show Google's question whether an agent may read this mail, to a
                    person at a terminal, and pass on their answer. Only for accounts
                    on Google's connection; see APPROVAL
  list              List recent emails
  search <query>    Search emails using Gmail query syntax
  read <id>         Read a specific email with full body
  export            Export emails to JSON file
  draft             Create a draft email
  drafts            List drafts with draft IDs
  draft-delete <id> Delete a draft by draft ID
  draft-update <id> Replace a draft (make the new one, then delete the old)
  check-list <file> Check a file that is to become the private-address list: its form,
                    and the lines that the .required file beside the standard list
                    names. Needs no account and asks nothing. It names lines by their
                    number, never an address. Exit 0 when it is good, else 1
  check-sender --to <addresses> [--cc ...] [--bcc ...] [--from <address>]
                    What the sender rules say about such a mail. No sign-in, no request
  check-sender-rules <file>
                    Check a file that is to become the sender rules. Faults are named
                    by line number only
  exists --message-id <id> [--label <name>]...
                    Delivery probe for tests: how many messages carry this
                    Message-ID header, and which of INBOX, SPAM, TRASH, SENT and
                    the named user labels they have, as JSON. Only ids and labels
                    are read, never a subject, sender, snippet or body. It skips
                    the private-address screen on purpose: the caller names one
                    Message-ID, and real ones are not guessable.

OPTIONS:
  Every word has to be known: an extra word, an unknown flag, a flag that the command
  does not use, a flag without its value and a second value for a flag that takes one
  end the program before anything is asked. --flag=value is the same as --flag value.
  -n, --number      Number of emails to fetch (default: 10)
  -l, --label       Filter by label (can be used multiple times)
  -q, --query       Search query (for export command)
  -o, --output      Output file path (for export command)
  --json            Output as JSON
  --save-images     Download inline images to disk (for read command)
  --image-dir       Custom output directory for images (implies --save-images)
  --save-attachments Download real file attachments (PDF, docx, …) to disk (for read command)
  --attachment-dir  Custom output directory for attachments (implies --save-attachments)
  --to              Recipients, with a comma between two: name@example.com or Name <name@example.com> (for draft/draft-update)
  --from            Sender alias (for draft/draft-update, auto-detected if replying)
  --subject         Email subject (for draft/draft-update)
  --body            Email body (for draft/draft-update) — mutually exclusive with --body-file
  --body-file       Read email body from a file (for draft/draft-update). Useful for
                    multi-paragraph bodies that are awkward to pass on the shell.
  --attach          File path to attach (for draft/draft-update). Repeatable for
                    multiple attachments. MIME type guessed from extension.
  --reply-to        Message ID to reply to (for draft/draft-update)
  --dry-run         Check everything and make no draft (for draft/draft-update)
  --message-id      RFC 822 Message-ID (for exists); local@domain, <> optional

SENDER RULES:
  ~/.claude/tools/mail-sender-rules.txt can say that every draft needs the owner's
  confirmation of its sender. Then a draft without one ends with exit 9 and prints
  the card to put to the owner; after the yes the same command makes the draft,
  once. What Gmail stored is compared with it. The file can also say that mail to
  certain people may only leave from certain domains. A draft to them, or in a conversation with
  them, from another sender or from none ends with exit 9, and nothing is made.
  Through Google's connection, which takes no sender, it always does. A file that
  cannot be read refuses every draft. After a draft, From, To and Reply-To are
  printed as Gmail stored them: name all three to whoever presses Send.

PRIVATE ADDRESSES:
  A conversation that involves an address listed in
  ~/.claude/tools/gmail-private-addresses.txt (one address per line, # comments)
  is never shown, not even when one message only mentions the address in its text:
  list, search, export and drafts leave the whole thread out and print only a
  count on stderr; read (and draft --reply-to) refuses with exit 5. An address
  with a cut-off time ("... before <UTC time>") is judged by headers only.
  A line "visible-address owner@example.com" closes only where the address can be
  read: through Google's connection, which hides headers of mail with files, it
  does not leave such a conversation out by itself.
  A line "no-ai-domain example.com" adds the NO AI rule: a message to, from or
  copied to that domain (or a subdomain) whose subject says NO AI (also noai,
  NO-AI, NO_AI, full-width, next to Chinese text) is private the same way, and so
  is a reply that links to it. A subject that cannot be read counts as NO AI.
  A list file that exists but cannot be read or parsed refuses with exit 6. No
  file: no screening. If gmail-private-addresses.txt.required stands beside the
  list, it names lines the list must hold: a list that is missing, empty or lacks
  one of them refuses every read with exit 6. A thread that cannot be checked
  because Gmail does not answer is never shown either: read and draft --reply-to
  exit 7, and the others leave it out and count it on a line of its own. A rule in
  this tool, not a lock on the mailbox.

TWO ROUTES:
  An account reaches Gmail directly, or through Google's Gmail MCP connection when
  ~/.claude/tools/gmail-routes.json says so: { "<GMAIL_OP_UUID>": "google-mcp" }.
  The commands are the same. Through Google's connection these end with a message
  of their own, because Google offers no way to do them:
    read --save-images, --image-dir, --save-attachments, --attachment-dir
    draft-delete                  the owner deletes the draft in Gmail
    exists; list -l SPAM or DRAFT
  Drafts are made from the mailbox's own address. When --from or the answered
  message asks for another one, the draft is made and the output says that the
  owner must choose the sender in Gmail. draft-update makes a new draft and leaves
  the old one: the owner deletes it in Gmail.
  A search finds conversations and lists up to five messages of each. Google hides
  most headers of a message with attachments. So a thread with one is shown only
  when every listed private address has a cut-off time, or stands on a
  visible-address line, and everything in the thread came after the latest
  cut-off. Files are named, never opened. A draft with a file is not shown then
  and hides its conversation.
  Mail with a file whose sender also stands in a conversation that a visible-address
  line closes stays closed, because Google hides what it answers. For that the owner
  names the account's addresses: "own_addresses": ["me@example.com"]. Without them
  the check is not done, and a line on stderr says so.
  Google allows 5,000 requests a day, or what gmail-routes.json names for the
  account; the CLI stops before that and says so.

APPROVAL:
  On a Workspace account Google can want a person's approval before an agent reads
  mail from outside. The other commands never ask; they end with exit 7. The owner
  runs "gmail approve" in a terminal of their own. It shows Google's text and all
  of Google's choices, and takes the answer from the keyboard only, with four
  letters that change each time. It does not start in the shell of an agent.
  At the end it says which lasting choices Google confirmed. A query names the mail
  to ask about; without one it is the newest.

CLOSED LABELS:
  gmail-routes.json can also name labels that close mail, for either route:
  { "<GMAIL_OP_UUID>": { "route": "direct", "closed_labels": ["Owner only"] } }.
  A conversation in which any message, sent mail and drafts included, carries one
  of them or a label below it is never shown: read and draft --reply-to exit 5,
  and the others print how many conversations they left out. When a named label is
  not in the mailbox, or labels cannot be read, nothing of the account is shown
  (exit 7).

DROP LIST:
  { "<GMAIL_OP_UUID>": { "route": "direct",
      "drop": { "from": ["news@example.com"], "to": ["team@example.org"] } } }
  Single messages from (From) or to (To, Cc, Bcc) such an address are left out,
  not their conversation. A list says how many, and with --json it is then
  {"left_out": {"dropped": N, "unchecked": N, "why": ...}, "results": [...]}. read
  and draft --reply-to refuse such a message with exit 5. Mail that names the
  address only in a delivery header is not recognised.

FOLDER LIMIT:
  { "<GMAIL_OP_UUID>": { "route": "direct", "folders": ["~/projects/office"] } }
  The account works only when the program is started inside one of these folders,
  compared by the real path. Anywhere else it exits 1 and asks Gmail nothing.
  Write each folder in full or with ~/, without ".."; each has to exist.

READER:
  { "work-reader": { "sign_in": "<GMAIL_OP_UUID>", "reads_visible": ["desk@example.com"],
      "folders": ["~/a/bot"] } }
  An entry without a sign-in of its own. It sees only the conversations in which one
  of its addresses can be read. Each has to stand on a visible-address line of the
  standard list, which closes the same conversations for everybody else. All other
  rules of the account count. Of other mail it says nothing, not even a number.

SIGN-IN FROM THE VAULT:
  "sign_in_from": "<scope>" with "address": "me@example.com" in gmail-routes.json: the
  sign-in comes from that scope of the owner's vault command in every run, and never
  lies on the disk. The vault is asked once a run. If it cannot be used, or belongs
  to another address, the run stops; nothing else is tried. The owner runs "gmail
  auth" in a terminal to store it. Exit 75: the vault was asked too often; do not try
  again.

EXIT CODES:
  0 ok · 1 error · 2 usage (exists) · 5 refused: private message, or on the drop list · 6 private-address list unreadable
  7 not shown: the thread, or the account's closed labels, could not be checked, or
    Google wants a person's approval first
  8 the list is shown, but may not be complete: something could not be checked, or
    Google can have left something out (accounts on Google's connection). What a
    rule leaves out is counted and is no reason. A line says why; with --json the
    answer is then {"complete": false, "why": ..., "results": [...]} instead of a
    plain array. Never report it as "nothing found". In gmail-routes.json such an account says "mailbox": "personal" or
    "mailbox": "workspace". Only the lists of a personal one can be complete; those
    of a Workspace account, or of one that does not say it, end this way. For a
    Workspace account a person can write "lists_complete_until": "YYYY-MM-DD", once
    a test has shown that nothing is missing; it counts for at most 90 days.
  9 refused by the sender rules, or the rules cannot be read: no draft was made

ENVIRONMENT:
  GMAIL_OP_UUID     1Password item UUID for OAuth credentials (required)
  GMAIL_OP_VAULT    1Password vault (default: Employee)
  GMAIL_ROUTES_FILE A second routes file, for a deployment. For an account that it
                    names, its route counts; what the standard file closes stays closed
  GMAIL_PRIVATE_ADDRESSES_FILE
                    A second private-address list that counts beside the standard one
  GMAIL_ALLOW_BROWSER_CONSENT
                    Set to 1 to let a non-interactive process (stdin not a terminal)
                    open the consent page. Without it, such a process exits 1 with
                    the command the operator runs instead.
  HTTPS_PROXY       Honored by gaxios for HTTP egress — but this CLI auto-injects
                    *.googleapis.com into NO_PROXY at startup so corporate proxies
                    that can't tunnel to Google don't cause silent HTTP 502s.

EXAMPLES:
  gmail auth
  gmail list -n 10
  gmail list -l INBOX -l UNREAD --json
  gmail search "from:someone@example.com"
  gmail search "subject:job application after:2026/01/01"
  gmail read 18abc123def
  gmail read 18abc123def --save-images
  gmail read 18abc123def --save-images --image-dir ./attachments/
  gmail read 18abc123def --save-attachments --attachment-dir ./files/
  gmail export -q "label:inbox" -o emails.json -n 100
  gmail draft --to "user@example.com" --subject "Hello" --body "Message body"
  gmail draft --to "user@example.com" --subject "Re: Hello" --body "Reply" --reply-to 18abc123def
  gmail draft --to "user@example.com" --subject "Report" --body-file ./email.txt \\
              --attach ./report.pdf --attach ./screenshot.png
  gmail drafts --json
  gmail draft-delete r8104335052503336070
  gmail draft-update r8104335052503336070 --to "user@example.com" --subject "Updated" --body "New body"

GMAIL SEARCH SYNTAX:
  from:sender@example.com    From specific sender
  to:recipient@example.com   To specific recipient
  subject:keyword            Subject contains keyword
  after:2026/01/01           After date
  before:2026/02/01          Before date
  label:inbox                Has label
  is:unread                  Unread emails
  has:attachment             Has attachment
`;

const FLAGS: Record<string, Flag> = {
  number: { short: "n", value: "a whole number from 1 up" },
  label: { short: "l", value: "a label", many: true },
  query: { short: "q", value: "a search" },
  output: { short: "o", value: "a file path" },
  json: {},
  "save-images": {},
  "image-dir": { value: "a folder" },
  "save-attachments": {},
  "attachment-dir": { value: "a folder" },
  help: { short: "h" },
  to: { value: "the recipients, with a comma between two addresses" },
  from: { value: "an address" },
  subject: { value: "a text" },
  body: { value: "a text" },
  "body-file": { value: "a file path" },
  attach: { value: "a file path", many: true },
  "reply-to": { value: "a message ID" },
  "message-id": { value: "a Message-ID" },
  cc: { value: "the recipients in copy" },
  bcc: { value: "the hidden recipients" },
  "dry-run": {},
  "read-only": {},
  "show-permissions": {},
};
const DRAFT = ["to", "from", "subject", "body", "body-file", "attach", "reply-to", "dry-run"];
/** How many words follow a command, and which flags it uses beside --json and --help. Anything else would be ignored, so it is refused. */
const COMMANDS: Record<string, { words: number; flags: string[] }> = {
  auth: { words: 0, flags: ["read-only", "show-permissions"] },
  approve: { words: Number.POSITIVE_INFINITY, flags: [] },
  list: { words: 0, flags: ["number", "label"] },
  // Words without quotes around them are one search.
  search: { words: Number.POSITIVE_INFINITY, flags: ["number"] },
  read: { words: 1, flags: ["save-images", "image-dir", "save-attachments", "attachment-dir"] },
  export: { words: 0, flags: ["query", "output", "number"] },
  draft: { words: 0, flags: DRAFT },
  drafts: { words: 0, flags: ["number"] },
  "draft-delete": { words: 1, flags: [] },
  "draft-update": { words: 1, flags: DRAFT },
  "check-list": { words: 1, flags: [] },
  "check-sender-rules": { words: 1, flags: [] },
  "check-sender": { words: 0, flags: ["from", "to", "cc", "bcc", "reply-to"] },
  exists: { words: 0, flags: ["message-id", "label"] },
};

const TRIED = "Dry run: every check passed, and no draft was made.";

/** `check-sender`: what the sender rules say about a mail from and to these addresses. */
function checkSender(values: ReturnType<typeof readArguments>): { good: boolean; says: string[] } {
  const asked = (...names: string[]) => names.flatMap((n) => values.all(n).flatMap((v) => addressesAsked(`--${n}`, v)));
  const recipients = asked("to", "cc", "bcc");
  if (recipients.length === 0) throw new ArgumentError("check-sender needs --to, --cc or --bcc");
  const said = judgeAsked(recipients, values.one("from") ? asked("from", "reply-to") : []);
  if (said === "exception") return { good: false, says: ["Not allowed: a sender rule covers these recipients, and the sender is not at one of its domains. Only the owner can make an exception, on the card of the draft."] };
  return { good: true, says: [said === "fits" ? "Allowed: a sender rule covers these recipients, and the sender is at one of its domains." : "No sender rule covers these recipients."] };
}

/** The command line, or an ArgumentError before anything is read or asked. */
function commandLine(argv: string[]) {
  const values = readArguments(argv, FLAGS);
  const [command, ...args] = values.words;
  if (command === undefined || values.has("help")) return undefined;
  const uses = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!uses) throw new ArgumentError(`unknown command ${JSON.stringify(command)}; it is one of ${Object.keys(COMMANDS).join(", ")}`);
  const useless = values.given.find((name) => name !== "json" && !uses.flags.includes(name));
  if (useless) throw new ArgumentError(`--${useless} does nothing for "${command}"${uses.flags.length > 0 ? `, which takes --${uses.flags.join(", --")}` : ""}`);
  atMost(uses.words, args);
  if (values.has("read-only") && values.has("show-permissions")) throw new ArgumentError("--read-only and --show-permissions do not go together");
  const number = values.one("number") ?? "10";
  if (!/^[1-9]\d*$/.test(number)) throw new ArgumentError(`--number needs a whole number from 1 up, not ${JSON.stringify(number)}`);
  return { command, args, values, maxResults: Number(number), asJson: values.has("json") };
}

async function main() {
  const argv = process.argv.slice(2);
  let line: ReturnType<typeof commandLine>;
  try {
    line = commandLine(argv);
  } catch (e) {
    if (!(e instanceof ArgumentError)) throw e;
    console.error(`Error: ${e.message}. Nothing was done; "gmail --help" shows every command and flag.`);
    process.exit(argv[0] === "exists" ? 2 : 1);
  }
  if (!line) {
    console.log(USAGE);
    process.exit(0);
  }
  const { command, args, values, maxResults, asJson } = line;

  if (command === "check-sender-rules" || command === "check-sender") {
    // Neither a sign-in nor the network: for the owner's file before it is put in place, and for agents before they write.
    try {
      const { good, says } = command === "check-sender-rules" ? checkSenderRules(args[0] ?? "") : checkSender(values);
      if (asJson) printJson({ good, says });
      else for (const line of says) (good ? console.log : console.error)(line);
      process.exit(good ? 0 : command === "check-sender" ? SENDER_EXIT : 1);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(e instanceof SenderError ? e.exitCode : 1);
    }
  }
  if (command === "check-list") {
    // Before the list in place, the routes and the sign-in are looked at: it has to work when one of them is broken.
    if (!args[0]) {
      console.error("Error: check-list needs the file to check");
      process.exit(1);
    }
    const { good, says } = checkCandidate(args[0]);
    if (asJson) printJson({ good, says });
    else for (const line of says) (good ? console.log : console.error)(line);
    process.exit(good ? 0 : 1);
  }

  try {
    const readOnly = values.has("read-only");
    if (values.has("show-permissions")) {
      const permissions = await grantedPermissions();
      const reads = readsOnly(permissions);
      if (asJson) printJson({ permissions, reads_only: reads });
      else console.log([...permissions, reads ? "This sign-in only reads mail." : "This sign-in may do more than read mail."].join("\n"));
      return;
    }
    if (command === "auth" && vaultOf(getOpUuid())) {
      const address = await authorizeVault(getOpUuid(), readOnly);
      console.log(`Authorized: GMAIL_OP_UUID=${getOpUuid()} is ${address}. The sign-in is in the vault, and nothing of it is on the disk.`);
      return;
    }
    if (command === "approve") return await approve(args.join(" "));
    // Private addresses: a list file that exists but cannot be read or parsed refuses every command
    // that could show mail, before the token is touched. Each read path also screens on its own.
    if (command !== "auth" && command !== "draft-delete") loadPrivateAddresses();
    // The probe's argument is checked before the token is touched.
    if (command === "exists" && !probeMessageId(values.one("message-id") ?? "")) {
      console.error("Error: exists needs --message-id <local@domain> (angle brackets optional)");
      process.exit(2);
    }
    // The sender rules on what was typed, before the sign-in. What counts is the same check at the last step before Gmail.
    if (command === "draft" || command === "draft-update") {
      const [to, from] = [values.one("to"), values.one("from")];
      const recipients = to ? addressesAsked("--to", to) : [];
      // The sender of a reply is found from the answered message; createDraft judges it then.
      if (from || !values.has("reply-to")) judgeAsked(recipients, from ? addressesAsked("--from", from) : []);
    }
    const client = await createGmailClient({ readOnly, writes: ["draft", "draft-update", "draft-delete"].includes(command) });
    // A sign-in that was there before, or the new one as it is stored: what counts is what Google says now.
    if (readOnly) assertReadsOnly((await grantedPermissions()).join(" "), WIDER_STAYS);

    switch (command) {
      case "auth": {
        // createGmailClient above already ran consent if there was no token; prove the token works.
        const mailbox = mailboxOf(client);
        if (mailbox) {
          await mailbox.probe();
          console.log(`Authorized: GMAIL_OP_UUID=${process.env.GMAIL_OP_UUID} works over Google's MCP connection, which does not say which mailbox it is`);
          break;
        }
        const profile = await client.users.getProfile({ userId: "me" });
        console.log(`Authorized: GMAIL_OP_UUID=${process.env.GMAIL_OP_UUID} is ${profile.data.emailAddress}`);
        break;
      }

      case "list": {
        const emails = await listEmails(client, {
          maxResults,
          ...(values.has("label") ? { labelIds: values.all("label") } : {}),
        });
        printList(client, emails, asJson, () => printEmails(emails));
        break;
      }

      case "search": {
        const query = args.join(" ");
        if (!query) {
          console.error("Error: Search query required");
          process.exit(1);
        }
        const emails = await searchEmails(client, { query, maxResults });
        printList(client, emails, asJson, () => printEmails(emails));
        break;
      }

      case "read": {
        const messageId = args[0];
        if (!messageId) {
          console.error("Error: Message ID required");
          process.exit(1);
        }
        const shouldSaveImages = values.has("save-images") || values.has("image-dir");
        const imageDir = values.one("image-dir");
        const shouldSaveAttachments = values.has("save-attachments") || values.has("attachment-dir");
        const attachmentDir = values.one("attachment-dir");
        if (mailboxOf(client) && (shouldSaveImages || shouldSaveAttachments)) throw CANNOT_DOWNLOAD();

        const result = await readEmailWithImages(client, messageId, {
          saveImages: shouldSaveImages,
          ...(imageDir ? { outputDir: imageDir } : {}),
        });
        if (!result) {
          console.error("Error: Email not found");
          process.exit(1);
        }

        let savedAttachments: SavedAttachment[] = [];
        if (shouldSaveAttachments) {
          savedAttachments = await saveAttachments(client, result.email, attachmentDir);
        }

        if (asJson) {
          printJson({
            ...result.email,
            ...(result.savedImages.length > 0 && { savedImages: result.savedImages }),
            ...(savedAttachments.length > 0 && { savedAttachments }),
          });
        } else {
          const savedMap = new Map<string, SavedImage[]>();
          if (result.savedImages.length > 0) {
            savedMap.set(result.email.id, result.savedImages);
          }
          printEmails([result.email], savedMap);
          if (savedAttachments.length > 0) {
            console.log(`\n--- Saved Attachments (${savedAttachments.length}) ---`);
            for (const sa of savedAttachments) {
              console.log(`  ${sa.savedPath}  (${sa.bytesWritten.toLocaleString()} B, ${sa.attachment.mimeType})`);
            }
          }
        }
        break;
      }

      case "export": {
        const query = values.one("query") ?? "label:inbox";
        const outputPath = values.one("output") ?? "emails.json";
        console.error(`Exporting emails matching: ${query}`);
        const emails = await exportEmails(
          client,
          { query, outputPath, maxResults },
          printProgress
        );
        console.error(`Exported ${emails.length} emails to ${outputPath}`);
        const left = threadSourceOf(client).drops?.leftOut();
        if (left) console.error(left.why);
        const why = incompleteOf(client);
        if (why) {
          console.error(why);
          process.exitCode = INCOMPLETE_EXIT;
        }
        break;
      }

      case "draft": {
        const to = values.one("to");
        const from = values.one("from");
        const subject = values.one("subject");
        const body = await resolveBody(values.one("body"), values.one("body-file"));
        const replyTo = values.one("reply-to");
        const attachments = values.all("attach");

        if (!to || !subject || !body) {
          console.error("Error: --to, --subject, and (--body OR --body-file) are required for draft command");
          process.exit(1);
        }

        const result = await createDraft(client, {
          to,
          ...(from ? { from } : {}),
          subject,
          body,
          ...(replyTo ? { replyToMessageId: replyTo } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(values.has("dry-run") ? { dryRun: true } : {}),
        });

        if (asJson) {
          printJson(result);
        } else {
          console.log(values.has("dry-run") ? TRIED : "Draft created successfully!");
          if (result.draftId) console.log(`Draft ID: ${result.draftId}`);
          if (result.threadId) {
            console.log(`Thread ID: ${result.threadId}`);
          }
          if (result.fromAddress) {
            console.log(`From: ${result.fromAddress}${result.fromAutoDetected ? " (auto-detected from original email)" : ""}`);
          }
          for (const note of result.notes ?? []) console.log(note);
          for (const line of result.envelope ? envelopeLines(result.envelope) : []) console.log(line);
          if (result.draftId) console.log(`\nOpen Gmail to review: https://mail.google.com/mail/u/0/#drafts`);
        }
        break;
      }

      case "drafts": {
        const drafts = await listDrafts(client, maxResults);
        printList(client, drafts, asJson, () => {
          for (const d of drafts) {
            console.log("─".repeat(60));
            console.log(`Draft ID: ${d.draftId}`);
            console.log(`Message ID: ${d.messageId}`);
            console.log(`From: ${d.from}`);
            console.log(`To: ${d.to}`);
            console.log(`Subject: ${d.subject}`);
            console.log(`Date: ${d.date}`);
            console.log(`Snippet: ${d.snippet}`);
          }
          console.log("─".repeat(60));
          console.log(`\n${drafts.length} draft(s)`);
        }, "draft");
        break;
      }

      case "draft-delete": {
        const draftId = args[0];
        if (!draftId) {
          console.error("Error: Draft ID required (use 'drafts --json' to find IDs)");
          process.exit(1);
        }
        await deleteDraft(client, draftId);
        if (asJson) {
          printJson({ deleted: draftId });
        } else {
          console.log(`Deleted draft: ${draftId}`);
        }
        break;
      }

      case "draft-update": {
        const draftId = args[0];
        if (!draftId) {
          console.error("Error: Draft ID required (use 'drafts --json' to find IDs)");
          process.exit(1);
        }
        const to = values.one("to");
        const from = values.one("from");
        const subject = values.one("subject");
        const body = await resolveBody(values.one("body"), values.one("body-file"));
        const replyTo = values.one("reply-to");
        const attachments = values.all("attach");

        if (!to || !subject || !body) {
          console.error("Error: --to, --subject, and (--body OR --body-file) are required for draft-update");
          process.exit(1);
        }

        const result = await updateDraft(client, draftId, {
          to,
          ...(from ? { from } : {}),
          subject,
          body,
          ...(replyTo ? { replyToMessageId: replyTo } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(values.has("dry-run") ? { dryRun: true } : {}),
        });

        if (asJson) {
          printJson(result);
        } else {
          console.log(values.has("dry-run") ? TRIED : mailboxOf(client) ? `Made a new draft: ${result.draftId}` : `Updated draft (old: ${draftId} → new: ${result.draftId})`);
          if (result.threadId) {
            console.log(`Thread ID: ${result.threadId}`);
          }
          if (result.fromAddress) {
            console.log(`From: ${result.fromAddress}${result.fromAutoDetected ? " (auto-detected)" : ""}`);
          }
          for (const note of result.notes ?? []) console.log(note);
          for (const line of result.envelope ? envelopeLines(result.envelope) : []) console.log(line);
          if (result.draftId) console.log(`\nOpen Gmail to review: https://mail.google.com/mail/u/0/#drafts`);
        }
        break;
      }

      case "exists": {
        const id = values.one("message-id");
        if (!id) {
          console.error("Error: exists needs --message-id <id>");
          process.exit(2);
        }
        printJson(await messageExists(client, id, values.all("label")));
        break;
      }
    }
  } catch (error) {
    if (error instanceof PrivateMessageError || error instanceof UncheckedThreadError || error instanceof ClosedLabelsError || error instanceof ApprovalNeededError || error instanceof PrivateListError || error instanceof ProbeUsageError || error instanceof SignInError || error instanceof SenderError) {
      console.error(error.message);
      process.exit(error.exitCode);
    }
    if (error instanceof IncompleteAnswerError) {
      console.error("Nothing is shown, because Gmail's answer was incomplete. This does not say whether there is mail. Try again in a minute.");
      process.exit(UNCHECKED_EXIT);
    }
    console.error("Error:", formatError(error));
    process.exit(1);
  }
}

main();
