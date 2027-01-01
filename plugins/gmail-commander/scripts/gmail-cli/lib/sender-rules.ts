/**
 * Sender rules: mail to certain people may only leave from certain domains.
 *
 * WHY. Mail to one organisation went out from the mailbox's default sender, which belongs to another one. A rule in words
 * had not stopped it, so this is an allow list in code: for the recipients of a rule only its sender domains are good, and
 * everything else is refused, a sender that is missing or cannot be read included. Nothing falls back to a default.
 *
 * WHERE IT HOLDS. `judgeSenders` is the one decision. It is asked at the last step before Google on every way that this
 * plugin has (`guardedGmail` for the CLI and the scripts, `McpMailbox.writeDraft` for Google's connection). For what agents
 * start in other ways `hooks/mail-sender-guard.ts` asks it, as far as that guard can read the call. Never decide it
 * anywhere else.
 *
 * THE FILE: ~/.claude/tools/mail-sender-rules.txt (docs/sender-rules.md, with a template). Lines:
 *   rule <name>                     begins a rule; the lines below belong to it
 *   sender-domain example.com       a domain that may send; exactly this one, no subdomain
 *   recipient-domain example.com    covered, with every subdomain
 *   recipient-address ann@example.net   covered, with its plus forms
 *   never-sender me@example.org     never sends to the people of this rule, also not with the owner's confirmation; an
 *                                   address or a whole domain
 * and for the whole file, wherever they stand:
 *   no-sending                      the guard refuses every way to send that it knows, to anybody
 *   confirm-drafts                  the mail tool makes no draft without the owner's confirmation (draft-confirmation.ts)
 *   send-program /path/to/program [sha256:<64 digits>]   the guards let this one program run although it can send or
 *                                   draft. A file may hold nothing but such lines; then it refuses nothing by itself
 *   confirm-key ecdsa-sha2-nistp256 AAAA...   only confirmations signed by this key count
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
import { cardFor, confirmationFor, contentOf, fieldsOf, headerDifferences, type Confirmation, type Fields, type HeaderFields, type Outside } from "./draft-confirmation.ts";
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
  /** Addresses and domains. */
  never: string[];
  /** Made by the guard when the file cannot be read: then nobody knows whom it covers, and everybody counts. */
  everybody?: true;
}
export interface SenderRules {
  rules: SenderRule[];
  noSending: boolean;
  confirm: boolean;
  confirmKeys: string[];
  /** Programs that the owner allows to send, by path and, when given, by content. */
  programs: Array<{ path: string; sha256?: string | undefined }>;
}
export const NO_RULES: SenderRules = { rules: [], noSending: false, confirm: false, confirmKeys: [], programs: [] };

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const KEY = /^(?:ecdsa-sha2-nistp(?:256|384|521)|ssh-ed25519|sk-[a-z0-9@.-]+) [A-Za-z0-9+/]+=*$/;
const linesOf = (text: string) => text.split(/\r\n|\r|\n/);
/** As two lines are compared: without comments, white space and capitals. */
const comparable = (text: string) => linesOf(text).map((l) => l.trim().replace(/\s+/g, " ").toLowerCase()).filter((l) => l && !l.startsWith("#"));

