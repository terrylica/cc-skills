/**
 * One mail that the owner allows once from a sender outside a sender rule. Never an entry of the allow list.
 *
 * - The sender has to stand on an `exception-sender` line of the rule, and a key on an `exception-key` line. Without a key
 *   there are no exceptions: that is how a computer without a person check is left.
 * - The owner signs exactly one sender, the exact recipients, a hash of subject, text and files, and at most 15 minutes
 *   (`sender-exception.ts approve`). The key has to be one that asks for a touch each time, such as a key of the Secure
 *   Enclave with that setting; this code cannot see whether it does.
 * - It is used up before the draft is made, also when the draft then fails.
 *
 * LIMITS, said plainly: who can change the rules file can name another key, and who can delete files can delete the mark
 * that an exception was used, for as long as it has not run out. Both are acts against the owner, not mistakes.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MimeMessage } from "./mime.ts";
import { headerOf } from "./mime.ts";
import { decodeEncodedWords } from "./private-addresses.ts";
import { SenderError, loadSenderRules, type Envelope, type Exception, type SenderRule } from "./sender-rules.ts";
import { standardFile } from "./standard-folder.ts";
import { startProgram } from "./start-program.ts";

export const NAMESPACE = "mail-sender-exception";
export const MAX_MINUTES = 15;
const SSH_KEYGEN = "/usr/bin/ssh-keygen";

/** What the owner is shown and signs the hash of. */
export interface Content {
  subject: string;
  texts: Array<{ type: string; text: string }>;
  files: Array<{ filename: string; sha256: string }>;
}
export interface Request extends Content {
  rule: string;
  from: string;
  recipients: string[];
}
interface Payload {
  v: 1;
  rule: string;
  from: string;
  recipients: string[];
  digest: string;
  issued: number;
  expires: number;
  nonce: string;
}
export interface SignedException {
  payload: string;
  signature: string;
}

export const contentOfMail = (mime: MimeMessage): Content => ({
  subject: decodeEncodedWords(headerOf(mime.headers, "Subject")),
  texts: mime.texts.map(({ type, text }) => ({ type, text })),
  files: mime.files.map((f) => ({ filename: f.filename, sha256: createHash("sha256").update(Buffer.from(f.bytes, "latin1")).digest("hex") })),
});
export const digestOf = ({ subject, texts, files }: Content): string =>
  createHash("sha256").update(JSON.stringify([subject, texts.map((t) => [t.type, t.text]), files.map((f) => [f.filename, f.sha256])])).digest("hex");
const same = (addresses: readonly string[]) => [...new Set(addresses.map((a) => a.toLowerCase()))].sort();

export const requestFor = (mime: MimeMessage, envelope: Envelope, rule: string): Request => ({ rule, from: envelope.senders[0]?.toLowerCase() ?? "", recipients: same(envelope.recipients), ...contentOfMail(mime) });

/** The text that is signed for a request. */
export function payloadFor(r: Request, minutes = MAX_MINUTES, now = Date.now()): string {
  const payload: Payload = { v: 1, rule: r.rule, from: r.from.toLowerCase(), recipients: same(r.recipients), digest: digestOf(r), issued: now, expires: now + Math.min(minutes, MAX_MINUTES) * 60_000, nonce: crypto.randomUUID() };
  return JSON.stringify(payload);
}

const refuse = (why: string): never => {
  throw new SenderError(`REFUSED: the exception for this mail ${why}. Nothing was made or sent. Only the owner can allow a new one.`);
};

/** The payload when one of the keys signed it and it is in time; otherwise throws. Looks at nothing else. */
export async function verified(signed: SignedException, keys: readonly string[], now = Date.now()): Promise<Payload> {
  if (keys.length === 0) refuse("cannot be used, because exceptions are switched off on this computer (no exception-key line)");
  if (typeof signed?.payload !== "string" || typeof signed.signature !== "string") refuse("cannot be read");
  const dir = mkdtempSync(join(tmpdir(), "sender-exception-"));
  try {
    writeFileSync(join(dir, "keys"), keys.map((k) => `owner namespaces="${NAMESPACE}" ${k}\n`).join(""));
    writeFileSync(join(dir, "sig"), signed.signature);
    const p = startProgram([SSH_KEYGEN, "-Y", "verify", "-f", join(dir, "keys"), "-I", "owner", "-n", NAMESPACE, "-s", join(dir, "sig")], { needs: [], stdin: new Blob([signed.payload]), stdout: "ignore", stderr: "ignore" });
    if ((await p.exited) !== 0) refuse("is not signed by the owner's key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const p = JSON.parse(signed.payload) as Payload;
  if (p.v !== 1 || !/^[0-9a-f-]{36}$/.test(p.nonce) || !(p.issued <= now + 60_000) || !(p.expires - p.issued <= MAX_MINUTES * 60_000)) refuse("is not a valid one");
  if (!(now < p.expires)) refuse("has run out");
  return p;
}

/** Whether a signed exception names this sender and exactly these recipients. Does not use it up; the text is not compared. */
export async function namesEnvelope(signed: SignedException, envelope: Envelope): Promise<boolean> {
  const rules = loadSenderRules();
  const p = await verified(signed, rules?.exceptionKeys ?? []);
  const rule = rules?.rules.find((r) => r.name === p.rule);
  return !!rule?.exceptionSenders.includes(p.from) && same(envelope.senders).join() === p.from && same(envelope.recipients).join() === p.recipients.join();
}

/** For `guardedGmail`: judges the mail against the exception and uses it up. `dryRun` leaves it unused. */
export const exceptionFrom = (signed: SignedException, { dryRun = false } = {}): Exception =>
  async (mime, envelope, rule: SenderRule) => {
    const p = await verified(signed, loadSenderRules()?.exceptionKeys ?? []);
    const from = same(envelope.senders);
    if (p.rule !== rule.name || from.length !== 1 || p.from !== from[0] || !rule.exceptionSenders.includes(p.from)) refuse("names another sender, or one that the rules file does not list as exception-sender");
    if (p.recipients.join() !== same(envelope.recipients).join()) refuse("names other recipients");
    if (p.digest !== digestOf(contentOfMail(mime))) refuse("was given for another subject, text or file");
    if (dryRun) return true;
    const used = standardFile("mail-sender-exceptions-used");
    try {
      mkdirSync(used, { recursive: true });
      writeFileSync(join(used, p.nonce), `${new Date().toISOString()}\n`, { flag: "wx" });
    } catch {
      refuse("was used already, or it cannot be marked as used");
    }
    return true;
  };
