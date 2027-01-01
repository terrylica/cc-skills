/**
 * The owner's confirmation of one draft: who it is from, whom it goes to, and its subject.
 *
 * With a line `confirm-drafts` in the rules file every draft needs a record of it, whoever the recipients are. Without a
 * matching record the draft is refused, and the refusal prints the card to put to the owner. Nothing is ever taken from a
 * default.
 *
 * WHERE A RECORD COMES FROM
 *   card   the owner's answer to that card. `hooks/draft-confirmation-card.ts` gets question and answer from Claude Code
 *          itself and writes the record. No second step for the owner.
 *   key    `confirm-draft.ts sign`, a signature by the owner's key, which takes a touch. With a line `confirm-key` in the
 *          rules file only such records count. Then the touch stands in the place of the card.
 *
 * HOW STRONG THAT IS. The card holds against every mistake: a forgotten, wrong or default sender has no record. It does not
 * hold against an agent that means to deceive: whatever runs as the owner's user can write the same file. The guard refuses
 * the plain ways to do that, and no more. Only `confirm-key` with a key that asks for a touch each time closes it.
 *
 * A record is good for one draft and 30 minutes. It is used up before the draft is made, also when the draft then fails.
 * Imports no package, for the scripts that run with bare `bun`.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entriesOf } from "./addresses.ts";
import { headerOf } from "./mime.ts";
import { decodeEncodedWords, type Header } from "./private-addresses.ts";
import { standardFile } from "./standard-folder.ts";
import { startProgram } from "./start-program.ts";

export const NAMESPACE = "mail-draft-confirmation";
export const VALID_MINUTES = 30;
export const RECORDS = "mail-confirmations";
const SSH_KEYGEN = "/usr/bin/ssh-keygen";

/** What the owner confirms. Addresses in small letters; a list in order. */
export interface Fields {
  from: { name: string; address: string };
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
}
interface Payload {
  v: 1;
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
export function fieldsOf(headers: readonly Header[]): Fields {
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
/** The names of the fields that differ. */
export const differences = (a: Fields, b: Fields): string[] =>
  (["from", "to", "cc", "bcc", "replyTo", "subject"] as const).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => (k === "replyTo" ? "Reply-To" : k === "from" ? "From (name and address)" : k[0]!.toUpperCase() + k.slice(1)));

// ── the card ──────────────────────────────────────────────────────────────────

const TITLE = "Make this draft? You send it yourself, in Gmail.";
const NONE = "(none)";
const NO_REPLY_TO = "(none: answers go to From)";
export const YES = "⣿⣶⣿ Yes, draft it from this sender";
export const NO = "⣿⣶⣶ No, not this way";

/** The question, which names every field in full. A record is made only from a question that is exactly this text. */
export const cardText = (f: Fields): string =>
  [
    TITLE,
    `From: ${f.from.name ? `${f.from.name} ` : ""}<${f.from.address}>`,
    `To: ${f.to.join(", ") || NONE}`,
    `Cc: ${f.cc.join(", ") || NONE}`,
    `Bcc: ${f.bcc.join(", ") || NONE}`,
    `Reply-To: ${f.replyTo.join(", ") || NO_REPLY_TO}`,
    `Subject: ${f.subject}`,
  ].join("\n");
/** What the agent passes to the question tool, unchanged. */
export const cardFor = (f: Fields) => ({
  questions: [
    {
      question: cardText(f),
      header: "Draft",
      multiSelect: false,
      options: [
        { label: YES, description: `The draft is made from ${f.from.address}, once, within ${VALID_MINUTES} minutes. Nothing is sent.` },
        { label: NO, description: "No draft is made." },
      ],
    },
  ],
});
export function readCard(text: string): Fields | undefined {
  const m = /^From: (?:(.+) )?<([^<>\s]+)>\nTo: (.*)\nCc: (.*)\nBcc: (.*)\nReply-To: (.*)\nSubject: (.*)$/.exec(text.slice(TITLE.length + 1));
  if (!text.startsWith(`${TITLE}\n`) || !m) return undefined;
  const list = (s: string) => (s.startsWith("(none") ? [] : s.split(", "));
  if ([m[3]!, m[4]!, m[5]!, m[6]!].flatMap(list).some((a) => !/^[^\s@]+@[^\s@]+$/.test(a))) return undefined;
  const f: Fields = { from: { name: m[1] ?? "", address: m[2]! }, to: list(m[3]!), cc: list(m[4]!), bcc: list(m[5]!), replyTo: list(m[6]!), subject: m[7]! };
  return cardText(f) === text ? f : undefined;
}

/** What Claude Code hands to a hook after a question was answered. */
export interface Answered {
  hook_event_name?: string;
  tool_name?: string;
  tool_response?: { answers?: Record<string, unknown> };
}
/** The confirmed drafts in one answered question dialog. */
export const confirmedIn = (input: Answered) =>
  input.hook_event_name !== "PostToolUse" || input.tool_name !== "AskUserQuestion"
    ? []
    : Object.entries(input.tool_response?.answers ?? {}).flatMap(([question, answer]) => {
        const fields = answer === YES ? readCard(question) : undefined;
        return fields && cardText(fields) === question ? [fields] : [];
      });

// ── the records ───────────────────────────────────────────────────────────────

export function payloadFor(fields: Fields, now = Date.now()): string {
  const payload: Payload = { v: 1, fields, issued: now, expires: now + VALID_MINUTES * 60_000, nonce: crypto.randomUUID() };
  return JSON.stringify(payload);
}
export function writeRecord(record: DraftRecord): void {
  const dir = standardFile(RECORDS);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
}
/** The record for exactly these fields that is still good, or in words why there is none. */
export async function confirmationFor(fields: Fields, keys: readonly string[], now = Date.now()): Promise<Confirmation | string> {
  const dir = standardFile(RECORDS);
  let names: string[];
  try {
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
      if (p.v !== 1 || `${p.nonce}.json` !== name || !(p.issued <= now + 60_000) || !(p.expires - p.issued <= VALID_MINUTES * 60_000)) continue;
    } catch {
      continue;
    }
    const other = differences(p.fields, fields);
    if (other.length > 0) {
      if (now < p.expires && other.length <= 2) near = `a confirmation is there, but for another ${other.join(" and ")}`;
      continue;
    }
    if (!(now < p.expires)) near = "the confirmation has run out";
    else if (readdirSync(dir).includes(`${p.nonce}.used`)) near = "the confirmation was used already";
    else if (keys.length > 0 && !(await signedBy(record, keys))) near = "the confirmation is not signed by the owner's key";
    else
      return {
        use() {
          try {
            writeFileSync(join(dir, `${p.nonce}.used`), `${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
            return true;
          } catch {
            return false;
          }
        },
      };
  }
  return near;
}