/** What is wrong with the text of a rules file, by line number, and the rules it gives. */
export function parseSenderRules(text: string): { rules: SenderRules; faults: string[] } {
  const rules: SenderRules = { ...NO_RULES, rules: [], confirmKeys: [], programs: [] };
  const faults: string[] = [];
  const addresses = new Map<SenderRule, string[]>();
  linesOf(text).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const fault = (why: string) => void faults.push(`line ${i + 1} ${why}`);
    const [, word = "", value = ""] = /^(\S+)\s*(.*)$/.exec(line) ?? [];
    const lower = value.toLowerCase();
    if (word === "no-sending" || word === "confirm-drafts") return value ? fault("has something behind a word that stands alone") : void (rules[word === "no-sending" ? "noSending" : "confirm"] = true);
    if (word === "confirm-key") return KEY.test(value) ? void rules.confirmKeys.push(value) : fault("is not one public key (type and key, no comment)");
    if (word === "send-program") {
      const [, path = "", sha256] = /^((?:\/|~\/).*?)(?:\s+sha256:([0-9a-f]{64}))?$/.exec(value) ?? [];
      return path && !/[*?]|\/\.\.?(?:\/|$)|\/$|\ssha256:/.test(path) ? void rules.programs.push({ path, sha256 }) : fault("is not one program by its full path, with at most sha256:<64 digits> behind it");
    }
    if (word === "rule") {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(lower) || rules.rules.some((r) => r.name === lower)) return fault("does not begin a rule with a name of its own (small letters, digits, dashes)");
      const rule: SenderRule = { name: lower, senders: [], domains: [], addresses: listOf([]), never: [] };
      addresses.set(rule, []);
      return void rules.rules.push(rule);
    }
    const rule = rules.rules.at(-1);
    if (!["sender-domain", "recipient-domain", "recipient-address", "never-sender"].includes(word)) return fault("begins with a word that is not known");
    if (!rule) return fault("stands before the first rule");
    if (word.endsWith("-domain")) return DOMAIN.test(lower) ? void (word === "sender-domain" ? rule.senders : rule.domains).push(lower) : fault("is not one domain");
    if (word === "never-sender" && DOMAIN.test(lower)) return void rule.never.push(lower);
    if (!BARE_ADDRESS.test(value)) return fault("is not one bare email address");
    (word === "never-sender" ? rule.never : addresses.get(rule)!).push(lower);
  });
  for (const rule of rules.rules) {
    rule.addresses = listOf(addresses.get(rule)!);
    if (rule.senders.length === 0) faults.push(`rule ${rule.name} names no sender-domain`);
    if (rule.domains.length + rule.addresses.entries.length === 0) faults.push(`rule ${rule.name} names no recipient`);
  }
  if (rules.confirmKeys.length > 0 && !rules.confirm) faults.push("there is a confirm-key, but no confirm-drafts");
  if (rules.rules.length === 0 && !rules.noSending && !rules.confirm && rules.programs.length === 0) faults.push("the file has no rule");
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
  return files.length === 0 ? null : { rules: files.flatMap((r) => r.rules), noSending: files.some((r) => r.noSending), confirm: files.some((r) => r.confirm), confirmKeys: files.flatMap((r) => r.confirmKeys), programs: files.flatMap((r) => r.programs) };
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
      ...rules.rules.map((r) => `Rule ${r.name}: ${count(r.senders.length, "sender domain")}, ${count(r.domains.length, "recipient domain")}, ${count(r.addresses.entries.length, "recipient address").replace("addresss", "addresses")}, ${r.never.length} on the never list.`),
      rules.noSending ? "Sending: the guard refuses it, to everybody." : "Sending: not refused (no no-sending line).",
      rules.confirm ? `Drafts: each needs the owner's confirmation${rules.confirmKeys.length > 0 ? ", signed by a key of this file" : ", by the card"}.` : "Drafts: no confirmation needed (no confirm-drafts line).",
      `Programs that may send: ${rules.programs.length}.`,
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
  /** The sender that the owner confirmed for this one mail. */
  confirmed?: string;
}

/** Why the mail may not go, or undefined. `rule`: the one that refuses. */
export function judgeSenders(rules: SenderRules, { recipients, senders, conversation = [], confirmed }: Envelope): { rule: SenderRule; why: string } | undefined {
  for (const rule of rules.rules) {
    const direct = recipients.some((a) => coveredBy(rule, a));
    if (!direct && !conversation.some((a) => coveredBy(rule, a))) continue;
    const about = direct ? "a recipient" : "the conversation";
    if (senders.some((a) => rule.never.includes(domainOf(a)) || isListed(a, listOf(rule.never.filter((n) => n.includes("@")))))) {
      return { rule, why: `REFUSED by the sender rule "${rule.name}": ${about} is covered by it, and the sender is on its never list. No confirmation changes that. Nothing was made or sent.` };
    }
    if (senders.length > 0 && senders.every((a) => rule.senders.includes(domainOf(a)) || a.toLowerCase() === confirmed)) continue;
    const sender = senders.length === 0 ? "the sender is missing or cannot be read" : "the sender (From, Sender or Reply-To) is not at one of the allowed domains";
    return { rule, why: `REFUSED by the sender rule "${rule.name}": ${about} is covered by it, and ${sender}. Nothing was made or sent. Allowed sender domains: ${rule.senders.join(", ")}. Never use another sender, mailbox or tool for this mail; if no allowed address can send it, ask the owner.` };
  }
  return undefined;
}

