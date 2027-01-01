/**
 * Sender rules: mail to certain people may only leave from certain domains.
 *
 * WHY. Mail to one organisation went out from the mailbox's default sender, which belongs to another one. A rule in words
 * had not stopped it, so this is an allow list in code: for the recipients of a rule only its sender domains are good, and
 * everything else is refused, a sender that is missing or cannot be read included. Nothing falls back to a default.
 *
 * WHERE IT HOLDS. `judgeSenders` is the one decision. It is asked at the last step before Google on every way that this
 * plugin has (`guardedGmail` for the CLI and the scripts, `McpMailbox.writeDraft` for Google's connection), and by
 * `hooks/mail-sender-guard.ts` for what agents start in other ways. Never decide it anywhere else.
 *
 * THE FILE: ~/.claude/tools/mail-sender-rules.txt (docs/sender-rules.md, with a template). Lines:
 *   rule <name>                     begins a rule; the lines below belong to it
 *   sender-domain example.com       a domain that may send; exactly this one, no subdomain
 *   recipient-domain example.com    covered, with every subdomain
 *   recipient-address ann@example.net   covered, with its plus forms
 *   exception-sender me@example.org a second sender the owner may allow for one single mail (sender-exception.ts)
 *   exception-key ecdsa-sha2-nistp256 AAAA...   the public key that signs such an exception; without one there are none
 * GMAIL_SENDER_RULES_FILE names a second file that counts beside it, for a deployment. No variable switches the first off.
 *
 * FAIL CLOSED. No file means no rule, unless `mail-sender-rules.txt.required` stands beside it: that names lines the file
 * has to hold, and then a file that is lost, empty or lacks one of them refuses every draft. A line that is not understood
 * does the same. `mustExist` (the guard's --require) refuses when neither file is there.
 *
 * WHAT IT CANNOT DO. Whether a mail to somebody else is ABOUT the organisation is not decided here: no program can tell
 * from free text. Only what is mechanical is covered: a conversation in which a covered address takes part.
 *
 * An error names a rule and a line number, never an address. Imports no package, for the scripts that run with bare `bun`.
 */
import { readFileSync } from "node:fs";
import { mailboxes } from "./addresses.ts";
import { headerOf, readMime, type MimeMessage } from "./mime.ts";
import { BARE_ADDRESS, decodeEncodedWords, isListed, listOf, type Header, type PrivateAddresses } from "./private-addresses.ts";
import { nothingAt, standardFile } from "./standard-folder.ts";

/** Exit code of a draft that the sender rules refuse, or that cannot be judged by them. */
export const SENDER_EXIT = 9;
export const SENDER_RULES_FILE = "mail-sender-rules.txt";
export const SENDER_RULES_ENV = "GMAIL_SENDER_RULES_FILE";

/** No draft was made, because the sender rules do not allow it or cannot be read. */
export class SenderError extends Error {
  readonly exitCode = SENDER_EXIT;
}

export interface SenderRule {
  name: string;
  senders: string[];
  domains: string[];
  addresses: PrivateAddresses;
  exceptionSenders: string[];
  /** Made by the guard when the file cannot be read: then nobody knows whom it covers, and everybody counts. */
  everybody?: true;
}
export interface SenderRules {
  rules: SenderRule[];
  exceptionKeys: string[];
}

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const KEY = /^(?:ecdsa-sha2-nistp(?:256|384|521)|ssh-ed25519|sk-[a-z0-9@.-]+) [A-Za-z0-9+/]+=*$/;
const linesOf = (text: string) => text.split(/\r\n|\r|\n/);
/** As two lines are compared: without comments, white space and capitals. */
const comparable = (text: string) => linesOf(text).map((l) => l.trim().replace(/\s+/g, " ").toLowerCase()).filter((l) => l && !l.startsWith("#"));

