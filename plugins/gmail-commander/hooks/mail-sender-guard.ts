#!/usr/bin/env bun
/**
 * mail-sender-guard — the sender rules (scripts/gmail-cli/lib/sender-rules.ts) for what an agent starts itself.
 *
 * One checker for every agent program: it reads one tool call as JSON on stdin and refuses it when the call would write to
 * somebody whom a rule covers from a sender that the rule does not allow, or from one that cannot be read. `--program`
 * only chooses how the refusal is said, never what is refused (docs/sender-rules.md has the table of programs).
 *
 *   claude, codex, gemini, zcode, plain   exit 2, the reason on stderr
 *   copilot                               exit 0, {"permissionDecision":"deny",...} on stdout
 *   hermes                                exit 0, {"decision":"block",...} on stdout
 *
 * `--require` also refuses mail when this computer has no rules file at all.
 *
 * WHAT IT SEES
 *   commands        the mail tools of this plugin, gws, gam, curl to a mail API, sendmail and its like, osascript to Mail,
 *                   Outlook and Calendar, other command-line mail tools, compose links, and what a command runs: inline code,
 *                   here-documents and script files
 *   tools           mail, calendar and sharing tools of MCP servers, and browser tools that open a compose link
 *   code written    only a wrong sender that stands in it; a sender that is read at run time is judged when the code runs
 * For Gmail the sender in a one-off command proves nothing, because Gmail replaces an address that is none of the mailbox's
 * own by the default one (measured 2026-11-21). There is one way for a covered recipient: this plugin's own mail tool.
 *
 * With `no-sending` in the rules file it refuses every way to send that it knows, to anybody and from any mailbox, but for
 * the programs that the owner named there (`send-program`). With `confirm-drafts` it refuses drafts past the mail tool, and
 * the plain ways to make the owner's record without the card.
 *
 * NOT A LOCK. It reads what stands in the call and in the files that it runs. What it cannot see is listed in
 * docs/sender-rules.md. There is no escape token, on purpose: the owner asked for a block without one.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { RECORDS, readCard } from "../scripts/gmail-cli/lib/draft-confirmation.ts";
import { isChecker, isTest, workOf } from "./lib/file-work.ts";
import { standingOf, type Standing } from "./lib/named-program.ts";
import { NO_RULES, SenderError, isCovered, judgeSenders, loadSenderRules, type SenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";

type Json = Record<string, unknown>;
export interface Call {
  tool: string;
  input: Json;
  cwd: string;
}

// ── addresses in any text ─────────────────────────────────────────────────────

/** A text with the usual ways to write an at sign and its neighbours undone. */
const readable = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/\\u0040|\\x40|%40|&#0*64;|&#x0*40;|&commat;/gi, "@")
    .replace(/%2B/gi, "+")
    .replace(/%2C/gi, ",")
    .replace(/%3C/gi, "<")
    .replace(/%3E/gi, ">");
