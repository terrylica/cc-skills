/**
 * The owner's confirmation of one draft: who it is from, whom it goes to, its subject and files, and the conversation.
 *
 * With a line `confirm-drafts` in the rules file the mail tool makes no draft without a matching record, whoever the
 * recipients are. The refusal prints the card to put to the owner.
 *
 * A SENDER THAT DOES NOT FIT. When a rule covers the mail and the sender is not at one of its domains, the card begins with
 * that in plain words and names the allowed domains. The ordinary yes is not among its answers. First stand the allowed
 * senders of the mailbox, then no draft, and last the exception in words of its own. All of it is part of the record.
 *
 * WHERE A RECORD COMES FROM
 *   card   the owner's answer to that card. `hooks/draft-confirmation-card.ts` gets question and answer from Claude Code
 *          itself and writes the record. It counts only when the whole question, every answer and their order are those
 *          that `cardFor` makes.
 *   key    `confirm-draft.ts sign`, a signature by the owner's key, which takes a touch. With a line `confirm-key` in the
 *          rules file only such records count. Then the touch stands in the place of the card.
 *
 * HOW STRONG THAT IS. The card is for mistakes: a forgotten, wrong or default sender has no record. It does not hold
 * against an agent that means to deceive, because whatever runs as the owner's user can write the same file. The guard
 * refuses some plain ways to do that. `confirm-key` with a key that asks for a touch each time is stronger; what stays open
 * then is a touch given without reading, and a changed rules file.
 *
 * NOT CONFIRMED: the text. The record keeps its hash, and the tool says when the text changed after the yes.
 *
 * A record is good for one draft and 30 minutes. It is used up and deleted before the draft is made, also when the draft
 * then fails. A mark without any content of the mail stays until the time is over, so that a copy does not count again.
 * Imports no package, for the scripts that run with bare `bun`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entriesOf } from "./addresses.ts";
import { headerOf, type MimeMessage } from "./mime.ts";
import { decodeEncodedWords, type Header } from "./private-addresses.ts";
import { standardFile } from "./standard-folder.ts";
import { startProgram } from "./start-program.ts";

export const NAMESPACE = "mail-draft-confirmation";
export const VALID_MINUTES = 30;
export const RECORDS = "mail-confirmations";
const SSH_KEYGEN = "/usr/bin/ssh-keygen";

/** What the headers of a mail say. Addresses in small letters; a list in order. */
export interface HeaderFields {
  from: { name: string; address: string };
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
}
export const KINDS = { new: "a new mail", reply: "a reply", forward: "a forward" } as const;
export interface Outside {
  rule: string;
  /** The covered people because of whom the rule counts. */
  who: string[];
  /** The only domains that may send. */
  allowed: string[];
}
/** What the owner confirms. */
export interface Fields extends HeaderFields {
  files: Array<{ name: string; sha: string }>;
  /** Hash of the text. Shown and kept, but a change is only reported. */
  text: string;
  kind: keyof typeof KINDS;
  /** Covered people in the conversation that the mail answers or forwards. */
  people: string[];
  /** The rules that the sender does not fit; empty for a good sender. */
  outside: Outside[];
  /** With `outside`: senders of this mailbox that would fit, at most two. */
  choices: string[];
}
interface Payload {
  v: 2;
  fields: Fields;
  issued: number;
  expires: number;
  nonce: string;
}
export interface DraftRecord {
  payload: string;
  signature?: string;
}

const flat = (s: string) => decodeEncodedWords(s).normalize("NFC").replace(/\s+/g, " ").trim();
const nameOf = (s: string | undefined) => flat((s ?? "").replace(/^"([^]*)"$/, "$1").replace(/\\(.)/g, "$1"));
const addresses = (value: string) => (value.trim() ? entriesOf(value).map((e) => e.address.toLowerCase()).sort() : []);

/** The fields as the headers of a mail have them. Throws when one cannot be read with certainty. */
export function fieldsOf(headers: readonly Header[]): HeaderFields {
  const h = (name: string) => headerOf([...headers], name);
  const from = h("From").trim() ? entriesOf(h("From")) : [];
  return {
    from: { name: from.length === 1 ? nameOf(from[0]!.name) : "", address: from.length === 1 ? from[0]!.address.toLowerCase() : "" },
    to: addresses(h("To")),
    cc: addresses(h("Cc")),
    bcc: addresses(h("Bcc")),
    replyTo: addresses(h("Reply-To")),
    subject: flat(h("Subject")),
  };
}
const hash = (data: string | Buffer) => new Bun.CryptoHasher("sha256").update(data).digest("hex").slice(0, 16);
/** The files by name and hash, and the hash of the text. */
export const contentOf = (mime: MimeMessage): Pick<Fields, "files" | "text"> => ({
  files: mime.files.map((f) => ({ name: f.filename.normalize("NFC").replace(/[\s\p{C}]+/gu, " ").trim(), sha: hash(Buffer.from(f.bytes, "latin1")) })),
  text: hash(JSON.stringify(mime.texts.map((t) => [t.type, t.text]))),
});