/** What is wrong with the text of a rules file, by line number, and the rules it gives. */
export function parseSenderRules(text: string): { rules: SenderRules; faults: string[] } {
  const rules: SenderRules = { rules: [], exceptionKeys: [] };
  const faults: string[] = [];
  const addresses = new Map<SenderRule, string[]>();
  linesOf(text).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const fault = (why: string) => void faults.push(`line ${i + 1} ${why}`);
    const [, word = "", value = ""] = /^(\S+)\s*(.*)$/.exec(line) ?? [];
    const lower = value.toLowerCase();
    if (word === "exception-key") return KEY.test(value) ? void rules.exceptionKeys.push(value) : fault("is not one public key (type and key, no comment)");
    if (word === "rule") {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(lower) || rules.rules.some((r) => r.name === lower)) return fault("does not begin a rule with a name of its own (small letters, digits, dashes)");
      const rule: SenderRule = { name: lower, senders: [], domains: [], addresses: listOf([]), exceptionSenders: [] };
      addresses.set(rule, []);
      return void rules.rules.push(rule);
    }
    const rule = rules.rules.at(-1);
    if (!["sender-domain", "recipient-domain", "recipient-address", "exception-sender"].includes(word)) return fault("begins with a word that is not known");
    if (!rule) return fault("stands before the first rule");
    if (word.endsWith("-domain")) return DOMAIN.test(lower) ? void (word === "sender-domain" ? rule.senders : rule.domains).push(lower) : fault("is not one domain");
    if (!BARE_ADDRESS.test(value)) return fault("is not one bare email address");
    (word === "exception-sender" ? rule.exceptionSenders : addresses.get(rule)!).push(lower);
  });
  for (const rule of rules.rules) {
    rule.addresses = listOf(addresses.get(rule)!);
    if (rule.senders.length === 0) faults.push(`rule ${rule.name} names no sender-domain`);
    if (rule.domains.length + rule.addresses.entries.length === 0) faults.push(`rule ${rule.name} names no recipient`);
  }
  if (rules.rules.length === 0) faults.push("the file has no rule");
  return { rules, faults };
}

const NOTHING_MADE = "No mail may be made or sent until the owner has corrected it.";
const unreadable = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "error";

/** The file at a path, or null when there is none and nothing says that there must be one. */
function loadOne(path: string, mustExist: boolean): SenderRules | null {
  const broken = (why: string): never => {
    throw new SenderError(`REFUSED: the sender rules ${why}. ${NOTHING_MADE}`);
  };
  const textAt = (file: string, what: string): string | undefined => {
    try {
      return nothingAt(file) ? undefined : readFileSync(file, "utf-8");
    } catch (e) {
      return broken(`cannot be used: ${what} cannot be read (${unreadable(e)})`);
    }
  };
  const must = textAt(`${path}.required`, "the .required file");
  const text = textAt(path, "the file");
  if (text === undefined) return must === undefined && !mustExist ? null : broken("are missing");
  const { rules, faults } = parseSenderRules(text);
  if (faults.length > 0) broken(`cannot be used: ${faults[0]}`);
  if (must !== undefined) {
    const held = new Set(comparable(text));
    const wanted = comparable(must);
    if (wanted.length === 0) broken("cannot be used: the .required file names no line");
    const missing = wanted.findIndex((line) => !held.has(line));
    if (missing >= 0) broken(`lack line ${missing + 1} of the .required file (comments not counted)`);
  }
  return rules;
}

/** The rules in force, or null when this computer has none. Throws SenderError when they cannot be used. */
export function loadSenderRules({ mustExist = false } = {}): SenderRules | null {
  const named = process.env[SENDER_RULES_ENV];
  const files = [loadOne(standardFile(SENDER_RULES_FILE), mustExist && !named), named ? loadOne(named, true) : null].filter((r) => r !== null);
  return files.length === 0 ? null : { rules: files.flatMap((r) => r.rules), exceptionKeys: files.flatMap((r) => r.exceptionKeys) };
}

/** Checks a file before it is put in place. Names lines by their number only. */
export function checkSenderRules(path: string): { good: boolean; says: string[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    return { good: false, says: [`The file cannot be read (${unreadable(e)}).`] };
  }
  const { rules, faults } = parseSenderRules(text);
  if (faults.length > 0) return { good: false, says: [...faults, "Not good: with this file every draft would be refused."] };
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return {
    good: true,
    says: [
      ...rules.rules.map((r) => `Rule ${r.name}: ${count(r.senders.length, "sender domain")}, ${count(r.domains.length, "recipient domain")}, ${count(r.addresses.entries.length, "recipient address").replace("addresss", "addresses")}, ${count(r.exceptionSenders.length, "exception sender")}.`),
      rules.exceptionKeys.length > 0 ? "Exceptions: on, signed by a key in this file." : "Exceptions: off (no exception-key line).",
    ],
  };
}