/** At most 64 characters before the sign and 253 behind it (RFC 5321). Without the limit a long text takes time by its square. */
const ADDRESS = /[\p{L}\p{N}!#$%&'*+/=?^_`{|}~.-]{0,64}@[\p{L}\p{N}](?:[\p{L}\p{N}.-]{0,252}[\p{L}\p{N}])?/gu;
/** What can stand at either end of an address by the syntax and hardly ever belongs to it: quotes, and the sign of a flag or field. */
const clean = (address: string) => address.replace(/^(?:[^@]*[=/'`{}|])(?=[^@]+@)/, "").replace(/^['`]+/, "");
export const addressesIn = (text: string): string[] => [...new Set((readable(text).match(ADDRESS) ?? []).map(clean))];
/** Also `@example.com` alone, to which a program adds the names. */
const covered = (rules: SenderRules, text: string): boolean => addressesIn(text).some((a) => isCovered(rules, a.startsWith("@") ? `x${a}` : a));

/**
 * The addresses that a text names as sender: right behind the word, with at most a name before it, so that a recipient that
 * stands further on is never taken for the sender. `unread`: a sender is set there, but not as an address.
 */
export function sendersIn(text: string): { senders: string[]; unread: boolean } {
  const t = readable(text);
  const word = String.raw`(?<![\p{L}\p{N}])(?:from|sender|from_?(?:addr(?:ess)?|e?mail)|reply[-_ ]?to|mail-from|envelope-from|send-?as)`;
  const after = String.raw`["'\]\\)]{0,4}\s{0,3}(?:[:=,]|\s)\s{0,3}(?:\(\s*)?["'\\]{0,3}(?:[^"'@,;<>=:(){}$\n]{0,80}["'\\]{0,2}\s?<|["'\\]{1,3}[^"'@<>\n]{1,80}["'\\]{1,3}\s?<)?`;
  const senders = [...t.matchAll(new RegExp(`${word}${after}([\\p{L}\\p{N}._%+-]+@[\\p{L}\\p{N}.-]*[\\p{L}\\p{N}])`, "giu"))].map((m) => m[1]!);
  const unread = new RegExp(`${word}["'\\]]{0,3}\\s{0,3}[:=]\\s{0,3}f?["'\`]?(?:\\$|\\{|%s|[a-z_]\\w*\\s*[(,;)\\n]|process\\.|os\\.)`, "iu").test(t);
  return { senders, unread };
}

// ── what a call would do ──────────────────────────────────────────────────────

export type Finding = { deny: false } | { deny: true; reason: string };
const ALLOW: Finding = { deny: false };
const TOOL_HINT = "Use this plugin's mail tool with an allowed --from: it checks that the mailbox owns the address and reads the stored sender back.";
const deny = (why: string): Finding => ({ deny: true, reason: `${why}\n${TOOL_HINT}` });

interface Mail {
  /** Every address, or the text in which to look for covered ones. */
  to: string;
  /** Undefined: this way to send does not let anybody read which sender it takes. */
  from?: { senders: string[]; unread: boolean } | undefined;
  /** Nobody can read here whom it goes to. */
  hidden?: boolean;
  what: string;
  /** What happens to a mail. Nothing here for an invitation, a sharing notice or a link that only opens a window. */
  does?: "send" | "draft" | undefined;
}
function judge(rules: SenderRules, { to, from, hidden, what, does }: Mail): Finding {
  if (does === "send" && rules.noSending) return { deny: true, reason: `REFUSED: agents do not send mail, to anybody. Found: ${what}. Only the owner sends, by hand. Make a draft with the mail tool and ask the owner to send it, naming From, To and Reply-To. No option or word in the call allows it. If this is only text or an edit of source code, use the Write or Edit tool.` };
  if (does === "draft" && rules.confirm) return { deny: true, reason: `REFUSED: every draft needs the owner's confirmation of its sender, and only this plugin's mail tool checks that. Found: ${what}. Use gmail-draft.ts or \`gmail draft\`; it prints the card for the owner.` };
  const recipients = addressesIn(to).map((a) => (a.startsWith("@") ? `x${a}` : a));
  const senders = from && !from.unread ? from.senders : [];
  const refused = judgeSenders(rules, { recipients, senders });
  if (refused) return deny(`${refused.why}\nFound in: ${what}.`);
  if (hidden) return deny(`REFUSED by the sender rules: ${what} writes to somebody, and it cannot be read here to whom, so nobody can say whether a rule covers it. Write the recipients out.`);
  return ALLOW;
}
const first = (...all: Array<() => Finding>): Finding => {
  for (const f of all) {
    const r = f();
    if (r.deny) return r;
  }
  return ALLOW;
};

// ── links that open a new mail ────────────────────────────────────────────────

const COMPOSE = /mailto:[^\s"'<>]+|https?:\/\/(?:mail\.google\.com|outlook\.(?:live|office|office365|cloud)\.[a-z.]+)\/[^\s"'<>]*/gi;
const MAIL_PAGE = /mail\.google\.com|outlook\.(?:live|office|office365)\.com|outlook\.cloud\.microsoft/i;
/** Looking for mail, not writing one. */
const SEARCH_PAGE = /#search|[?&]q=/i;
const composes = (url: string) => /^mailto:/i.test(url) || /[?&#](?:view=cm|tf=cm|to=|cc=|bcc=)|compose/i.test(url);
function links(rules: SenderRules, text: string): Finding {
  const found = (readable(text).match(COMPOSE) ?? []).filter(composes);
  return judge(rules, { to: found.join(" "), what: "a link that opens a new mail, which uses whatever sender the mail program chooses" });
}

// ── code ──────────────────────────────────────────────────────────────────────

const GMAIL_CODE = /gmail\.googleapis\.com|googleapis\.com\/(?:upload\/)?gmail|gmail_v1|build\(\s*["']gmail["']|google\.gmail\s*\(|@googleapis\/gmail|gmail\.users\b|\bgmail\(\s*\{|\bgmail_?(?:base|api|url|endpoint|root)\b|users\/me\/(?:messages|drafts)|gmailmcp\.googleapis\.com/i;
const GMAIL_WRITE = /(?:messages|drafts)(?:\/send\b|\s*(?:\(\s*\))?\s*\.\s*(?:send|create|insert|update|import_?)\s*\()|create_draft|(?:drafts|messages\/(?:import|insert))\b[\s\S]{0,400}(?:POST|PUT)|(?:POST|PUT)\b[\s\S]{0,400}\b(?:drafts|messages\/(?:import|insert))\b/i;
const OTHER_SEND = new RegExp(
  [
    String.raw`smtplib|SMTP(?:_SSL)?\(|aiosmtplib|yagmail|nodemailer|createTransport\(|\bsendmail\b|\bmsmtp\b|Net::SMTP|lettre::`,
    String.raw`graph\.microsoft\.com[\s\S]{0,200}(?:sendMail|/messages|/reply|/forward|createReply|createForward)|/sendMail\b`,
    String.raw`api\.(?:resend|sendgrid|mailgun|postmarkapp|brevo|mailersend)\.(?:com|net)|resend\.emails|sgMail\.|SendEmailCommand|send_(?:raw_)?email\(`,
    String.raw`outgoing message|MFMailCompose|Outlook\.Application`,
  ].join("|"),
  "i",
);
const CALENDAR_CALL = /events\s*(?:\(\s*\))?\s*\.\s*(?:insert|patch|update|import_?)\s*\(|calendar\/v3\/calendars/i;
const SHARE_SEND = /permissions\s*(?:\(\s*\))?\s*\.\s*create\s*\(|drive\/v3\/files\/[^\s"']*\/permissions/i;
const NO_NOTICE = /sendNotificationEmail["']?\s*[:=]\s*["']?false/i;
/** Code that sends, not only names it: the library or service, and the call. */
const SENDS_NOW = (code: string) =>
  (GMAIL_CODE.test(code) && /(?:messages|drafts)(?:\/send\b|\s*(?:\(\s*\))?\s*\.\s*send\s*\()/i.test(code)) ||
  (/smtplib|aiosmtplib|yagmail|nodemailer|Net::SMTP/i.test(code) && /\.\s*(?:send_message|sendmail|sendMail|send|send_mail)\s*\(/.test(code)) ||
  (/graph\.microsoft\.com/i.test(code) && /\/sendMail\b|\/send\b|\/reply\b|\/forward\b/.test(code)) ||
  (/api\.(?:resend|sendgrid|mailgun|postmarkapp|brevo|mailersend)\.(?:com|net)|@sendgrid\/mail|from ["']resend["']|client-ses/i.test(code) && /\bPOST\b|\.send\s*\(|urlopen\(|requests\.post/.test(code));
/** Mail programs that code starts: the words of a list, a template or a string, read as one command. */
const asCommands = (code: string) => code.replace(/^[ \t]*(?:\/\/|\*[ \t]|#(?!!)).*$/gm, "").replace(/["'`][ \t\r\n]{0,80},[ \t\r\n]{0,80}["'`]/g, " ");
const STARTS_SEND = /\bgmail["'`]?\s+(?:\+(?:send|reply|reply-all|forward)\b|(?:users\s+)?(?:messages|drafts)\s+send\b)|\bgam\b[^\n]{0,200}\bsendemail\b|\borca\s+google\s+g?mail\s+(?:send|reply|forward)\b|(?:^|["'`|;&(])[ \t]{0,8}(?:\/usr\/s?bin\/)?(?:mail|mailx|mutt|sendmail|msmtp|ssmtp|swaks)[ \t]+(?:-[A-Za-z]|[^\s"'`]{1,64}@)|application\s*\(?\s*\\?["'](?:Mail|Microsoft Outlook)\\?["'][\s\S]{0,2000}\bsend\b/im;
const STARTS_DRAFT = /\bgmail["'`]?\s+(?:users\s+)?drafts\s+(?:create|update)\b|\borca\s+google\s+g?mail\s+draft\b/i;
/** A request that writes a draft: the path, and the method or the function that posts, near each other. */
const DRAFT_REQUEST = /\bdrafts["'`)\s,?}][^;]{0,300}(?:\bPOST\b|\bPUT\b|\.\s*(?:post|put)\s*\()|(?:\.\s*(?:post|put)\s*\(|["'`](?:POST|PUT)["'`]\s*,)[^;\n]{0,200}\bdrafts\b/;
const DRAFTS_NOW = (code: string) => GMAIL_CODE.test(code) && (/drafts\s*(?:\(\s*\))?\s*\.\s*(?:create|update)\s*\(|create_draft/i.test(code) || DRAFT_REQUEST.test(code));
const PHP_MAIL = /(?<![\w>$:])mail\s*\(/;
/** A click on Send, or its key, where the same call says that the page is a mailbox. */
const SEND_BUTTON = /(?:^|["'`=:>\s(])(?:Send|Send now|Schedule send|Senden|Enviar|\u53d1\u9001|\u50b3\u9001)(?:$|["'`<\s)\u202a])|(?:Meta|Control|ControlOrMeta|Cmd|Command|Ctrl)\s*\+\s*Enter/im;
const clicksSend = (text: string) => /mail\.google\.com|\bgmail\b|outlook/i.test(text) && SEND_BUTTON.test(text) && /click|press|keystroke|tap\b|send button/i.test(text);
const BROWSER_WRITE = /\.(?:fill|type|press|click|pressSequentially)\s*\(|browser_(?:type|fill|click)|keystroke/i;

const sendsMail = (code: string) => (GMAIL_CODE.test(code) && GMAIL_WRITE.test(code)) || OTHER_SEND.test(code) || (CALENDAR_CALL.test(code) && /attendees/i.test(code)) || (SHARE_SEND.test(code) && !NO_NOTICE.test(code)) || (MAIL_PAGE.test(code) && BROWSER_WRITE.test(code));

/** Code that is about to run. `written`: only being written, so a sender that is not in it is no reason yet. */
function code(rules: SenderRules, text: string, what: string, written = false, trusted: () => boolean = () => false): Finding {
  const link = written ? ALLOW : links(rules, text);
  if (link.deny) return link;
  if (!written) {
    const commands = asCommands(text);
    if (SENDS_NOW(text) || STARTS_SEND.test(commands) || (/php/.test(what) && PHP_MAIL.test(text)) || (MAIL_PAGE.test(text) && clicksSend(text))) {
      const r = judge(rules, { to: "", what: `${what}, which sends mail`, does: "send" });
      if (r.deny && !trusted()) return r;
    }
    if (DRAFTS_NOW(text) || STARTS_DRAFT.test(commands)) {
      const r = judge(rules, { to: "", what: `${what}, which makes a draft`, does: "draft" });
      if (r.deny && !trusted()) return r;
    }
  }
  if (!sendsMail(text) || !covered(rules, text)) return ALLOW;
  const from = sendersIn(text);
  if (written && (from.senders.length === 0 || from.unread)) return ALLOW;
  return judge(rules, { to: text, from, what });
}

/** A confirmation comes from the owner's answer alone. These are the plain ways to make one without it. */
const LOOKS = /^(?:ls|stat|cat|head|tail|wc|git|gh|rg|grep|find|diff|echo|printf|du|file)$/;
function meddles(rules: SenderRules, program: string, text: string): Finding {
  if (!rules.confirm || LOOKS.test(program) || /^(?:bun|bunx)\n(?:test|build)\b/.test(text)) return ALLOW;
  return text.includes(`${RECORDS}/`) || (INTERPRETERS.has(program) && (/draft-confirmation-card\.ts(?:\s|$)/.test(text) || (/draft-confirmation/.test(text) && /writeRecord\s*\(/.test(text)))) ? { deny: true, reason: "REFUSED: a confirmation of a draft is made by the owner's answer to the card, never by an agent. Put the card that the mail tool prints to the owner." } : ALLOW;
}

// ── the shell ─────────────────────────────────────────────────────────────────

export interface Word {
  text: string;
  /** Holds a variable or a command whose value is not known here. */
  open: boolean;
}
export interface Segment {
  words: Word[];
  /** What a here-document or here-string gives it. */
  input: string;
  /** The program before it in a pipe. */
  piped?: Segment | undefined;
}

/** Splits a command into simple commands, with quotes, comments, substitutions and here-documents understood. */
export function segmentsOf(command: string, level = 0): Segment[] {
  if (level > 20) throw new Error("commands stand in each other too deep to be read");
  const out: Segment[] = [];
  const nested: string[] = [];
  const waiting: Array<{ end: string; of: Segment; strip: boolean }> = [];
  let seg: Segment = { words: [], input: "" };
  let word: Word | undefined;
  let hereString = false;
  let hereDoc: boolean | undefined;
  const put = (s: string, open = false) => {
    word ??= { text: "", open: false };
    word.text += s;
    word.open ||= open;
  };
  const endWord = () => {
    if (!word) return;
    if (hereDoc !== undefined) waiting.push({ end: word.text, of: seg, strip: hereDoc });
    else if (hereString) seg.input += word.text;
    else seg.words.push(word);
    [hereDoc, hereString, word] = [undefined, false, undefined];
  };
  const end = (pipe = false) => {
    endWord();
    const before = seg;
    if (seg.words.length > 0 || seg.input) out.push(seg);
    seg = { words: [], input: "", piped: pipe ? before : undefined };
  };
  /** The text up to the bracket that closes the one before `i`. */
  const inside = (i: number, close: string, openSign: string): number => {
    let depth = 1;
    let quote = "";
    for (; i < command.length; i++) {
      const c = command[i]!;
      if (c === "\\") i++;
      else if (quote) quote = c === quote ? "" : quote;
      else if (c === "'" || c === '"') quote = c;
      else if (c === openSign) depth++;
      else if (c === close && --depth === 0) return i;
    }
    return i;
  };
  /** At a `$` or a backtick: takes what belongs to it and returns the last index. */
  const expansion = (i: number): number => {
    if (command[i] === "`") {
      const to = command.indexOf("`", i + 1);
      const stop = to < 0 ? command.length : to;
      nested.push(command.slice(i + 1, stop));
      put(command.slice(i, stop + 1), true);
      return stop;
    }
    if (command[i + 1] === "(") {
      const stop = inside(i + 2, ")", "(");
      nested.push(command.slice(i + 2, stop));
      put(command.slice(i, stop + 1), true);
      return stop;
    }
    if (command[i + 1] === "{") {
      // Braces and quotes can stand in it again: ${A[@]+"${A[@]}"}, ${x:-$(command)}.
      const stop = inside(i + 2, "}", "{");
      const text = command.slice(i + 2, stop);
      if (/\$\(|`/.test(text)) nested.push(`echo ${text}`);
      put(command.slice(i, stop + 1), true);
      return stop;
    }
    const name = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(command.slice(i, i + 200))?.[0];
    put(name ?? "$", !!name);
    return i + (name?.length ?? 1) - 1;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\") {
      if (command[i + 1] !== "\n") put(command[i + 1] ?? "");
      i++;
    } else if (c === "'" || (c === "$" && command[i + 1] === "'")) {
      const from = c === "$" ? i + 2 : i + 1;
      let to = command.indexOf("'", from);
      if (to < 0) to = command.length;
      put(command.slice(from, to));
      i = to;
    } else if (c === '"') {
      put("");
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && /["\\$`\n]/.test(command[i + 1] ?? "")) put(command[++i] === "\n" ? "" : command[i]!);
        else if (command[i] === "$" || command[i] === "`") i = expansion(i);
        else put(command[i]!);
      }
    } else if (c === "$" || c === "`") i = expansion(i);
    else if (c === "#" && !word) {
      const to = command.indexOf("\n", i);
      i = (to < 0 ? command.length : to) - 1;
    } else if (command.startsWith("<<<", i)) {
      endWord();
      hereString = true;
      i += 2;
    } else if (command.startsWith("<<", i)) {
      endWord();
      hereDoc = command[i + 2] === "-";
      i += hereDoc ? 2 : 1;
    } else if (/[<>]/.test(c) && command[i + 1] === "(") {
      const stop = inside(i + 2, ")", "(");
      nested.push(command.slice(i + 2, stop));
      put(command.slice(i, stop + 1), true);
      i = stop;
    } else if (c === "\n") {
      end();
      for (const w of waiting.splice(0)) {
        // Line by line up to the end mark; without one it takes the rest.
        let to = i + 1;
        let found = false;
        while (to < command.length && !found) {
          const stop = command.indexOf("\n", to);
          const line = command.slice(to, stop < 0 ? command.length : stop);
          found = (w.strip ? line.replace(/^\t+/, "") : line) === w.end;
          if (!found) to = stop < 0 ? command.length : stop + 1;
          else {
            w.of.input += command.slice(i + 1, Math.max(i + 1, to - 1));
            i = stop < 0 ? command.length : stop;
          }
        }
        if (!found) {
          w.of.input += command.slice(i + 1);
          i = command.length;
        }
      }
    } else if (c === ">") {
      // `echo x>f`: the sign begins a word of its own, but for `2>`, `&>` and `>>`.
      if (word && !/^(?:\d?|&)>?$/.test(word.text)) endWord();
      put(c);
      if (command[i + 1] === "|") i++;
    } else if (c === "|") {
      const or = command[i + 1] === "|";
      if (or || command[i + 1] === "&") i++;
      end(!or);
    } else if (c === ";" || c === "&" || c === "(" || c === ")") {
      if (c === "&" && (command[i + 1] === ">" || command[i - 1] === ">")) put(c);
      else end();
    } else if (/\s/.test(c)) endWord();
    else put(c);
  }
  end();
  return [...out, ...nested.flatMap((n) => segmentsOf(n, level + 1))];
}

const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nohup", "time", "do", "then", "else", "if", "while", "until", "{", "!", "nice", "caffeinate", "builtin", "uv", "uvx", "run", "npx", "bunx", "xargs", "tool"]);
/** `npm exec x`, `poetry run x`: two words before the program. Not `npm run x`, which names a task. */
const STARTS = /^(?:(?:npm|pnpm|yarn) (?:exec|dlx|x)|(?:pipx|poetry|pdm|hatch|rye) run|bun x)$/;
const baseName = (path: string) => path.split("/").pop() ?? path;

const PLUGIN_ROOT = /\$\(\s*(?:\S{0,200}\/)?cc-plugin-root\s+["']?gmail-commander["']?(?:\s+["']?cc-skills["']?)?\s*(?:2>\s*\/dev\/null\s*)?\)/g;
/** What `$(cc-plugin-root gmail-commander)` gives: the place in Claude Code's own record of installed plugins. */
function pluginRoot(asWritten: string): string {
  try {
    const record = JSON.parse(readFileSync(resolve(process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), ".claude"), "plugins/installed_plugins.json"), "utf8")) as Json;
    const found = (record.plugins as Record<string, Array<{ installPath?: string }>>)["gmail-commander@cc-skills"];
    return found?.[0]?.installPath ?? asWritten;
  } catch {
    return asWritten;
  }
}
/** Values that the command itself gives to variables. */
function withVariables(all: Segment[]): Segment[] {
  const known = new Map<string, string>();
  const fill = (w: Word): Word => {
    if (!w.open) return w;
    const text = w.text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (whole, a: string | undefined, b: string | undefined) => known.get((a ?? b)!) ?? whole);
    return { text: text.replace(PLUGIN_ROOT, pluginRoot), open: /\$[({\w@*]|`/.test(text.replace(PLUGIN_ROOT, pluginRoot)) };
  };
  return all.map((s) => {
    const words = s.words.map(fill);
    for (const w of words) {
      const set = /^([A-Za-z_]\w*)=([^]*)$/.exec(w.text);
      if (set && !w.open) known.set(set[1]!, set[2]!);
      else if (!set && !/^(?:export|local|readonly|declare|typeset)$/.test(w.text)) break;
    }
    return { ...s, words, input: fill({ text: s.input, open: true }).text };
  });
}

/** The flags of wrappers that take the next word as their value. A short one means something else in each: `time -p` takes none. */
const LONG_VALUE =
  /^--(?:with(?:-editable|-requirements)?|(?:only-|no-)?(?:group|extra)|package|python(?:-platform)?|from|directory|project|env-file|config-file|cache-dir|(?:default-)?index(?:-url)?|extra-index-url|find-links|(?:refresh|upgrade|reinstall)-package|link-mode|resolution|prerelease|exclude-newer|color|workspace|user|unset|chdir|adjustment|max-args|max-procs)$/;
const SHORT_VALUE: Record<string, string> = { uv: "pifPC", npx: "pw", npm: "pw", bunx: "p", sudo: "ughpCTDRrtU", env: "uCP", nice: "n", xargs: "nIPLsdaEJ", caffeinate: "tw", exec: "a" };
const takesValue = (wrapper: string, flag: string) => LONG_VALUE.test(flag) || (/^-[A-Za-z]$/.test(flag) && !!SHORT_VALUE[wrapper]?.includes(flag[1]!));
/** The words from the program on, without assignments, wrappers and their flags. */
function programOf(words: Word[]): Word[] {
  let i = 0;
  let wrapped = false;
  /** Whose flags come next. */
  let wrapper = "";
  for (; i < words.length; i++) {
    const w = words[i]!.text;
    if (/^[A-Za-z_]\w*=/.test(w)) continue;
    if (w === "function" && words[i + 1]) {
      i++;
      wrapped = true;
      continue;
    }
    if (words[i + 1] && STARTS.test(`${baseName(w)} ${words[i + 1]!.text}`)) {
      i++;
      wrapper = baseName(w) === "bun" ? "bunx" : "npm";
      wrapped = true;
      continue;
    }
    if (WRAPPERS.has(baseName(w)) && w !== "") {
      wrapped = true;
      if (!/^(?:run|tool)$/.test(w)) wrapper = baseName(w) === "uvx" ? "uv" : baseName(w);
      continue;
    }
    if (/^g?timeout$/.test(baseName(w))) {
      while (words[i + 1] && /^(?:-|\d)/.test(words[i + 1]!.text)) i++;
      wrapped = true;
      continue;
    }
    // `uv run -m a.b` is `python -m a.b`.
    if (wrapper === "uv" && /^(?:-m|--module)$/.test(w)) return [{ text: "python", open: false }, { text: "-m", open: false }, ...words.slice(i + 1)];
    // The value of a flag is never the program: `uv run --with ruff mailer.py` runs mailer.py.
    if (wrapped && w.startsWith("-")) {
      if (takesValue(wrapper, w)) i++;
      continue;
    }
    break;
  }
  // Behind a wrapper the first word is the program, whatever files stand behind it: `sudo cp a.sh /opt`. Only behind a flag
  // that is not known here it can be that flag's value. Then the first known word counts.
  const program = (w: Word) => baseName(w.text).replace(/^python[\d.]+$/, "python");
  const starts = (w: Word) => INTERPRETERS.has(program(w)) || SENDMAILS.has(program(w)) || /^(?:gws|gwscli|gam|curl|osascript)$/.test(program(w));
  const known = (w: Word) => starts(w) || isChecker(program(w)) || LOOKS.test(program(w)) || STARTS_NOTHING.has(program(w));
  if (words[i] && words[i - 1]?.text.startsWith("-") && !known(words[i]!) && !SCRIPT.test(words[i]!.text)) {
    const later = words.findIndex((w, j) => j > i && (known(w) || SCRIPT.test(w.text)));
    if (later > 0) return words.slice(later);
  }
  return words.slice(i);
}

/** The values of flags, as `--to x`, `--to=x` and `-f x`. */
function flag(words: Word[], ...names: string[]): Word[] {
  return words.flatMap((w, i) => {
    const name = names.find((n) => w.text === n || w.text.startsWith(`${n}=`));
    if (!name) return [];
    return w.text === name ? (words[i + 1] ? [words[i + 1]!] : []) : [{ text: w.text.slice(name.length + 1), open: w.open }];
  });
}

const home = (p: string) => p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
/** What one call does with files: the texts that it writes itself, and the files that it runs. */
interface Files {
  written: Map<string, string>;
  ran: Set<string>;
}
const FILES = new AsyncLocalStorage<Files>();
const keyOf = (path: string, cwd: string) => resolve(cwd, home(path).replace(/\$\{(\w+)\}/g, "$$$1"));
/** The text that this command itself writes into a file. Under another path, as with a folder in a variable, its name decides. */
function writtenText(path: string, cwd: string): string | undefined {
  const all = FILES.getStore()?.written;
  const key = keyOf(path, cwd);
  if (!all?.size || all.has(key)) return all?.get(key);
  return existsSync(key) ? undefined : [...all].find(([k]) => basename(k) === basename(key))?.[1];
}
function fileText(path: string, cwd: string): string | undefined {
  const fresh = writtenText(path, cwd);
  if (fresh !== undefined) return fresh;
  try {
    const abs = isAbsolute(home(path)) ? home(path) : resolve(cwd, path);
    if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 2_000_000) return undefined;
    return readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

/** The first word that names a file, but for the one that the output goes to. */
const firstFile = (args: Word[], cwd: string) => outputs(args).rest.find((w) => fileText(w.text, cwd) !== undefined);

/** `> f`, `>f`, `2>>f`, `&>f`: where the output goes. */
const REDIRECT = /^(1|2|&)?(>{1,2})(.*)$/s;
/** The words of a simple command without its redirects, and the files that its output goes to. */
function outputs(words: Word[]): { rest: Word[]; to: Array<{ path: string; append: boolean }> } {
  const rest: Word[] = [];
  const to: Array<{ path: string; append: boolean }> = [];
  for (let i = 0; i < words.length; i++) {
    const m = REDIRECT.exec(words[i]!.text);
    if (!m) rest.push(words[i]!);
    else {
      const path = m[3] || words[++i]?.text;
      if (path && m[1] !== "2" && !/^&|^\/dev\//.test(path)) to.push({ path, append: m[2] === ">>" });
    }
  }
  return { rest, to };
}
const unescaped = (text: string) => text.replace(/\\(n|t|\\|x27|047|x22|042)/g, (_, c: string) => ({ n: "\n", t: "\t", "\\": "\\", x27: "'", "047": "'", x22: '"', "042": '"' })[c]!);
/** Programs that print the files they are given, as they are or little changed. */
const PRINTS = new Set("cat tac head tail sed awk gawk perl grep rg sort uniq cut tr envsubst tee nl bat".split(" "));
/** More than this is no script that somebody wrote in a command. */
const MOST_TEXT = 1_000_000;
/** What a simple command prints, as far as its words, its input and the files that it reads say so. */
function printed(s: Segment, cwd: string, depth = 0): string {
  const words = outputs(programOf(s.words)).rest;
  const program = baseName(words[0]?.text ?? "");
  const args = words.slice(1).map((w) => w.text);
  if (program === "echo") return unescaped(args.filter((a, i) => i > 0 || !/^-[neE]+$/.test(a)).join(" "));
  if (program === "printf") {
    const [format = "", ...values] = args;
    const slots = format.split(/%[-\d.]*[sbqd]/).length - 1;
    if (slots === 0) return unescaped(format);
    const lines: string[] = [];
    for (let i = 0; i === 0 || i < values.length; i += slots) {
      let at = i;
      lines.push(format.replace(/%[-\d.]*[sbqd]/g, () => values[at++] ?? ""));
    }
    return unescaped(lines.join(""));
  }
  const input = [s.input, s.piped && depth < 10 ? printed(s.piped, cwd, depth + 1) : ""].filter(Boolean).join("\n");
  const files = PRINTS.has(program) ? args.filter((a) => !a.startsWith("-")).map((a) => fileText(a, cwd) ?? "") : [];
  return [input, ...files].filter(Boolean).join("\n").slice(0, MOST_TEXT);
}
/** Remembers what a simple command writes into files, so that a later part of the same command that runs one is judged by it. */
function remember(s: Segment, cwd: string, before: Array<() => string>): void {
  const written = FILES.getStore()?.written;
  if (!written) return;
  const { rest, to } = outputs(s.words);
  const words = programOf(rest).filter((w) => w.text !== "}");
  const program = baseName(words[0]?.text ?? "");
  const args = words.slice(1).map((w) => w.text).filter((a) => !a.startsWith("-"));
  const put = (path: string, text: string, append = false) => {
    const key = keyOf(path, cwd);
    written.set(key, (append ? `${fileText(path, cwd) ?? ""}\n${text}` : text).slice(-MOST_TEXT));
  };
  if (/^(?:cp|mv|install|ln)$/.test(program) && args.length > 1) {
    const goal = args.at(-1)!;
    const folder = goal.endsWith("/") || goal === "." || (existsSync(keyOf(goal, cwd)) && statSync(keyOf(goal, cwd)).isDirectory());
    for (const from of args.slice(0, -1)) {
      const text = fileText(from, cwd);
      if (text !== undefined) put(folder ? join(goal, basename(from)) : goal, text);
    }
    return;
  }
  // Edited in place: what it holds then is not known here, so it is no longer the version that stood there.
  if ((/^g?sed$|^perl$|^ruby$/.test(program) && rest.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w.text))) || /^(?:patch|ed|ex)$/.test(program)) {
    for (const path of args) {
      const text = fileText(path, cwd);
      if (text !== undefined) put(path, `${text}\n`);
    }
  }
  // `{ echo a; echo b; } > f`, `for ...; done > f`: all that was printed before.
  const group = words.length === 0 || /^(?:done|fi|esac)$/.test(program);
  if (to.length > 0 || program === "tee") {
    const text = group ? before.splice(0).map((print) => print()).join("\n") : printed(s, cwd);
    for (const { path, append } of to) put(path, text, append);
    if (program === "tee") for (const path of args) put(path, text, rest.some((w) => /^-[a-z]*a|^--append$/.test(w.text)));
  } else if (!group && /^(?:echo|printf|cat)$/.test(program)) before.push(() => printed(s, cwd));
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish", "ksh"]);
const INTERPRETERS = new Set([...SHELLS, "bun", "node", "deno", "tsx", "ts-node", "python", "ruby", "perl", "php", "swift", "osascript", "playwright"]);
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|rb|pl|php|swift|scpt|applescript)$/i;
const SENDMAILS = new Set(["sendmail", "msmtp", "ssmtp", "mail", "mailx", "mutt", "neomutt", "swaks", "himalaya", "s-nail", "aerc"]);
const OPENERS = new Set(["open", "xdg-open", "orca", "agent-browser", "chrome-profile.sh", "google-chrome", "chromium", "bigarrow", "peekaboo", "browser"]);
const WRITES = /^\+?(?:send|draft|drafts|create|reply|reply-all|forward|invite|share|insert|import|add|update|patch|quickadd|compose)(?:[-.:].*)?$/i;
const INSTALLED = "Use the installed one, by its path: $(cc-plugin-root gmail-commander)/scripts.";
const OWN = /(?:^|\/)(?:gmail-draft\.ts|gmail-cli\/(?:gmail|gmail-bin|cli\.ts))$/;

/** The agent programs wait ten seconds for an answer and then go on without one. So a call that takes longer is not read to its end. */
const MOST_MS = 5000;
let stopAt = Number.POSITIVE_INFINITY;
/** So many programs in one simple command are no command that somebody meant. */
const MOST_STARTS = 40;

async function segment(rules: SenderRules, s: Segment, all: Segment[], cwd: string, depth: number, tail = false): Promise<Finding> {
  if (Date.now() > stopAt) throw new Error("this call takes too long to read");
  const words = programOf(s.words);
  const called = words[0]?.text.replace(/^(?:\$\(|`)\s*(?:which|command -v|type -p)\s+([\w.-]+)\s*(?:\)|`)$/, "$1") ?? "";
  const program = baseName(called).replace(/^python[\d.]+$/, "python");
  if (!program || (/^(?:gws|gwscli|orca|m365|lark-cli)$/.test(program) && words.at(-1)?.text === "--help" && words.slice(1, -1).every((w) => !w.text.startsWith("-")))) return ALLOW;
  const args = words.slice(1);
  const text = args.map((w) => w.text).join("\n");
  const byHand = meddles(rules, LOOKS.test(program) && words.some((w) => /^\d?>/.test(w.text)) ? "redirect" : program, `${words.map((w) => w.text).join("\n")}\n${s.input}`);
  if (byHand.deny) return byHand;
  const open = (some: Word[]) => some.some((w) => w.open);
  const has = (re: RegExp) => args.some((w) => re.test(w.text));

  const work = workOf(program, outputs(args).rest.map((w) => w.text));
  if (work) {
    // A test that this command writes itself is read, too: nobody can have looked at it.
    const fresh = work.kind === "tests" ? outputs(args).rest.map((w) => w.text.replace(/::.*$/s, "")).filter((a) => isTest(a) && writtenText(a, cwd) !== undefined) : [];
    for (const f of [...work.runs, ...fresh]) {
      const r = await runs(rules, f, text, cwd, depth, false);
      if (r.deny) return r;
    }
    return ALLOW;
  }

  // This plugin's own mail tool judges again itself, with what only Gmail knows.
  const own = words.findIndex((w, i) => OWN.test(w.text) || (i === 0 && w.text === "gmail"));
  if (own >= 0 && own <= (INTERPRETERS.has(program) ? 8 : 2) && !/^(?:cat|head|tail|less|grep|rg|sed|ls|wc|git|bat|stat|cp|open|code)$/.test(program)) {
    const rest = words.slice(own + 1);
    if (!/gmail-draft\.ts$/.test(words[own]!.text) && !/^(?:draft|draft-update)$/.test(rest.find((w) => !w.text.startsWith("-"))?.text ?? "")) return ALLOW;
    const written = words[own]!;
    const inDir = flag(words.slice(0, own), "--cwd")[0]?.text;
    const at = written.text === "gmail" ? undefined : resolve(inDir ? resolve(cwd, home(inDir)) : cwd, home(written.text));
    if (written.open && /[$`]/.test(home(written.text))) return { deny: true, reason: `REFUSED: it cannot be read here which copy of the mail tool this starts, and an old one does not check the sender. ${INSTALLED}` };
    // An older copy does not know these checks.
    if (at && existsSync(at) && !existsSync(resolve(dirname(at), at.endsWith("gmail-draft.ts") ? "gmail-cli/lib" : "lib", "draft-confirmation.ts"))) return { deny: true, reason: `REFUSED: this is an old copy of the mail tool, which does not check the sender. ${INSTALLED}` };
    const [to, from] = [flag(rest, "--to", "--cc", "--bcc"), flag(rest, "--from")];
    const envelope = { recipients: addressesIn(to.map((w) => w.text).join(" , ")), senders: from.flatMap((w) => addressesIn(w.text)) };
    // With confirmations another sender can be right, when the owner named it. The tool knows; the never list is judged here.
    if (rules.confirm && !rules.rules.some((rule) => rule.everybody)) {
      const never = envelope.senders[0] ? judgeSenders(rules, { ...envelope, confirmed: envelope.senders[0].toLowerCase() }) : undefined;
      return never ? deny(never.why) : ALLOW;
    }
    return judge(rules, { to: envelope.recipients.join(" "), from: { senders: open(from) ? [] : envelope.senders, unread: false }, what: "a draft" });
  }

  if (/^(?:gws|gwscli)$/.test(program)) {
    const service = args.find((w) => /^(?:gmail|calendar|drive|workflow|wf)/.test(w.text))?.text ?? "";
    if (service.startsWith("gmail") || service.startsWith("w")) {
      const helper = args.find((w) => /^\+(?:send|reply|reply-all|forward)$/.test(w.text))?.text;
      const of = args.findIndex((w) => /^(?:drafts|messages)$/.test(w.text));
      const method = of < 0 ? "" : (args[of + 1]?.text ?? "");
      if (!helper && !/^(?:send|create|update)$/.test(method)) return ALLOW;
      const raw = rawMail(text);
      const hidden = (!raw && addressesIn(text).length === 0) || (!!helper && helper !== "+send") || open(flag(args, "--to", "--cc", "--bcc", "--json"));
      return judge(rules, { to: `${text} ${raw ?? ""}`, hidden, what: `${program} gmail`, does: helper ? (has(/^--draft$/) ? "draft" : "send") : method === "send" ? "send" : "draft" });
    }
    if (!has(WRITES)) return ALLOW;
    if (service === "calendar") return calendar(rules, text, `${program} calendar`, open(args));
    if (service === "drive" && has(/^permissions$/)) return share(rules, text, `${program} drive permissions`, open(args));
    return ALLOW;
  }

  if (program === "gam") {
    const lower = args.map((w) => w.text.toLowerCase());
    const at = (...names: string[]) => lower.flatMap((w, i) => (names.includes(w) && args[i + 1] ? addressesIn(args[i + 1]!.text) : []));
    const mail = lower.includes("sendemail") || (lower.includes("draft") && lower.some((w) => /^(?:message|email)$/.test(w)));
    const notice = lower.includes("notify") || (lower.some((w) => w.startsWith("drivefileacl") || w.startsWith("permission")) && lower.includes("sendemail"));
    const invites = lower.includes("attendee") || lower.includes("attendees");
    if (!mail && !notice && !invites) return ALLOW;
    const senders = at("from").length > 0 ? [...at("from"), ...at("replyto")] : [...at("user", "calendar", "calendars"), ...at("replyto")];
    const to = args.filter((_, i) => !["user", "calendar", "calendars", "from", "replyto"].includes(lower[i - 1] ?? "")).map((w) => w.text).join(" ");
    return judge(rules, { to, from: { senders, unread: false }, hidden: mail && (open(args) || lower.some((w) => w.includes("~")) || addressesIn(to).length === 0), what: "gam", does: lower.includes("draft") && !lower.includes("sendemail") ? "draft" : mail || notice ? "send" : undefined });
  }

  if (/^(?:curl|wget|http|https|xh|grpcurl)$/.test(program)) {
    const asTyped = args.map((w) => w.text).join("\n");
    const short = program === "curl" ? shortFlags(args) : [];
    const given = (names: string) => short.filter((f) => names.includes(f.name)).map((f) => f.value);
    const config = [...given("K"), ...flag(args, "--config").map((w) => w.text)].map((f) => fileText(f, cwd) ?? "").join("\n");
    const text = `${asTyped}\n${config}`;
    const files = [...given("dF").flatMap((v) => (/@(.+)$/.exec(v) ? [fileText(/@(.+)$/.exec(v)![1]!, cwd) ?? ""] : [])), ...given("T").map((f) => fileText(f, cwd) ?? "")].concat(args.flatMap((w) => (/^(?:data=)?@(.+)$/.exec(w.text)?.[1] ? [fileText(/@(.+)$/.exec(w.text)![1]!, cwd) ?? ""] : [])));
    const sent = [text, s.input, s.piped?.words.map((w) => w.text).join(" ") ?? "", s.piped?.input ?? "", ...files].join("\n");
    const write = has(/^(?:-d|--data.*|-F|--form.*|-T|--upload-file|--json|--post-.*|POST|PUT|PATCH|-XPOST|-XPUT|-XPATCH|--request=(?:POST|PUT|PATCH))$/) || has(/^--(?:data|json|form|post|body)[\w-]*=|^--method=(?:POST|PUT|PATCH)$/i) || given("dFT").length > 0 || given("X").some((m) => /^(?:POST|PUT|PATCH)$/i.test(m)) || /^\s*-{0,2}(?:data|form|json|upload-file|request\s*[=:\s]\s*"?(?:POST|PUT|PATCH))/im.test(config);
    if (/smtps?:\/\//i.test(text)) return judge(rules, { to: sent, from: { senders: flag(args, "--mail-from").flatMap((w) => addressesIn(w.text)), unread: false }, hidden: open(flag(args, "--mail-rcpt")), what: "curl to a mail server", does: "send" });
    if (!write) return ALLOW;
    if (GMAIL_CODE.test(text) && /\/(?:messages|drafts)\b|mcp/i.test(text) && !/\/(?:modify|batchModify|trash|untrash|batchDelete|import)\b|\/messages(?:\?[^\s]*)?$/m.test(text)) {
      if (/gmailmcp/.test(text) && !/create_draft/.test(sent)) return ALLOW;
      const raw = rawMail(sent);
      return judge(rules, { to: `${sent} ${raw ?? ""}`, hidden: !raw && addressesIn(sent).length === 0, what: "a request to Gmail", does: /\/send\b/.test(text) ? "send" : "draft" });
    }
    if (/calendar\/v3/.test(text)) return calendar(rules, sent, "a request to Google Calendar", false);
    if (/drive\/v3\/files\/.*permissions/.test(text)) return share(rules, sent, "a request to Google Drive", false);
    if (OTHER_SEND.test(text)) return judge(rules, { to: sent, from: sendersIn(sent), hidden: addressesIn(sent).length === 0, what: "a request to a mail service", does: "send" });
    return ALLOW;
  }

  if (SENDMAILS.has(program)) {
    const given = [text, s.input, s.piped?.words.map((w) => w.text).join(" ") ?? "", s.piped?.input ?? "", ...(s.piped?.words[0]?.text === "cat" ? s.piped.words.slice(1).map((w) => fileText(w.text, cwd) ?? "") : [])].join("\n");
    const flags = flag(args, "-f", "-r", "--from", "-F", "--sender");
    const named = sendersIn(given);
    const senders = [...flags.flatMap((w) => addressesIn(w.text)), ...named.senders];
    const sends = /^(?:sendmail|msmtp|ssmtp|swaks)$/.test(program) || has(/^-s$|^--to|^(?:send|write|reply|forward)$/) || addressesIn(text).length > 0;
    return sends ? judge(rules, { to: given, from: { senders, unread: named.unread || open(flags) }, hidden: addressesIn(given).length === 0, what: program, does: "send" }) : ALLOW;
  }

  if (program === "osascript") {
    const script = [text, s.input, s.piped?.words.map((w) => w.text).join("\n") ?? "", s.piped?.input ?? "", ...args.flatMap((w) => (w.text.startsWith("-") ? [] : [fileText(w.text, cwd) ?? ""]))].join("\n");
    return apple(rules, script);
  }

  // A command that is given to another shell, here or on another computer.
  if (SHELLS.has(program) || /^(?:ssh|mosh|eval|orca-float|script|su|watch|tmux|pueue|doas|at|batch|crontab)$/.test(program)) {
    const inner = program === "eval" || program === "orca-float" || program === "watch" || program === "pueue" ? args.filter((w) => w.text !== "--").map((w) => w.text) : args.map((w) => w.text).filter((w) => /\s/.test(w));
    // `bash -c word`: a command although it has no space in it.
    if (SHELLS.has(program)) inner.push(...args.slice(args.findIndex((w) => /^-[a-z]*c$/i.test(w.text)) + 1, args.findIndex((w) => /^-[a-z]*c$/i.test(w.text)) + 2).filter(() => has(/^-[a-z]*c$/i)).map((w) => w.text));
    const script = (SHELLS.has(program) && !has(/^-[a-z]*c$/i)) || /^(?:at|batch|crontab)$/.test(program) ? firstFile(args, cwd) : undefined;
    // What comes through the pipe is the script when there is no other one; else it is only data.
    const reads = !script && (/^(?:at|batch|crontab)$/.test(program) || (SHELLS.has(program) && !has(/^-[a-z]*c$/i)));
    const separate = program === "orca-float" || program === "pueue" || program === "ssh" ? [args.slice(Math.max(0, args.findIndex((w) => w.text === "--") + 1)).map((w) => (/^[\w./@:=-]+$/.test(w.text) ? w.text : `'${w.text.replace(/'/g, `'\\''`)}'`)).join(" ")] : [];
    if (program === "ssh") separate.push(args.slice(1).map((w) => (/^[\w./@:=-]+$/.test(w.text) ? w.text : `'${w.text.replace(/'/g, `'\\''`)}'`)).join(" "));
    const said = s.piped && (reads || /^(?:echo|printf)$/.test(baseName(s.piped.words[0]?.text ?? ""))) ? [printed(s.piped, cwd)] : [];
    // `bash -c "$(cat f)"`, `eval "$(< f)"`: the file runs.
    for (const m of text.matchAll(/\$\(\s*(?:cat\s+|<\s*)["']?([^\s"'()<>|;&]{1,500})["']?\s*\)/g)) {
      const r = depth < 4 ? await runs(rules, m[1]!, text, cwd, depth + 1, true) : ALLOW;
      if (r.deny) return r;
    }
    for (const c of [...inner, ...separate, ...said, s.input]) {
      const r = depth < 4 && c.trim() ? await shell(rules, c, cwd, depth + 1) : ALLOW;
      if (r.deny) return r;
    }
    return script ? runs(rules, script.text, text, cwd, depth, true) : ALLOW;
  }

  if (program === "source" || program === ".") return args[0] ? runs(rules, args[0].text, text, cwd, depth, true) : ALLOW;
  if (INTERPRETERS.has(program) || /^(?:\.{0,2}|~)\//.test(words[0]!.text) || SCRIPT.test(words[0]!.text)) {
    // The arguments count with the script: they can be the recipients.
    const ran = new Set(words.filter((w) => SCRIPT.test(w.text)).map((w) => baseName(w.text)));
    const here = all.filter((x) => x.input && x.words.some((w) => ran.has(baseName(w.text.replace(/^\d?>+/, ""))))).map((x) => x.input);
    // Every file that runs, whatever its name: the one that is called, the first that is given, and all with a script's name.
    // Behind code in the command itself (`python3 -c ... data.txt`) a file is its data.
    const inline = args.some((w) => /^(?:-[a-z]*[cepr]|--eval|--print)$/i.test(w.text));
    const called = !INTERPRETERS.has(program) ? words[0]! : inline ? undefined : firstFile(args, cwd);
    // Behind `--` stands another command: `bun cap.ts -- bun test x.test.ts`.
    const own = outputs(words).rest;
    const split = own.findIndex((w) => w.text === "--");
    if (split > 0 && split < own.length - 1 && !tail) {
      const r = await segment(rules, { ...s, words: own.slice(split + 1) }, all, cwd, depth, true);
      if (r.deny) return r;
    }
    // Code in the command that only reads does not run the files behind it: `perl -ne 'print' x.js`.
    const starts = !inline || /exec|eval|import|require|runpy|spawn|system|popen|\$`|load|source/i.test(text);
    for (const f of new Set([called, ...(starts ? own.slice(0, split < 0 ? undefined : split).filter((w) => SCRIPT.test(w.text)) : [])])) {
      const r = f ? await runs(rules, f.text, text, cwd, depth, false) : ALLOW;
      if (r.deny) return r;
    }
    // `python -m a.b` runs a/b.py or a/b/__main__.py.
    const module = program === "python" ? /^[\w.]+$/.exec(flag(args, "-m")[0]?.text ?? "")?.[0]?.replaceAll(".", "/") : undefined;
    for (const f of module ? [`${module}.py`, `${module}/__main__.py`] : []) {
      const r = await runs(rules, f, text, cwd, depth, false);
      if (r.deny) return r;
    }
    return first(
      () => code(rules, `${text}\n${s.input}\n${s.piped?.input ?? ""}`, `code given to ${program}`),
      // A script that the same command writes first.
      ...here.map((h) => () => code(rules, `${h}\n${text}`, "code in a here-document")),
    );
  }

  if (OPENERS.has(program)) {
    if ((program !== "orca" || /^(?:click|press|fill|type|keypress|eval|goto|tab|computer|batch)$/.test(args[0]?.text ?? "")) && clicksSend(`${program} ${text}`)) return judge(rules, { to: "", what: `${program}: a click on Send`, does: "send" });
    const link = links(rules, text);
    if (link.deny) return link;
    if (MAIL_PAGE.test(text) && !SEARCH_PAGE.test(text) && covered(rules, text)) return judge(rules, { to: text, what: `${program} on a mail page` });
  }
  // Other programs with a mail command of their own: orca google gmail send, m365 outlook mail send, lark-cli mail send, ...
  // `orca orchestration send` is a message from agent to agent.
  if (!(program === "orca" && args[0]?.text === "orchestration") && /^(?:orca|m365|lark-cli|resend|mgc|az|aws|composio|zapier)$/.test(program) && has(/^(?:g?mail|outlook|calendar|event|drive|emails?|sesv?2?|send-(?:raw-)?email|google)$/i) && has(WRITES)) {
    const to = flag(args, "--to", "--cc", "--bcc", "--attendee", "--attendees", "--invite", "--email", "--with", "--destination", "--message", "--data", "--json", "--params");
    const mail = has(/^(?:g?mail|emails?|sesv?2?|send-(?:raw-)?email)$/i);
    return judge(rules, { to: text, from: program === "orca" || program === "composio" ? undefined : { senders: flag(args, "--from", "--sender", "--source", "--from-email-address").flatMap((w) => addressesIn(w.text)), unread: false }, hidden: mail && (open(to) || addressesIn(text).length === 0), what: `${program} mail`, does: !mail ? undefined : has(/^(?:draft|drafts|create|update|create-draft)$/i) && !has(/^(?:send|reply|forward)/i) ? "draft" : "send" });
  }
  return behind(rules, s, words, all, cwd, depth, tail);
}

/** Programs that only name others, or work on files, and do not start what stands behind them. */
const STARTS_NOTHING = new Set("brew apt apt-get dnf man which type whereis tldr cp mv rm mkdir touch chmod chown ln sed jq sort uniq cut tr test [ [[ export set unset local read cd pushd popd kill pkill pgrep killall npm pnpm yarn pip cargo rustup tar zip unzip open code vim nano less more bat biome eslint prettier tsc shellcheck ruff mypy for case select true false return exit wait sleep".split(" "));
const MAILERS = new Set([...SENDMAILS, "gws", "gwscli", "gam", "curl", "orca", "m365", "gmail", "source"]);
/**
 * A program that this guard does not know can start another one: `vault run x --`, `setsid`, `parallel`, `find -exec`.
 * So a known program behind it is judged as if it stood first, and also whatever stands behind `--`.
 */
async function behind(rules: SenderRules, s: Segment, words: Word[], all: Segment[], cwd: string, depth: number, tail: boolean): Promise<Finding> {
  if (tail) return ALLOW;
  const program = baseName(words[0]!.text);
  let starts = 0;
  const judged = (i: number) => segment(rules, { ...s, words: words.slice(i) }, all, cwd, depth, true);
  for (let i = 1; i < words.length; i++) {
    const before = words[i - 1]!.text;
    const name = baseName(words[i]!.text).replace(/^python[\d.]+$/, "python");
    const started = /^(?:find|fd|fdfind)$/.test(program) && /^-(?:exec|execdir|ok|okdir|x|X)$/.test(before);
    if (!started && (LOOKS.test(program) || STARTS_NOTHING.has(program))) continue;
    const command = /\s/.test(words[i]!.text) && (/^(?:-c|-e|--(?:command|cmd|exec|run))$/.test(before) || program === "parallel");
    if (command && depth < 4) {
      const r = await shell(rules, words[i]!.text, cwd, depth + 1);
      if (r.deny) return r;
    }
    // `--subject mail`: a word of the language as the value of a flag.
    const known = (INTERPRETERS.has(name) || (MAILERS.has(name) && i < words.length - 1)) && !(name === "mail" && /^--\w/.test(before));
    if (!started && !known && before !== "--") continue;
    if (++starts > MOST_STARTS) return { deny: true, reason: "REFUSED: this command names too many programs to be read. Split it." };
    const r = await judged(i);
    if (r.deny) return r;
  }
  const own = !/^[\w.+-]+$/.test(program) || LOOKS.test(program) || STARTS_NOTHING.has(program) || program === "orca" ? undefined : scriptOf(program); // orca: its commands are known above
  return own ? runs(rules, own, words.slice(1).map((w) => w.text).join("\n"), cwd, depth, false) : ALLOW;
}
const COMMANDS = new Map<string, string | undefined>();
/** The file of a command that is called by its name alone, when it is a script below the home folder. */
function scriptOf(program: string): string | undefined {
  if (!COMMANDS.has(program)) {
    const at = (process.env.PATH ?? "").split(":").filter((d) => d.startsWith(`${homedir()}/`)).map((d) => resolve(d, program)).find((f) => existsSync(f));
    COMMANDS.set(program, at && !realpathSync(at).includes("/node_modules/") && fileText(at, "/")?.startsWith("#!") ? at : undefined);
  }
  return COMMANDS.get(program);
}

/** This plugin as it is installed. Its mail tool judges itself, and its guards hold the words that they look for. */
const isInstalled = (path: string) => path.startsWith(`${homedir()}/.claude/plugins/`) && /\/gmail-commander\//.test(path);
const SHELL_FILE = /\.(?:sh|bash|zsh|ksh|command)$/i;
/** `$(dirname "$0")` and `$(cd "$(dirname "$0")/.." && pwd)` in a script: how it finds the files beside it. */
const withOwnFolder = (script: string, folder: string) =>
  script
    .replace(/\$\(\s*dirname\s+(?:--\s+)?"?\$(?:0|\{0\}|BASH_SOURCE|\{BASH_SOURCE(?:\[0\])?(?::-\$0)?\})"?\s*\)|\$\{(?:0|BASH_SOURCE(?:\[0\])?)%\/\*\}/g, () => folder)
    .replace(/\$\(\s*(?:CDPATH=\S*\s+)?cd\s+(?:-P\s+)?(?:--\s+)?"?([^"$`()\n]{1,500}?)"?\s*(?:>\s*\/dev\/null\s*)?(?:2>&1\s*)?&&\s*pwd(?:\s+-P)?\s*\)/g, (all, at: string) => (at.startsWith(folder) ? resolve(at) : all));
/** A file that is about to run. `asShell`: a shell reads it. */
async function runs(rules: SenderRules, name: string, args: string, cwd: string, depth: number, asShell: boolean): Promise<Finding> {
  const path = resolve(cwd, home(name));
  FILES.getStore()?.ran.add(path);
  const body = isInstalled(path) ? undefined : fileText(name, cwd);
  if (body === undefined || body.includes("\0")) return ALLOW;
  // Found out only when it matters, because it can ask git.
  let found: Standing | undefined;
  const standing = () => (found ??= standingOf(rules.programs, path, body));
  const told = (r: Finding): Finding => (r.deny && found?.why ? { deny: true, reason: `${r.reason}\n${found.why}` } : r);
  if (depth < 4 && (asShell || SHELL_FILE.test(name) || /^#!.*\b(?:ba|z|k|da)?sh\b/.test(body))) {
    const r = await shell(rules, withOwnFolder(body, dirname(path)), cwd, depth + 1);
    if (r.deny && !standing().named) return told(r.reason.includes(name) ? r : { deny: true, reason: `${r.reason}\nIn the script ${name}.` });
  }
  return told(code(rules, `${body}\n${args}`, `the script ${name}${/^#!.*\bphp|^<\?php/.test(body) ? " (php)" : ""}`, false, () => standing().named));
}

/** The short flags of curl that take a value: it stands in the same word, behind others, or in the next one. */
const WITH_VALUE = "AbcCdDeEFHKmoPQrtTuUwxXyYz";
function shortFlags(args: Word[]): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!.text;
    if (!/^-[A-Za-z0-9#:]/.test(w)) continue;
    const at = [...w].findIndex((c, j) => j > 0 && WITH_VALUE.includes(c));
    if (at > 0) out.push({ name: w[at]!, value: w.slice(at + 1) || (args[++i]?.text ?? "") });
  }
  return out;
}

/** The mail in a `raw` field, decoded; undefined when there is none. */
function rawMail(text: string): string | undefined {
  const raw = /["']?raw["']?\s*[:=]\s*\\?["']?([A-Za-z0-9_+/=-]{24,})/.exec(text)?.[1];
  const mail = raw && Buffer.from(raw, "base64url").toString("utf8");
  return mail && /^(?:to|cc|bcc|from|subject|mime-version):/im.test(mail) ? mail.split(/\r?\n\r?\n/)[0] : undefined;
}
/** An invitation comes from the calendar it stands in. */
function calendar(rules: SenderRules, text: string, what: string, open: boolean): Finding {
  if (/sendUpdates["']?\s*[:=]\s*["']?none/i.test(text)) return ALLOW;
  const t = readable(text);
  const of = [...t.matchAll(/(?:calendarId["']?\s*[:=]\s*["']?|--calendar[=\n]|calendars\/)([^\s"'/?,}]+@[^\s"'/?,}]+)/g)].map((m) => m[1]!);
  return judge(rules, { to: of.reduce((s, a) => s.replaceAll(a, " "), t), from: { senders: of, unread: false }, hidden: open && /attendee/i.test(t) && addressesIn(t).length === of.length, what });
}
function share(rules: SenderRules, text: string, what: string, open: boolean): Finding {
  return NO_NOTICE.test(text) ? ALLOW : judge(rules, { to: text, hidden: open && addressesIn(text).length === 0, what });
}
function apple(rules: SenderRules, script: string): Finding {
  const mail = /\b(?:application|app|Application\()\s*\(?["'](?:Mail|Microsoft Outlook|Spark|Airmail|Thunderbird)["']/i.test(script);
  if (mail && /outgoing message|OutgoingMessage|\bmake new\b|\breply\b|\bforward\b|\bsend\b|\bredirect\b/i.test(script)) {
    return judge(rules, { to: script, from: sendersIn(script), hidden: addressesIn(script).length === 0, what: "an AppleScript to a mail program", does: /\bsend\b|\.send\(/i.test(script) ? "send" : "draft" });
  }
  if (/["']Calendar["']/.test(script) && /attendee/i.test(script)) return judge(rules, { to: script, what: "an AppleScript to Calendar" });
  return first(() => links(rules, script), () => code(rules, script, "an AppleScript"), () => (MAIL_PAGE.test(script) && /keystroke|execute .*javascript|do JavaScript/i.test(script) ? judge(rules, { to: script, what: "an AppleScript on a mail page" }) : ALLOW));
}

export async function shell(rules: SenderRules, command: string, cwd: string, depth = 0): Promise<Finding> {
  const all = withVariables(segmentsOf(command));
  let where = cwd;
  const said: Array<() => string> = [];
  for (const s of all) {
    const words = programOf(s.words);
    if (/^(?:cd|pushd)$/.test(words[0]?.text ?? "") && words[1] && !words[1].open) where = isAbsolute(home(words[1].text)) ? home(words[1].text) : resolve(where, words[1].text);
    const r = await segment(rules, s, all, where, depth);
    if (r.deny) return r;
    remember(s, where, said);
  }
  return ALLOW;
}

// ── other tools ───────────────────────────────────────────────────────────────

const strings = (v: unknown, key = ""): Array<[key: string, value: string]> =>
  typeof v === "string" ? [[key, v]] : Array.isArray(v) ? v.flatMap((x) => strings(x, key)) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => strings(x, k)) : [];
const RECIPIENT_KEY = /^(?:to|cc|bcc)$|recipient|attendee|guest|invitee|email(?:_?address)?$/i;
const READS = /(?:^|[_.\-:])(?:get|list|search|read|find|fetch|query|view|download|count|label|unlabel|modify|archive|trash|delete)(?:$|[_.\-:])/i;

/** A tool of an MCP server or of the program itself. None of them says which sender it will use, so for a covered person none is good. */
export function toolCall(rules: SenderRules, name: string, input: Json): Finding {
  const values = strings(input);
  const text = values.map(([, v]) => v).join("\n");
  // A tool that runs others names them in its arguments.
  const plain = name.replace(/([a-z])([A-Z])/g, "$1_$2");
  // And one tool for many things says in a field what it does: `manage_gmail` with the action `send`.
  const verbs = values.filter(([k, v]) => /^(?:action|operation|op|method|command|mode|type)$/i.test(k) && /^[\w.\- ]{1,40}$/.test(v)).map(([, v]) => `${plain}_${v.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/\s+/g, "_")}`);
  const names = [plain, ...verbs, ...values.filter(([, v]) => /^(?:GMAIL|OUTLOOK|GOOGLE\w*|google\.\w+)[_.][\w.]+$/.test(v)).map(([, v]) => v)];
  const toAddress = values.some(([k, v]) => /^(?:to|cc|bcc)$/i.test(k) && v.includes("@") && addressesIn(v).length > 0);
  const keyed = values.filter(([k]) => RECIPIENT_KEY.test(k)).map(([, v]) => v).join(" , ");
  const to = keyed || text;
  for (const n of names) {
    const last = n.split("__").pop()!;
    const writes = /send|draft_?(?:create|update|modify)|(?:create|update|modify|edit)_?draft/i.test(last);
    if (READS.test(last) && !writes) continue;
    const mail = (/mail|outlook/i.test(n) && /(?:^|[_.\-])(?:send|draft|drafts|reply|forward|compose|create|update)(?:$|[_.\-])/i.test(last) && !/label|filter|event|calendar/i.test(last)) || /create_?draft|send_?e?mail/i.test(last) || (/draft/i.test(last) && writes) ||
      // Its name does not say mail, but the service is one with mail, or the message goes to an address.
      (/(?:^|[_.\-])send(?:$|[_.\-])/i.test(last) && (/gws|google|workspace|ms365|microsoft|graph|imap|smtp|resend|sendgrid|mailgun|postmark/i.test(n) || toAddress || !!rawMail(JSON.stringify(input))));
    if (mail) {
      const raw = rawMail(JSON.stringify(input));
      const answers = values.some(([k]) => /reply|thread|draft_?id|message_?id/i.test(k));
      return judge(rules, { to: `${to} ${raw ?? ""}`, hidden: answers || (addressesIn(to).length === 0 && !raw), what: `the tool ${name}, which does not say which sender it uses${answers ? " and answers a conversation that cannot be read here" : ""}`, does: /(?:^|[_.\-])(?:send|reply|forward)(?:$|[_.\-])|send_?e?mail/i.test(last) ? "send" : "draft" });
    }
    if (/calendar|event/i.test(n) && !/respond/i.test(last) && /(?:create|insert|update|patch|add|invite|quick)/i.test(last)) return judge(rules, { to: keyed, what: `the tool ${name}, which sends an invitation` });
    if (/drive|docs|sheets|slides|share|permission/i.test(n) && /share|permission|invite|acl/i.test(last)) return NO_NOTICE.test(JSON.stringify(input)) ? ALLOW : judge(rules, { to, what: `the tool ${name}, which sends a notice` });
  }
  return first(
    () => (clicksSend(`${name}\n${text}`) ? judge(rules, { to: "", what: `the tool ${name}: a click on Send`, does: "send" }) : ALLOW),
    () => links(rules, text),
    () => (MAIL_PAGE.test(text) && covered(rules, text) && !SEARCH_PAGE.test(text) ? judge(rules, { to: text, what: `the tool ${name} on a mail page` }) : ALLOW),
    ...values.filter(([, v]) => v.length > 40).map(([, v]) => () => code(rules, v, `code given to the tool ${name}`)),
  );
}

// ── files that are written ────────────────────────────────────────────────────

const PROSE = /\.(?:md|mdx|markdown|txt|rst|adoc|org|html?|csv|toml|lock)$/i;
function written(rules: SenderRules, input: Json): Finding {
  const path = String(input.file_path ?? input.filePath ?? input.path ?? "");
  if (PROSE.test(path)) return ALLOW;
  const patch = String(input.command ?? input.patch ?? input.patchText ?? input.input ?? "");
  const added = patch.includes("*** Begin Patch") ? patch.split(/^\*\*\* (?:Add|Update|Delete) File: /m).slice(1).filter((f) => !PROSE.test(f.split("\n")[0]!.trim())).map((f) => f.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n")) : [];
  const edits = Array.isArray(input.edits) ? (input.edits as Json[]).map((e) => String(e.new_string ?? e.newText ?? e.newString ?? "")) : [];
  const texts = [input.content, input.new_string, input.newString, input.newText, input.new_str, input.file_text, input.new_source].filter((x): x is string => typeof x === "string");
  return first(...[...texts, ...edits, ...added].map((t) => () => code(rules, t, `the code for ${path || "a file"}`, true)));
}

// ── one call ──────────────────────────────────────────────────────────────────

/** The same call from any program: the names of its fields differ. */
export function callFrom(raw: Json): Call {
  const args = raw.tool_input ?? raw.toolInput ?? raw.toolArgs ?? raw.args ?? raw.input ?? raw.arguments ?? {};
  let input: Json = {};
  if (typeof args === "string") {
    try {
      input = JSON.parse(args) as Json;
    } catch {
      input = { command: args };
    }
  } else if (args && typeof args === "object") input = args as Json;
  return { tool: String(raw.tool_name ?? raw.toolName ?? raw.tool ?? raw.name ?? ""), input, cwd: typeof raw.cwd === "string" && raw.cwd ? raw.cwd : process.cwd() };
}

const SHELL_TOOL = /^(?:bash|shell|sh|zsh|powershell|terminal|run_?shell_?command|run_?in_?terminal|run_?command|exec(?:_?command)?|execute(?:_?(?:bash|command))?|local_?shell|unified_?exec|process)$/i;
const WRITE_TOOL = /^(?:write|edit|multi_?edit|notebook_?edit|apply_?patch|patch|create|create_?file|write_?file|write_?to_?file|replace|str_?replace.*|insert_?edit.*|replace_?string.*|multi_?replace.*)$/i;
const READ_TOOL = /^(?:read|read_?file|grep|glob|ls|list_?dir.*|search.*|grep_?search|file_?search|web_?search|todo.*|view|think)$/i;

export const check = (call: Call, rules: SenderRules): Promise<Finding> => FILES.run({ written: new Map(), ran: new Set() }, () => judged(call, rules));
/** The files that a command runs, and not only names, checks or writes. For the older guards of this plugin. */
export async function filesRun(command: string, cwd: string): Promise<Set<string>> {
  const files: Files = { written: new Map(), ran: new Set() };
  stopAt = Date.now() + MOST_MS;
  await FILES.run(files, () => shell(NO_RULES, command, cwd));
  return files.ran;
}
async function judged({ tool, input, cwd }: Call, rules: SenderRules): Promise<Finding> {
  if (tool === "AskUserQuestion") {
    const asked = Array.isArray(input.questions) ? (input.questions as Json[]) : [];
    const filled = input.answers && Object.keys(input.answers).length > 0;
    return filled && asked.some((q) => readCard(String(q.question ?? ""))) ? { deny: true, reason: "REFUSED: this card comes with its answer. Only the owner answers it: leave `answers` out." } : ALLOW;
  }
  if (READ_TOOL.test(tool)) return ALLOW;
  const command = input.command ?? input.cmd ?? input.script;
  const line = Array.isArray(command) ? command.map((w) => (/^[\w./@:=-]+$/.test(String(w)) ? String(w) : `'${String(w).replace(/'/g, `'\\''`)}'`)).join(" ") : typeof command === "string" ? command : undefined;
  const target = String(input.file_path ?? input.filePath ?? input.path ?? "");
  if (WRITE_TOOL.test(tool) && target.includes(`${RECORDS}/`)) return meddles(rules, tool, target);
  if (WRITE_TOOL.test(tool) || line?.includes("*** Begin Patch\n")) return written(rules, input);
  const dir = [input.workdir, input.cwd, input.working_directory, input.dir_path].find((d): d is string => typeof d === "string" && d !== "") ?? cwd;
  if (SHELL_TOOL.test(tool)) return line === undefined ? ALLOW : shell(rules, line, resolve(cwd, dir));
  const r = line === undefined ? ALLOW : await shell(rules, line, resolve(cwd, dir));
  return r.deny ? r : toolCall(rules, tool, input);
}

/** Words without which no call can be about mail: everything else is let through before anything is read. A command is always read, because a script can have any name. */
const ABOUT_MAIL = /mail|answers|confirmation|resend|gmail|smtp|outlook|calendar|event|drive|permission|share|resend|sendgrid|postmark|\bgam\b|gws|osascript|draft|msmtp|mutt|swaks|himalaya|aerc|composio|m365|lark|bun|node|python|\.(?:[cm]?[jt]s|py|sh|rb|pl)\b|\.\//i;

export async function decide(text: string, { mustExist = false } = {}): Promise<Finding> {
  if (!ABOUT_MAIL.test(text) && !/"(?:command|cmd|script)\\?"\s*:/.test(text)) return ALLOW;
  const call = callFrom(JSON.parse(text) as Json);
  stopAt = Date.now() + MOST_MS;
  let rules: SenderRules | null;
  try {
    rules = loadSenderRules({ mustExist });
  } catch (e) {
    if (!(e instanceof SenderError)) throw e;
    // Nobody knows now whom the rules cover, so every mail counts as covered. Other work goes on.
    const everybody: SenderRules = { ...NO_RULES, rules: [{ name: "unreadable", senders: [], domains: [], addresses: { path: "", entries: [] }, never: [], everybody: true }], noSending: true, confirm: true };
    return (await check(call, everybody)).deny ? { deny: true, reason: e.message } : ALLOW;
  }
  return rules ? check(call, rules) : ALLOW;
}

if (import.meta.main) {
  const only = process.argv.indexOf("--only-names");
  if (only > 0) {
    // For gmail-draft-guard.sh: exit 0 when the command names this file and does not run it.
    const call = callFrom(JSON.parse(await Bun.stdin.text()) as Json);
    const ran = await filesRun(String(call.input.command ?? ""), call.cwd).catch(() => undefined);
    process.exit(ran && ![...ran].some((f) => existsSync(f) && realpathSync(f) === process.argv[only + 1]) ? 0 : 1);
  }
  const at = process.argv.indexOf("--program");
  const program = at < 0 ? "plain" : process.argv[at + 1];
  let found: Finding = ALLOW;
  const text = await Bun.stdin.text();
  try {
    found = await decide(text, { mustExist: process.argv.includes("--require") });
  } catch (e) {
    // A call that this checker cannot understand is stopped only when it has to do with sending mail.
    if (/sendmail|gmail|smtp|mailto:|send_?e?mail|create_?draft|outgoing message|\bgws\b|\bgam\b|\bmail\s+-/i.test(text)) found = { deny: true, reason: `REFUSED: the sender check could not read this call (${(e as Error).name}), and it looks like mail.` };
  }
  if (!found.deny) process.exit(0);
  const reason = `BLOCKED (mail-sender-guard): ${found.reason}`;
  if (program === "copilot") console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: reason }));
  else if (program === "hermes") console.log(JSON.stringify({ decision: "block", reason }));
  else {
    console.error(reason);
    process.exit(2);
  }
  process.exit(0);
}