/** The rules that this sender does not fit, with the covered people because of whom they count. */
export const outsideOf = (rules: SenderRules, sender: string, recipients: readonly string[], conversation: readonly string[]): Outside[] =>
  rules.rules
    .map((rule) => ({ rule: rule.name, who: [...new Set([...recipients, ...conversation].filter((a) => coveredBy(rule, a)).map((a) => a.toLowerCase()))].sort(), allowed: rule.senders }))
    .filter((o) => o.who.length > 0 && !o.allowed.includes(domainOf(sender)));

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
    return all.flatMap((h) => [...mailboxes(h.value ?? "").addresses, ...(decodeEncodedWords(h.value ?? "").match(/[^\s<>(),;:"']{1,64}@[^\s<>(),;:"']+/g) ?? [])]);
  });
}
export const CONVERSATION_HEADERS = ["From", "Sender", "Reply-To", "To", "Cc", "Bcc", "Delivered-To"];

const FORWARD_SUBJECT = /^\W*(?:fwd?|wg|tr|rv)\s*:/i;
const FORWARD_MARK = /^[>\s]{0,20}(?:-{3,20}\s*(?:forwarded|original) message|begin forwarded message:)/im;
/** The part before the sign has at most 64 characters (RFC 5321). Without that limit a long text takes time by its square. */
const ADDRESS_IN_TEXT = /[^\s<>(),;:"'[\]]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?/gi;
/** What kind of mail this is, and for a forward the addresses in its text: those who took part in what it passes on. */
export function kindOf(mime: MimeMessage, threadId: string | null | undefined): { kind: Fields["kind"]; people: string[] } {
  const answers = !!threadId || ["In-Reply-To", "References"].some((n) => headerOf(mime.headers, n).trim() !== "");
  const forward = FORWARD_SUBJECT.test(decodeEncodedWords(headerOf(mime.headers, "Subject"))) || (!answers && mime.texts.some((t) => FORWARD_MARK.test(t.text)));
  if (!forward) return { kind: answers ? "reply" : "new", people: [] };
  return { kind: "forward", people: [...new Set([...mime.texts, ...mime.files].flatMap((t) => t.text?.match(ADDRESS_IN_TEXT) ?? []))] };
}

/** What the owner has to see before pressing Send. */
export interface ShownEnvelope {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  replyTo: string;
  subject: string;
  /** The text is not the one that the owner's card stood for. */
  textChanged?: true;
  /** True when Gmail was asked what it stored; false when this is only what was sent to it. */
  stored: boolean;
}
export const NO_REPLY_TO = "(not set: answers go to the From address)";
export const envelopeToShow = (headers: readonly Header[], stored: boolean): ShownEnvelope => {
  const h = (name: string) => decodeEncodedWords(headerOf([...headers], name));
  return { from: h("From") || "(not known: Gmail would use the default sender)", to: h("To") || "(none)", ...(h("Cc") ? { cc: h("Cc") } : {}), ...(h("Bcc") ? { bcc: h("Bcc") } : {}), replyTo: h("Reply-To") || NO_REPLY_TO, subject: h("Subject"), stored };
};
export const envelopeLines = (e: ShownEnvelope): string[] => [
  e.stored ? "As Gmail stored it (name these in full when you ask the owner to press Send):" : "As asked for, not read back from Gmail:",
  `  From:     ${e.from}`,
  `  To:       ${e.to}`,
  ...(e.cc ? [`  Cc:       ${e.cc}`] : []),
  ...(e.bcc ? [`  Bcc:      ${e.bcc}`] : []),
  `  Reply-To: ${e.replyTo}`,
  `  Subject:  ${e.subject}`,
  ...(e.textChanged ? ["  Text:     CHANGED since the owner confirmed this draft. Tell the owner that the text is another one."] : []),
];

// ── the last step before Gmail, direct route ──────────────────────────────────

type Json = Record<string, any>;
/** A request to Gmail by its REST path below users/me/. */
export type Rest = (path: string, method?: string, body?: unknown) => Promise<Json>;
export interface Checked {
  rules: SenderRules | null;
  mime: MimeMessage;
  envelope: Envelope;
  fields?: HeaderFields;
  confirmation?: Confirmation;
}
const changed = (c: Confirmation | undefined) => (c?.textChanged ? { textChanged: true as const } : {});
/** What a run without a draft shows. */
export const shownOf = (c: Checked): ShownEnvelope => ({ ...envelopeToShow(c.mime.headers, false), ...changed(c.confirmation) });

const asCard = (fields: Fields, keys: readonly string[]) =>
  `${keys.length > 0 ? "The owner confirms it with a touch: save the card below to a file and run confirm-draft.ts sign <file> in a terminal of theirs." : "Put this card to the owner with AskUserQuestion, unchanged and in full, then run the same command again. Write no record yourself and take no other answer for a yes."}\n${JSON.stringify(cardFor(fields))}`;

export const coveredIn = (rules: SenderRules, people: readonly string[]): string[] => [...new Set(people.filter((a) => isCovered(rules, a)).map((a) => a.toLowerCase()))].sort();
export function assertSenderNamed(fields: HeaderFields): void {
  if (!fields.from.address) throw new SenderError("REFUSED: this draft names no sender. Nothing is taken from a default: name the sender with --from, and the owner confirms it.");
}
/** The confirmation of this draft; throws with the card when there is none. */
export async function confirmed(rules: SenderRules, fields: Fields): Promise<Confirmation> {
  const found = await confirmationFor(fields, rules.confirmKeys);
  if (typeof found !== "string") return found;
  const wrong = fields.outside.map((o) => `"${o.rule}" allows only ${o.allowed.join(", ")}`).join("; ");
  const note = wrong ? ` WRONG SENDER: the sender rule ${wrong}. ${fields.choices.length > 0 ? `Run it again with --from ${fields.choices[0]}` : "Use the mailbox that owns such an address"}, unless the owner asked for this very sender.` : "";
  throw new SenderError(`REFUSED: every draft needs the owner's confirmation of its sender, and ${found}. No draft was made.${note}\n${asCard(fields, rules.confirmKeys)}`);
}

/** Judges a message about to be made from it. Everything that only reads. Throws SenderError. */
export async function checkOutgoing(rest: Rest, message: { raw?: unknown; threadId?: string | null }): Promise<Checked> {
  const rules = loadSenderRules();
  const mime = readMime(message.raw);
  if (!rules) return { rules, mime, envelope: { recipients: [], senders: [] } };
  const envelope: Envelope = envelopeOf(mime.headers);
  const fields = fieldsOf(mime.headers);
  const sender = fields.from.address;
  if (rules.confirm) assertSenderNamed(fields);
  const { kind, people } = kindOf(mime, message.threadId);
  envelope.conversation = people;
  if (message.threadId && rules.rules.length > 0) {
    const thread = await rest(`threads/${message.threadId}?format=metadata&${CONVERSATION_HEADERS.map((h) => `metadataHeaders=${h}`).join("&")}`);
    const messages = (Array.isArray(thread.messages) ? thread.messages : []) as Json[];
    if (messages.length === 0) throw new SenderError("REFUSED: the conversation that this mail answers could not be read, so the sender rules cannot be applied. No draft was made.");
    envelope.conversation = [...people, ...peopleIn(messages.map((m) => ({ headers: (m.payload?.headers ?? []) as Header[] })))];
  }
  // What no confirmation can change is said first, so that the owner is never asked for nothing.
  if (rules.confirm) envelope.confirmed = sender;
  const always = judgeSenders(rules, envelope);
  if (always) throw new SenderError(always.why);
  if (!rules.confirm && !touches(rules, envelope)) return { rules, mime, envelope, fields };
  // Gmail replaces a From that is none of the account's own addresses by the default one, and says nothing (measured 2026-11-21).
  const known = ((await rest("settings/sendAs")).sendAs ?? []) as Array<{ sendAsEmail?: string; isPrimary?: boolean; verificationStatus?: string }>;
  const mine = known.filter((s) => s.isPrimary || s.verificationStatus === "accepted").flatMap((s) => (s.sendAsEmail ? [s.sendAsEmail.toLowerCase()] : []));
  if (!mine.includes(sender)) throw new SenderError("REFUSED by the sender rules: this mailbox cannot send from the named sender, and Gmail would put its default sender in its place. No draft was made. Use the mailbox that owns the address.");
  if (!rules.confirm) return { rules, mime, envelope, fields };
  const { recipients, conversation = [] } = envelope;
  const outside = outsideOf(rules, sender, recipients, conversation);
  const choices = outside.length > 0 ? mine.filter((a) => !judgeSenders(rules, { recipients, conversation, senders: [a] })).sort().slice(0, 2) : [];
  const confirmation = await confirmed(rules, { ...fields, ...contentOf(mime), kind, people: coveredIn(rules, conversation), outside, choices });
  return { rules, mime, envelope, fields, confirmation };
}
const touches = (rules: SenderRules, e: Envelope) => [...e.recipients, ...(e.conversation ?? [])].some((a) => isCovered(rules, a));

/**
 * Makes a draft: judged before, read back after. When it was confirmed, or a rule covers it, and what Gmail stored is not
 * the same, the draft that was just made is deleted again.
 */
async function makeDraft(rest: Rest, body: Json): Promise<Json> {
  const { rules, mime, envelope, fields, confirmation } = await checkOutgoing(rest, (body.message ?? {}) as Json);
  if (confirmation && !confirmation.use()) throw new SenderError("REFUSED: the owner's confirmation was used already, or it cannot be marked as used. No draft was made.");
  const made = await rest("drafts", "POST", body);
  const id = typeof made.id === "string" ? made.id : "";
  const headers = id ? await rest(`drafts/${id}?format=metadata`).then((d) => (d.message?.payload?.headers ?? []) as Header[], () => undefined) : undefined;
  if (rules && fields && (confirmation || touches(rules, envelope))) {
    const wrong = compare(rules, envelope, fields, headers);
    if (wrong) {
      const gone = id ? await rest(`drafts/${id}`, "DELETE").then(() => true, () => false) : false;
      throw new SenderError(`FAILED: ${wrong}. ${gone ? "The draft was deleted again." : `The draft ${id || "(Gmail did not name it)"} may still be in the Drafts folder: NOBODY MAY SEND IT, and the owner has to delete it.`}`);
    }
  }
  ENVELOPES.set(made, { ...envelopeToShow(headers?.length ? headers : mime.headers, !!headers?.length), ...changed(confirmation) });
  return made;
}
/** What is wrong with a stored draft, or undefined. */
export function compare(rules: SenderRules, envelope: Envelope, wanted: HeaderFields, headers: readonly Header[] | undefined): string | undefined {
  if (!headers?.length) return "the draft could not be read back, so nobody knows its sender";
  try {
    const other = headerDifferences(wanted, fieldsOf(headers));
    if (other.length > 0) return `Gmail stored the draft with another ${other.join(" and ")} than was asked for`;
    return judgeSenders(rules, { ...envelope, ...envelopeOf(headers) }) ? "Gmail stored the draft with a sender that is not allowed" : undefined;
  } catch {
    return "the sender or the recipients of the stored draft cannot be read";
  }
}
const ENVELOPES = new WeakMap<object, ShownEnvelope>();
/** The sender and recipients of a draft just made, from the answer that made it. */
export const envelopeOfDraft = (made: object): ShownEnvelope | undefined => ENVELOPES.get(made);
export const rememberEnvelope = (made: object, e: ShownEnvelope): void => void ENVELOPES.set(made, e);

/**
 * The same way to Gmail with the sender rules in it. Making a draft goes through them; every other way to write or send a
 * message is refused, because no program here needs one. Reading and deleting are untouched.
 */
export function guardedGmail(rest: Rest): Rest {
  return async (path, method = "GET", body) => {
    const [route = ""] = path.split("?");
    if (/^(?:GET|HEAD|DELETE)$/i.test(method) || !/^(?:drafts|messages)\b/.test(route)) return rest(path, method, body);
    if (route === "drafts" && method.toUpperCase() === "POST") return makeDraft(rest, (body ?? {}) as Json);
    throw new SenderError("REFUSED: these programs only make drafts. They never send, insert or overwrite a message.");
  };
}

/** The same decision on what a person or agent typed, before any sign-in. Loads the rules, so a broken file stops here too. */
export function judgeAsked(recipients: readonly string[], senders: readonly string[], options: { mustExist?: boolean } = {}): "not covered" | "fits" | "exception" {
  const rules = loadSenderRules(options);
  // With confirmations another sender can be right, when the owner names it; the last step judges that.
  const refused = rules && judgeSenders(rules, { recipients, senders, ...(rules.confirm && senders[0] ? { confirmed: senders[0].toLowerCase() } : {}) });
  if (refused) throw new SenderError(refused.why);
  if (!rules || !recipients.some((a) => isCovered(rules, a))) return "not covered";
  return judgeSenders(rules, { recipients, senders }) ? "exception" : "fits";
}