// ── the decision ──────────────────────────────────────────────────────────────

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase().replace(/\.+$/, "");
const coveredBy = (rule: SenderRule, address: string) => {
  const domain = domainOf(address);
  return rule.everybody || rule.domains.some((d) => domain === d || domain.endsWith(`.${d}`)) || isListed(address, rule.addresses);
};
/** Whether a rule covers this address as a recipient. */
export const isCovered = (rules: SenderRules, address: string): boolean => rules.rules.some((r) => coveredBy(r, address));

export interface Envelope {
  /** To, Cc and Bcc. */
  recipients: readonly string[];
  /** Every address the mail speaks for: From, Sender, Reply-To. Empty: none is named, or it cannot be read. */
  senders: readonly string[];
  /** Everybody in the conversation that the mail answers or forwards. */
  conversation?: readonly string[];
}

/** Why the mail may not go, or undefined. `rule`: the one that refuses. */
export function judgeSenders(rules: SenderRules, { recipients, senders, conversation = [] }: Envelope): { rule: SenderRule; why: string } | undefined {
  for (const rule of rules.rules) {
    const direct = recipients.some((a) => coveredBy(rule, a));
    if (!direct && !conversation.some((a) => coveredBy(rule, a))) continue;
    if (senders.length > 0 && senders.every((a) => rule.senders.includes(domainOf(a)))) continue;
    const about = direct ? "a recipient" : "the conversation";
    const sender = senders.length === 0 ? "the sender is missing or cannot be read" : "the sender (From, Sender or Reply-To) is not at one of the allowed domains";
    return { rule, why: `REFUSED by the sender rule "${rule.name}": ${about} is covered by it, and ${sender}. Nothing was made or sent. Allowed sender domains: ${rule.senders.join(", ")}. Never use another sender, mailbox or tool for this mail; if no allowed address can send it, ask the owner.` };
  }
  return undefined;
}

// ── a MIME message ────────────────────────────────────────────────────────────

const RECIPIENTS = ["to", "cc", "bcc", "resent-to", "resent-cc", "resent-bcc"];
const SENDERS = ["from", "sender", "reply-to", "resent-from", "resent-sender"];

/** The addresses of these headers; undefined when one of them cannot be read with certainty. */
function addressesOf(headers: readonly Header[], names: readonly string[]): string[] | undefined {
  const read = headers.filter((h) => names.includes((h.name ?? "").toLowerCase())).map((h) => mailboxes(decodeEncodedWords(h.value ?? "")));
  // The names may hold encoded commas, so the headers are read as they stand too.
  const plain = headers.filter((h) => names.includes((h.name ?? "").toLowerCase())).map((h) => mailboxes(h.value ?? ""));
  return plain.every((m) => m.certain) ? [...new Set([...plain, ...read].flatMap((m) => m.addresses))] : undefined;
}

/** Sender and recipients as headers give them. Throws when the recipients cannot be read: nobody knows then whom a rule covers. */
export function envelopeOf(headers: readonly Header[]): { recipients: string[]; senders: string[] } {
  const recipients = addressesOf(headers, RECIPIENTS);
  if (!recipients) throw new SenderError("REFUSED: the recipients cannot be read with certainty, so the sender rules cannot be applied. Nothing was made or sent.");
  const from = addressesOf(headers, ["from"]);
  const senders = addressesOf(headers, SENDERS);
  return { recipients, senders: from?.length ? (senders ?? []) : [] };
}

/**
 * Everybody in a conversation, from the headers of its messages. Throws when a message does not say who it is from, or,
 * when headers can be hidden (Google's connection), to whom it went.
 */