const HEADER_KEYS = ["from", "to", "cc", "bcc", "replyTo", "subject"] as const;
const WORDS: Record<string, string> = { from: "From (name and address)", to: "To", cc: "Cc", bcc: "Bcc", replyTo: "Reply-To", subject: "Subject", files: "attachments", kind: "kind of mail (new, reply or forward)", people: "covered people in the conversation", outside: "warning about the sender", choices: "choice of senders" };
const differing = (a: object, b: object, keys: readonly string[]) => keys.filter((k) => !Bun.deepEquals(a[k as never], b[k as never])).map((k) => WORDS[k]!);
/** The names of the header fields that differ. A name that Gmail added to a bare address is no difference. */
export const headerDifferences = (wanted: HeaderFields, stored: HeaderFields): string[] =>
  differing(wanted, wanted.from.name ? stored : { ...stored, from: { ...stored.from, name: "" } }, HEADER_KEYS);
/** The names of all confirmed fields that differ. The text is none of them. */
export const differences = (a: Fields, b: Fields): string[] => differing(a, b, [...HEADER_KEYS, "files", "kind", "people", "outside", "choices"]);

// ── the card ──────────────────────────────────────────────────────────────────

const TITLE = "Make this draft? You send it yourself, in Gmail.";
const WARNING = "WRONG SENDER FOR THIS MAIL";
const NONE = "(none)";
const NO_REPLY_TO = "(none: answers go to From)";
const BARE = " (no name given; Gmail may add one)";
export const YES = "⣿⣶⣿ Yes, draft it from this sender";
export const NO = "⣿⣶⣶ No, not this way";
/** The answers of the card with a warning. */
export const TAKE = (address: string) => `⣿⣿⣿ Draft it from ${address}`;
export const FIND = (domains: string) => `⣿⣿⣿ No, use a sender at ${domains}`;
export const EXCEPTION = (address: string) => `⣶⣤⣀ Break the rule: draft it from ${address}`;

const list = (all: readonly string[], none = NONE) => all.join(", ") || none;
/** The question, which names every field. A record is made only from a question that is exactly this text. */
export const cardText = (f: Fields): string =>
  [
    ...(f.outside.length > 0
      ? [
          WARNING,
          ...f.outside.map((o) => `Rule "${o.rule}" covers ${list(o.who)}. Allowed sender domains: ${list(o.allowed)}.`),
          `This draft would come from ${f.from.address}, which is not allowed.`,
          `Allowed senders in this mailbox: ${list(f.choices)}`,
          "",
        ]
      : []),
    TITLE,
    `From: ${f.from.name ? `${f.from.name} ` : ""}<${f.from.address}>${f.from.name ? "" : BARE}`,
    `To: ${list(f.to)}`,
    `Cc: ${list(f.cc)}`,
    `Bcc: ${list(f.bcc)}`,
    `Reply-To: ${list(f.replyTo, NO_REPLY_TO)}`,
    `Subject: ${f.subject}`,
    `Attachments: ${list(f.files.map((x) => `${JSON.stringify(x.name)} (sha256 ${x.sha})`))}`,
    `Text: sha256 ${f.text}`,
    `This is ${KINDS[f.kind]}. Covered people in the conversation: ${list(f.people)}`,
  ].join("\n");

const allowedByAll = (outside: readonly Outside[]) => (outside[0]?.allowed ?? []).filter((d) => outside.every((o) => o.allowed.includes(d)));
/** The same draft from an allowed sender of the card. An answer address elsewhere goes with the wrong sender. */
const from = (f: Fields, address: string): Fields => ({ ...f, from: { ...f.from, address }, replyTo: f.replyTo.filter((a) => allowedByAll(f.outside).includes(a.slice(a.lastIndexOf("@") + 1))), outside: [], choices: [] });
/** Every answer of the card, and the draft that it confirms. */
function answersOf(f: Fields): Array<{ label: string; description: string; confirms?: Fields }> {
  const once = `once, within ${VALID_MINUTES} minutes. Nothing is sent.`;
  if (f.outside.length === 0) {
    return [
      { label: YES, description: `The draft is made from ${f.from.address}, ${once}`, confirms: f },
      { label: NO, description: "No draft is made." },
    ];
  }
  const domains = list(allowedByAll(f.outside), "an allowed domain");
  return [
    ...f.choices.map((a) => ({ label: TAKE(a), description: `Allowed by the rule. The draft is made from this sender, ${once}`, confirms: from(f, a) })),
    ...(f.choices.length === 0 ? [{ label: FIND(domains), description: "No draft is made now. The agent has to use a mailbox that owns such an address, and asks again." }] : []),
    { label: NO, description: "No draft is made." },
    { label: EXCEPTION(f.from.address), description: `Against the rule, which allows only ${domains}. This one draft is made from ${f.from.address}, ${once}`, confirms: f },
  ];
}
/** What the agent passes to the question tool, unchanged. */
export const cardFor = (f: Fields) => ({
  questions: [{ question: cardText(f), header: "Draft", multiSelect: false, options: answersOf(f).map(({ label, description }) => ({ label, description })) }],
});