export function peopleIn(messages: ReadonlyArray<{ headers: readonly Header[]; hidden?: boolean }>): string[] {
  return messages.flatMap(({ headers, hidden }) => {
    const named = (...names: string[]) => names.some((n) => headerOf([...headers], n).trim() !== "");
    if (!named("From") || (hidden && !named("To", "Cc", "Bcc"))) throw new SenderError("REFUSED: it cannot be read who takes part in the conversation, so the sender rules cannot be applied. No draft was made.");
    // What cannot be read as an address is searched as text, so that a strange old header hides nobody and stops nothing.
    const all = headers.filter((h) => [...RECIPIENTS, ...SENDERS, "delivered-to"].includes((h.name ?? "").toLowerCase()));
    return all.flatMap((h) => [...mailboxes(h.value ?? "").addresses, ...(decodeEncodedWords(h.value ?? "").match(/[^\s<>(),;:"']+@[^\s<>(),;:"']+/g) ?? [])]);
  });
}
export const CONVERSATION_HEADERS = ["From", "Sender", "Reply-To", "To", "Cc", "Bcc", "Delivered-To"];

/** What the owner has to see before pressing Send. */
export interface ShownEnvelope {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  replyTo: string;
  /** True when Gmail was asked what it stored; false when this is only what was sent to it. */
  stored: boolean;
}
export const NO_REPLY_TO = "(not set: answers go to the From address)";
export const envelopeToShow = (headers: readonly Header[], stored: boolean): ShownEnvelope => {
  const h = (name: string) => decodeEncodedWords(headerOf([...headers], name));
  return { from: h("From") || "(not known: Gmail would use the default sender)", to: h("To") || "(none)", ...(h("Cc") ? { cc: h("Cc") } : {}), ...(h("Bcc") ? { bcc: h("Bcc") } : {}), replyTo: h("Reply-To") || NO_REPLY_TO, stored };
};
export const envelopeLines = (e: ShownEnvelope): string[] => [
  e.stored ? "As Gmail stored it (name these in full when you ask the owner to press Send):" : "As asked for, not read back from Gmail:",
  `  From:     ${e.from}`,
  `  To:       ${e.to}`,
  ...(e.cc ? [`  Cc:       ${e.cc}`] : []),
  ...(e.bcc ? [`  Bcc:      ${e.bcc}`] : []),
  `  Reply-To: ${e.replyTo}`,
];

// ── the last step before Gmail, direct route ──────────────────────────────────

type Json = Record<string, any>;
/** A request to Gmail by its REST path below users/me/. */
export type Rest = (path: string, method?: string, body?: unknown) => Promise<Json>;
/** Asked when a rule refuses: true when the owner has allowed exactly this mail once. It is used up by the answer. */
export type Exception = (mime: MimeMessage, envelope: Envelope, rule: SenderRule) => Promise<boolean>;

export interface Checked {
  rules: SenderRules | null;
  mime: MimeMessage;
  envelope: Envelope;
  /** The sender the owner allowed for this one mail. */
  excepted?: string;
}

/** Judges a message about to be made from it. Everything that only reads. Throws SenderError. */
export async function checkOutgoing(rest: Rest, message: { raw?: unknown; threadId?: string | null }, exception?: Exception): Promise<Checked> {
  const rules = loadSenderRules();
  const mime = readMime(message.raw);
  if (!rules) return { rules, mime, envelope: { recipients: [], senders: [] } };
  const envelope: Envelope = envelopeOf(mime.headers);
  if (message.threadId) {
    const thread = await rest(`threads/${message.threadId}?format=metadata&${CONVERSATION_HEADERS.map((h) => `metadataHeaders=${h}`).join("&")}`);
    const messages = (Array.isArray(thread.messages) ? thread.messages : []) as Json[];
    if (messages.length === 0) throw new SenderError("REFUSED: the conversation that this mail answers could not be read, so the sender rules cannot be applied. No draft was made.");
    envelope.conversation = peopleIn(messages.map((m) => ({ headers: (m.payload?.headers ?? []) as Header[] })));
  }
  const refused = judgeSenders(rules, envelope);
  let excepted: string | undefined;
  if (refused) {
    if (!(await exception?.(mime, envelope, refused.rule))) throw new SenderError(refused.why);
    excepted = envelope.senders[0]!.toLowerCase();
  }
  // Gmail replaces a From that is none of the account's own addresses by the default one, and says nothing (measured 2026-11-21).
  if (touches(rules, envelope)) {
    const known = ((await rest("settings/sendAs")).sendAs ?? []) as Array<{ sendAsEmail?: string; isPrimary?: boolean; verificationStatus?: string }>;
    const mine = known.filter((s) => s.isPrimary || s.verificationStatus === "accepted").map((s) => s.sendAsEmail?.toLowerCase());
    const from = mailboxes(headerOf(mime.headers, "From")).addresses;
    if (from.length !== 1 || !mine.includes(from[0]!.toLowerCase())) throw new SenderError("REFUSED by the sender rules: the sender is allowed, but this mailbox cannot send from it, and Gmail would put its default sender in its place. No draft was made. Use the mailbox that owns the address.");
  }
  return { rules, mime, envelope, ...(excepted ? { excepted } : {}) };
}
const touches = (rules: SenderRules, e: Envelope) => [...e.recipients, ...(e.conversation ?? [])].some((a) => isCovered(rules, a));

/**
 * Makes a draft: judged before, read back after. When the rules cover it and the stored sender is not good, the draft that
 * was just made is deleted again.
 */
async function makeDraft(rest: Rest, body: Json, exception?: Exception): Promise<Json> {
  const { rules, mime, envelope, excepted } = await checkOutgoing(rest, (body.message ?? {}) as Json, exception);
  const made = await rest("drafts", "POST", body);
  const covered = rules !== null && touches(rules, envelope);
  const id = typeof made.id === "string" ? made.id : "";
  const headers = id ? await rest(`drafts/${id}?format=metadata`).then((d) => (d.message?.payload?.headers ?? []) as Header[], () => undefined) : undefined;
  if (covered) {
    const now = headers?.length ? envelopeOf(headers) : undefined;
    const good = now && (excepted ? now.senders.every((s) => s.toLowerCase() === excepted) && now.senders.length > 0 : !judgeSenders(rules, { ...envelope, ...now }));
    if (!good) {
      const gone = id ? await rest(`drafts/${id}`, "DELETE").then(() => true, () => false) : false;
      throw new SenderError(`REFUSED by the sender rules: Gmail stored the draft with a sender that is not allowed, or it could not be read back. ${gone ? "The draft was deleted again." : `The draft ${id || "(Gmail did not name it)"} may still be in the Drafts folder: NOBODY MAY SEND IT, and the owner has to delete it.`}`);
    }
  }
  ENVELOPES.set(made, envelopeToShow(headers?.length ? headers : mime.headers, !!headers?.length));
  return made;
}
const ENVELOPES = new WeakMap<object, ShownEnvelope>();
/** The sender and recipients of a draft just made, from the answer that made it. */
export const envelopeOfDraft = (made: object): ShownEnvelope | undefined => ENVELOPES.get(made);
export const rememberEnvelope = (made: object, e: ShownEnvelope): void => void ENVELOPES.set(made, e);

/**
 * The same way to Gmail with the sender rules in it. Making a draft goes through them; every other way to write or send a
 * message is refused, because no program here needs one. Reading and deleting are untouched.
 */
export function guardedGmail(rest: Rest, exception?: Exception): Rest {
  return async (path, method = "GET", body) => {
    const [route = ""] = path.split("?");
    if (/^(?:GET|HEAD|DELETE)$/i.test(method) || !/^(?:drafts|messages)\b/.test(route)) return rest(path, method, body);
    if (route === "drafts" && method.toUpperCase() === "POST") return makeDraft(rest, (body ?? {}) as Json, exception);
    throw new SenderError("REFUSED: these programs only make drafts. They never send, insert or overwrite a message.");
  };
}

/** The same decision on what a person or agent typed, before any sign-in. Loads the rules, so a broken file stops here too. */
export function judgeAsked(recipients: readonly string[], senders: readonly string[], options: { mustExist?: boolean } = {}): boolean {
  const rules = loadSenderRules(options);
  const refused = rules && judgeSenders(rules, { recipients, senders });
  if (refused) throw new SenderError(refused.why);
  return !!rules && recipients.some((a) => isCovered(rules, a));
}