const ADDRESS = /^[^\s@,]+@[^\s@,]+$/;
const DOMAIN = /^[a-z0-9.-]+$/;
const CARD = /^From: (?:(.+) )?<([^<>\s]+)>(?: \(no name given; Gmail may add one\))?\nTo: (.*)\nCc: (.*)\nBcc: (.*)\nReply-To: (.*)\nSubject: (.*)\nAttachments: (.*)\nText: sha256 ([0-9a-f]{16})\nThis is (a new mail|a reply|a forward)\. Covered people in the conversation: (.*)$/;
/** The fields of a card, or undefined when the text is not exactly one. */
export function readCard(text: string): Fields | undefined {
  const at = text.startsWith(`${TITLE}\n`) ? 0 : text.startsWith(`${WARNING}\n`) ? text.indexOf(`\n\n${TITLE}\n`) + 2 : -1;
  const m = at < 0 || at === 1 ? null : CARD.exec(text.slice(at + TITLE.length + 1));
  if (!m) return undefined;
  const items = (s: string) => (s.startsWith("(none") ? [] : s.split(", "));
  const top = at === 0 ? [] : text.slice(0, at - 2).split("\n").slice(1);
  const outside = top.slice(0, -2).map((l) => /^Rule "([a-z0-9-]+)" covers (.*)\. Allowed sender domains: (.*)\.$/.exec(l)).map((r) => (r ? { rule: r[1]!, who: items(r[2]!), allowed: items(r[3]!) } : undefined));
  const choices = at === 0 ? [] : items((top.at(-1) ?? "").replace("Allowed senders in this mailbox: ", ""));
  const [to, cc, bcc, replyTo, people] = [m[3]!, m[4]!, m[5]!, m[6]!, m[11]!].map(items) as [string[], string[], string[], string[], string[]];
  if (outside.includes(undefined) || (at > 0 && outside.length === 0)) return undefined;
  const warnings = outside as Outside[];
  if ([...to, ...cc, ...bcc, ...replyTo, ...people, ...choices, ...warnings.flatMap((o) => o.who)].some((a) => !ADDRESS.test(a)) || warnings.some((o) => o.allowed.length === 0 || o.allowed.some((d) => !DOMAIN.test(d)))) return undefined;
  const files = m[8] === NONE ? [] : [...m[8]!.matchAll(/("(?:[^"\\]|\\.)*") \(sha256 ([0-9a-f]{16})\)(?:, |$)/g)];
  let f: Fields;
  try {
    f = { from: { name: m[1] ?? "", address: m[2]! }, to, cc, bcc, replyTo, subject: m[7]!, files: files.map((x) => ({ name: JSON.parse(x[1]!) as string, sha: x[2]! })), text: m[9]!, kind: (Object.keys(KINDS) as Array<keyof typeof KINDS>).find((k) => KINDS[k] === m[10])!, people, outside: warnings, choices };
  } catch {
    return undefined;
  }
  return cardText(f) === text ? f : undefined;
}

/** What Claude Code hands to a hook after a question was answered. */
export interface Answered {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { questions?: Array<{ question?: unknown; options?: unknown }> };
  tool_response?: { answers?: Record<string, unknown>; annotations?: Record<string, { notes?: unknown }> };
}
const sameOptions = (asked: unknown, mine: Array<{ label: string; description: string }>) =>
  Array.isArray(asked) && asked.length === mine.length && mine.every((o, i) => Object.keys(asked[i] ?? {}).length === 2 && asked[i].label === o.label && asked[i].description === o.description);
/** Whether the owner wrote a note beside the answer of a card: "yes, but ..." is no yes to this draft. */
export const notedIn = (input: Answered): boolean => Object.entries(input.tool_response?.annotations ?? {}).some(([question, a]) => readCard(question) !== undefined && typeof a?.notes === "string" && a.notes.trim() !== "");
/** The drafts confirmed in one answered question dialog. A card with other answers, or in another order, confirms nothing. */
export const confirmedIn = (input: Answered): Fields[] =>
  input.hook_event_name !== "PostToolUse" || input.tool_name !== "AskUserQuestion" || notedIn(input)
    ? []
    : (input.tool_input?.questions ?? []).flatMap(({ question, options }) => {
        const fields = typeof question === "string" ? readCard(question) : undefined;
        if (!fields || !sameOptions(options, cardFor(fields).questions[0]!.options)) return [];
        const confirms = answersOf(fields).find((o) => o.label === input.tool_response?.answers?.[question as string])?.confirms;
        return confirms ? [confirms] : [];
      });

// ── the records ───────────────────────────────────────────────────────────────

export function payloadFor(fields: Fields, now = Date.now()): string {
  const payload: Payload = { v: 2, fields, issued: now, expires: now + VALID_MINUTES * 60_000, nonce: crypto.randomUUID() };
  return JSON.stringify(payload);
}
const NAME = /^[0-9a-f-]{36}\.(?:json|used)$/;
/** Deletes what can count no more: a record names people and a subject, so none stays longer than it is good for. */
function clearOld(dir: string, now = Date.now()): void {
  for (const name of readdirSync(dir).filter((n) => NAME.test(n))) {
    try {
      if (statSync(join(dir, name)).mtimeMs < now - (VALID_MINUTES + 1) * 60_000) rmSync(join(dir, name), { force: true });
    } catch {
      // Another run was first.
    }
  }
}
export function writeRecord(record: DraftRecord): void {
  const dir = standardFile(RECORDS);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  clearOld(dir);
  writeFileSync(join(dir, `${(JSON.parse(record.payload) as Payload).nonce}.json`), JSON.stringify(record), { mode: 0o600, flag: "wx" });
}

/** Whether one of the keys signed this payload for this purpose. */
export async function signedBy(record: DraftRecord, keys: readonly string[]): Promise<boolean> {
  if (typeof record.signature !== "string") return false;
  const dir = mkdtempSync(join(tmpdir(), "draft-confirmation-"));
  try {
    writeFileSync(join(dir, "keys"), keys.map((k) => `owner namespaces="${NAMESPACE}" ${k}\n`).join(""));
    writeFileSync(join(dir, "sig"), record.signature);
    const p = startProgram([SSH_KEYGEN, "-Y", "verify", "-f", join(dir, "keys"), "-I", "owner", "-n", NAMESPACE, "-s", join(dir, "sig")], { needs: [], stdin: new Blob([record.payload]), stdout: "ignore", stderr: "ignore" });
    return (await p.exited) === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Confirmation {
  /** Uses it up. False: somebody else was first, or it cannot be marked. */
  use(): boolean;
  /** The text is not the one that the card stood for. */
  textChanged: boolean;
}
/** The record for exactly these fields that is still good, or in words why there is none. */
export async function confirmationFor(fields: Fields, keys: readonly string[], now = Date.now()): Promise<Confirmation | string> {
  const dir = standardFile(RECORDS);
  let names: string[];
  try {
    clearOld(dir, now);
    names = readdirSync(dir).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n));
  } catch {
    names = [];
  }
  let near = "the owner has not confirmed it";
  for (const name of names) {
    let record: DraftRecord;
    let p: Payload;
    try {
      record = JSON.parse(readFileSync(join(dir, name), "utf-8")) as DraftRecord;
      p = JSON.parse(record.payload) as Payload;
      if (p.v !== 2 || `${p.nonce}.json` !== name || !(p.issued <= now + 60_000) || !(p.expires - p.issued <= VALID_MINUTES * 60_000)) continue;
    } catch {
      continue;
    }
    const other = differences(p.fields, fields);
    if (other.length > 0) {
      if (now < p.expires && other.length <= 2) near = `a confirmation is there, but for another ${other.join(" and ")}`;
      continue;
    }
    if (!(now < p.expires)) near = "the confirmation has run out";
    else if (existsSync(join(dir, `${p.nonce}.used`))) near = "the confirmation was used already";
    else if (keys.length > 0 && !(await signedBy(record, keys))) near = "the confirmation is not signed by the owner's key";
    else
      return {
        textChanged: p.fields.text !== fields.text,
        use() {
          try {
            writeFileSync(join(dir, `${p.nonce}.used`), `${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
            rmSync(join(dir, name), { force: true });
            return true;
          } catch {
            return false;
          }
        },
      };
  }
  return near;
}
