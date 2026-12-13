#!/usr/bin/env bun
// imsg-say — the one sender for every agent-sent iMessage (owner, 2026-12-13): the provenance footer, a request ledger,
// and a chat.db read-back, around `imsg send` (a plain message) and `imessage-reply` (a native threaded reply, SIP on).
//
//   imsg-say send  --to <E.164|email> --text-file <f|-> [--service imessage|sms|auto] [--item <ref>] [--context <label>]
//   imsg-say reply (--to-guid <guid> | --to-rowid <n>) --text-file <f|-> [--to <handle>] [--item ...] [--context ...]
//   imsg-say ledger show [--ref im:xxxxxx] [--since 24h|ISO] [--limit N] [--json]
//   imsg-say ledger path | ledger migrate --from <old.jsonl> [--dry-run]
//   imsg-say spec                       the machine-readable command, flag and exit-code list (JSON)
//
// The footer is the last line, one newline after the body, plain text (session-footer.ts, the SSoT shared with Telegram):
//   a person's session  via Claude Code · cc:<8 hex> · im:<6 hex>
//   an Orca bot         via <bot name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>
// `im:<ref>` is minted here BEFORE the send (6 hex, CSPRNG, unique in the ledger): iMessage has no message ID before the
// send and, with SIP on, no edit after it, so the ref is what ties the bubble to its ledger line, ROWID and GUID.
//
// Exit codes: 0 sent and confirmed in chat.db · 1 the send failed · 2 refused before sending (nothing sent) ·
// 3 sent (or possibly sent) but not confirmed. A send is NEVER retried automatically; on 3, look in chat.db for the ref.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ChatDb, DEFAULT_CHAT_DB, appleNs, type MessageRow } from "./imsg-chatdb.ts";
import {
  appendLine,
  channelOf,
  clearInflight,
  type ExitCode,
  fromLegacy,
  isoWithOffset,
  type LedgerLine,
  type LegacyLine,
  ledgerPath,
  mintRef,
  type Outcome,
  pendingResult,
  readLedger,
  recoverInflight,
  sha256Hex,
  takeLock,
  usedRefs,
  writeInflight,
} from "./imsg-ledger.ts";
import { type BotIdentity, FooterError, footerLine, imessageBodyProblem, resolveBot } from "./session-footer.ts";

export const VERSION = "1.0.0";

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISPOSITION = /\b(not_started|may_have_completed|still_in_flight)\b/;

// ── The machine-readable interface ─────────────────────────────────────────────────────────────────────────────────

const MESSAGE_FLAGS = {
  "text-file": { type: "string", help: "the body: a file, or - for stdin; the sender adds the footer" },
  item: { type: "string", help: "the Orca chat or work item the message belongs to (ledger context.item)" },
  context: { type: "string", help: "a free label for the request (ledger context.label; never shown in the message)" },
  "bot-name": { type: "string", help: "the Orca bot's name (else ORCA_BOT_NAME)" },
  "bot-id": { type: "string", help: "the Orca bot's id (else ORCA_BOT_ID)" },
  "dry-run": { type: "boolean", help: "print the exact final text and the ledger line; send nothing, write nothing" },
  "confirm-timeout-s": { type: "string", help: "seconds to wait for the sent row in chat.db (default 20)" },
  "lock-wait-s": { type: "string", help: "seconds to wait for another imsg-say send to finish (default 120)" },
} as const;

const COMMON_FLAGS = {
  json: { type: "boolean", help: "one JSON object on stdout" },
  ledger: { type: "string", help: "ledger file (else IMSG_SAY_LEDGER, else XDG_DATA_HOME or ~/.local/share, then imsg-say/sent.jsonl)" },
  "chat-db": { type: "string", help: "chat.db to read, read-only (else IMSG_SAY_CHAT_DB, else ~/Library/Messages/chat.db)" },
  "imsg-bin": { type: "string", help: "the imsg binary (else IMSG_SAY_IMSG_BIN, else imsg on PATH)" },
  "reply-bin": { type: "string", help: "the imessage-reply tool (else IMSG_SAY_REPLY_BIN, else imessage-reply on PATH)" },
  help: { type: "boolean", short: "h", help: "this help" },
} as const;

export const SPEC = {
  name: "imsg-say",
  version: VERSION,
  description: "The one sender for agent-sent iMessages: footer with an im: ref minted before the send, request ledger, chat.db confirmation.",
  exit_codes: {
    "0": "sent and confirmed in chat.db (outgoing row, text ends with the footer; for reply, thread_originator_guid set)",
    "1": "the send failed (the tool failed and chat.db holds no such message, or the row carries an error)",
    "2": "refused before sending: nothing was sent (bad flags, a footer or im: ref in the body, an incomplete bot identity, a busy lock)",
    "3": "sent or possibly sent, but not confirmed in chat.db; never retry blindly, look for the ref first",
  },
  commands: {
    send: {
      usage: "imsg-say send --to <E.164|email> --text-file <f|-> [--service imessage|sms|auto]",
      wraps: "imsg send --json",
      flags: {
        to: { type: "string", required: true, help: "the recipient: an E.164 number or an email address (no contact names)" },
        service: { type: "string", enum: ["imessage", "sms", "auto"], help: "default auto: iMessage first, imsg's narrow SMS fallback" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    reply: {
      usage: "imsg-say reply (--to-guid <guid> | --to-rowid <n>) --text-file <f|-> [--to <handle>]",
      wraps: "imessage-reply --reply-to-guid --json (native threaded Reply through the accessibility tree, SIP on)",
      flags: {
        "to-guid": { type: "string", help: "chat.db GUID of the message to reply to" },
        "to-rowid": { type: "string", help: "chat.db ROWID of the message to reply to" },
        to: { type: "string", help: "optional cross-check: the one-to-one chat's handle" },
        ...MESSAGE_FLAGS,
        ...COMMON_FLAGS,
      },
    },
    ledger: {
      usage: "imsg-say ledger show [--ref im:x] [--since 24h|7d|ISO] [--limit N] [--json] | ledger path | ledger migrate --from <f> [--dry-run]",
      flags: {
        ref: { type: "string", help: "one ref, with or without im:" },
        since: { type: "string", help: "lines at or after: 90m, 24h, 7d, or an ISO time" },
        limit: { type: "string", help: "newest N lines (default 20; 0 = all)" },
        from: { type: "string", help: "migrate: a first-format ledger to convert" },
        "dry-run": { type: "boolean", help: "migrate: print the converted lines, write nothing" },
        ...COMMON_FLAGS,
      },
    },
    spec: { usage: "imsg-say spec", flags: {} },
  },
  env: {
    ORCA_BOT_NAME: "bot session: its name (with ORCA_BOT_ID and CLAUDE_CODE_SESSION_ID, all three required)",
    ORCA_BOT_ID: "bot session: its id",
    CLAUDE_CODE_SESSION_ID: "the session; its first 8 hex are the footer's cc:",
    ORCA_AGENT_SESSION_ID: "recorded as ledger context.orca_session",
    IMSG_SAY_LEDGER: "ledger path",
    IMSG_SAY_CHAT_DB: "chat.db path",
    IMSG_SAY_IMSG_BIN: "imsg binary",
    IMSG_SAY_REPLY_BIN: "imessage-reply tool",
  },
  ledger_schema: "imsg-ledger.schema.json (beside this script)",
} as const;

const HELP = `imsg-say ${VERSION} — send an iMessage with the provenance footer, a ledger line and a chat.db check

${Object.values(SPEC.commands)
  .map((c) => `  ${c.usage}`)
  .join("\n")}

Footer (added by the sender, never typed): the body, one newline, then
  via Claude Code · cc:<8 hex> · im:<6 hex>                     a person's session
  via <bot name> · bot:<8 hex> · cc:<8 hex> · im:<6 hex>        an Orca bot (ORCA_BOT_NAME, ORCA_BOT_ID, CLAUDE_CODE_SESSION_ID)

Exit: ${Object.entries(SPEC.exit_codes)
  .map(([k, v]) => `${k} ${v}`)
  .join("\n      ")}

Flags: \`imsg-say spec\` prints every flag as JSON.`;

// ── Pure parts (tested in imsg-say.test.ts) ────────────────────────────────────────────────────────────────────────

export class UsageError extends Error {}

/** A handle imsg-say accepts: E.164 or an email address (lower-cased). Contact names are refused: they can resolve wrongly. */
export function normaliseHandle(h: string): string | null {
  const t = h.trim();
  if (E164.test(t)) return t;
  if (EMAIL.test(t)) return t.toLowerCase();
  return null;
}

/** Every line of the text (6+ characters) replaced in `s`, then cut to 300 characters; null for empty. */
export function redact(s: string, text: string): string | null {
  let out = s;
  const parts = [text, ...text.split("\n")].map((p) => p.trim()).filter((p) => p.length >= 6);
  parts.sort((a, b) => b.length - a.length);
  for (const p of parts) out = out.split(p).join("[text]");
  out = out.trim();
  return out ? out.slice(0, 300) : null;
}

export interface Verdict {
  exit: ExitCode;
  outcome: Outcome;
  reason: string | null;
}

/** What one attempt came to, from the tool's exit and what chat.db shows. Never "sent" without the row. */
export function classify(i: {
  mode: "send" | "reply";
  toolExit: number | null;
  disposition: string | null;
  row: MessageRow | null;
  footer: string;
  target: MessageRow | null;
  waitedS: number;
}): Verdict {
  const { row } = i;
  if (row) {
    if (!row.isFromMe) return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} is not an outgoing message` };
    if (row.error !== 0) return { exit: 1, outcome: "send_failed", reason: `chat.db row ${row.rowid} carries error ${row.error}` };
    if (!row.text.trimEnd().endsWith(i.footer)) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `chat.db row ${row.rowid} does not end with this message's footer` };
    }
    if (i.mode === "reply") {
      if (!row.threadOriginatorGuid) {
        return { exit: 3, outcome: "sent_unconfirmed", reason: `sent as row ${row.rowid}, but not threaded (no thread_originator_guid)` };
      }
      const ok = [i.target?.guid, i.target?.threadOriginatorGuid].filter(Boolean);
      if (ok.length && !ok.includes(row.threadOriginatorGuid)) {
        return { exit: 3, outcome: "sent_unconfirmed", reason: `sent as row ${row.rowid}, threaded under ${row.threadOriginatorGuid}, not the target` };
      }
    }
    const note = i.toolExit === 0 ? null : `the tool exited ${i.toolExit === null ? "by a signal" : i.toolExit}, but chat.db holds the message with its footer`;
    return { exit: 0, outcome: "sent_confirmed", reason: note };
  }
  if (i.toolExit === 0) {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `the tool reported a send, but chat.db shows no outgoing message with this footer within ${i.waitedS} s` };
  }
  if (i.toolExit === null) return { exit: 3, outcome: "sent_unconfirmed", reason: "the tool was stopped before it answered; the outcome is uncertain" };
  if (i.disposition === "may_have_completed" || i.disposition === "still_in_flight") {
    return { exit: 3, outcome: "sent_unconfirmed", reason: `imsg reported ${i.disposition}; do not retry before checking chat.db` };
  }
  if (i.mode === "reply" && i.toolExit === 3) return { exit: 3, outcome: "sent_unconfirmed", reason: "imessage-reply pressed send but could not confirm it" };
  return { exit: 1, outcome: "send_failed", reason: `the tool exited ${i.toolExit} and chat.db shows no such message` };
}

/** `90m`, `24h`, `7d` or an ISO time → epoch ms. */
export function parseSince(s: string, now = Date.now()): number {
  const m = /^(\d+)([mhd])$/.exec(s.trim());
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new UsageError(`--since: expected 90m, 24h, 7d or an ISO time, not '${s}'`);
  return t;
}

// ── Live part ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Io {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly stdin: () => string;
}

function bins(v: Record<string, unknown>, env: Io["env"]) {
  return {
    imsg: (v["imsg-bin"] as string | undefined) ?? env.IMSG_SAY_IMSG_BIN ?? Bun.which("imsg") ?? "/opt/homebrew/bin/imsg",
    reply:
      (v["reply-bin"] as string | undefined) ??
      env.IMSG_SAY_REPLY_BIN ??
      Bun.which("imessage-reply") ??
      join(homedir(), ".claude/tools/bin/imessage-reply"),
    chatDb: (v["chat-db"] as string | undefined) ?? env.IMSG_SAY_CHAT_DB ?? DEFAULT_CHAT_DB,
  };
}

function toolVersion(bin: string): string | null {
  try {
    const p = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    if (p.exitCode !== 0) return null;
    const first = p.stdout.toString().trim().split("\n")[0]?.trim();
    return first ? first.replace(/^imessage-reply\s+/, "") : null;
  } catch {
    return null;
  }
}

async function runTool(cmd: string[], timeoutMs: number): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { exit: killed || p.signalCode ? null : code, stdout, stderr };
}

/** The last JSON object a tool printed on its own line. */
export function lastJson(out: string): Record<string, unknown> | null {
  for (const l of out.trim().split("\n").toReversed()) {
    try {
      const v = JSON.parse(l);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

/** The sent row: by the GUID the tool reported, else the chat's outgoing row whose text ends with this footer. */
async function waitForRow(db: ChatDb, handle: string, footer: string, guid: string | null, sinceNs: bigint, waitMs: number): Promise<MessageRow | null> {
  const deadline = Date.now() + waitMs;
  let row: MessageRow | null = null;
  while (row === null) {
    row = (guid ? db.byGuid(guid) : null) ?? db.outgoingSince(handle, sinceNs).find((r) => r.text.trimEnd().endsWith(footer)) ?? null;
    if (row !== null || Date.now() >= deadline) break;
    await Bun.sleep(400);
  }
  if (row === null) return null;
  // A short extra wait for the delivery receipt: recorded, not required.
  const until = Date.now() + Math.min(5000, waitMs);
  while (!row.isDelivered && row.error === 0 && Date.now() < until) {
    await Bun.sleep(500);
    row = db.byGuid(row.guid) ?? row;
  }
  return row;
}

function seconds(v: unknown, flag: string, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${flag}: expected a number of seconds, not '${v}'`);
  return n;
}

const SEND_OPTIONS = {
  to: { type: "string" },
  "to-guid": { type: "string" },
  "to-rowid": { type: "string" },
  service: { type: "string" },
  "text-file": { type: "string" },
  item: { type: "string" },
  context: { type: "string" },
  "bot-name": { type: "string" },
  "bot-id": { type: "string" },
  "dry-run": { type: "boolean" },
  "confirm-timeout-s": { type: "string" },
  "lock-wait-s": { type: "string" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  "chat-db": { type: "string" },
  "imsg-bin": { type: "string" },
  "reply-bin": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

async function sendOrReply(mode: "send" | "reply", argv: string[], io: Io): Promise<number> {
  const { values: v } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: SEND_OPTIONS });
  if (v.help) {
    console.log(HELP);
    return 0;
  }
  const json = v.json === true;
  const dryRun = v["dry-run"] === true;
  const confirmS = seconds(v["confirm-timeout-s"], "confirm-timeout-s", 20);
  const lockS = seconds(v["lock-wait-s"], "lock-wait-s", 120);
  const ledger = ledgerPath(v.ledger, io.env);
  const b = bins(v, io.env);
  if (v["text-file"] === undefined) throw new UsageError("--text-file <file|-> is required (the body; the sender adds the footer)");
  if (mode === "send") {
    if (v["to-guid"] !== undefined || v["to-rowid"] !== undefined) throw new UsageError("send takes --to; --to-guid and --to-rowid belong to reply");
    if (v.to === undefined) throw new UsageError("send needs --to <E.164|email>");
  } else {
    if ((v["to-guid"] === undefined) === (v["to-rowid"] === undefined)) throw new UsageError("reply needs exactly one of --to-guid, --to-rowid");
    if (v.service !== undefined) throw new UsageError("reply takes no --service: a threaded reply goes in the target's own chat");
  }
  const service = mode === "send" ? (v.service ?? "auto") : null;
  if (service !== null && !["imessage", "sms", "auto"].includes(service)) throw new UsageError("--service: imessage, sms or auto");
  let body: string;
  try {
    body = v["text-file"] === "-" ? io.stdin() : readFileSync(v["text-file"], "utf8");
  } catch (e) {
    throw new UsageError(`--text-file: cannot read ${v["text-file"]}: ${e instanceof Error ? e.message : e}`);
  }

  const line: LedgerLine = {
    schema: 1,
    at: isoWithOffset(),
    ref: null,
    mode,
    channel: null,
    handle: v.to ?? null,
    bot: null,
    cc_session: io.env.CLAUDE_CODE_SESSION_ID?.trim() || null,
    context: { item: v.item ?? null, label: v.context ?? null, orca_session: io.env.ORCA_AGENT_SESSION_ID?.trim() || null },
    in_reply_to: null,
    request: {
      argv: [...io.argv],
      service: service as LedgerLine["request"]["service"],
      dry_run: dryRun,
      text_sha256: null,
      text_length: null,
      body_sha256: sha256Hex(body),
      body_length: body.length,
    },
    result: pendingResult(),
    tools: { "imsg-say": VERSION, imsg: null, "imessage-reply": null },
  };

  const finish = (verdict: Verdict, extra: Partial<LedgerLine["result"]> = {}, text?: string): number => {
    line.at = isoWithOffset();
    line.result = { ...line.result, ...extra, exit: verdict.exit, outcome: verdict.outcome, reason: verdict.reason };
    if (!dryRun) appendLine(ledger, line);
    const payload: Record<string, unknown> = { ok: verdict.exit === 0, exit: verdict.exit, outcome: verdict.outcome, reason: verdict.reason, ref: line.ref };
    if (dryRun && text !== undefined) payload.text = text;
    payload.ledger = line;
    payload.ledger_written = !dryRun;
    let human: string;
    if (dryRun && text !== undefined) {
      human = `DRY RUN: nothing sent, nothing written.\n\n--- final text ---\n${text}\n--- ledger line (not written) ---\n${JSON.stringify(line)}`;
    } else if (verdict.exit === 0) {
      const r = line.result;
      const thread = r.thread_originator_guid ? ` threaded under ${r.thread_originator_guid}` : "";
      human = `sent ${line.ref} → row ${r.rowid} guid ${r.guid} (${r.service}, delivered ${r.delivered})${thread}`;
    } else {
      human = `imsg-say: ${verdict.outcome} (exit ${verdict.exit})${line.ref ? ` ${line.ref}` : ""}: ${verdict.reason}`;
    }
    if (json) console.log(JSON.stringify(payload));
    else if (verdict.exit === 0) console.log(human);
    else console.error(human);
    return verdict.exit;
  };
  const refuse = (why: string): number => finish({ exit: 2, outcome: "refused", reason: `${why}. Nothing was sent.` });

  // Who is sending: a bot's session must name itself completely.
  let bot: BotIdentity | null;
  try {
    bot = resolveBot(io.env, { botName: v["bot-name"], botId: v["bot-id"] });
  } catch (e) {
    if (e instanceof FooterError) return refuse(e.message.replace(/\.? ?Nothing was sent\.$/, ""));
    throw e;
  }
  if (bot) {
    line.bot = { name: bot.name, id: bot.id };
    line.cc_session = bot.session;
  }

  // Where it goes.
  let target: MessageRow | null = null;
  let handle: string;
  if (mode === "send") {
    const h = normaliseHandle(v.to ?? "");
    if (!h) return refuse(`--to '${v.to}' is neither an E.164 number (+15555550123) nor an email address`);
    handle = h;
    line.handle = h;
  } else {
    const rowid = v["to-rowid"] === undefined ? null : Number(v["to-rowid"]);
    if (rowid !== null && (!Number.isInteger(rowid) || rowid <= 0)) throw new UsageError(`--to-rowid: expected a positive integer, not '${v["to-rowid"]}'`);
    let db: ChatDb;
    try {
      db = new ChatDb(b.chatDb);
    } catch (e) {
      return refuse(`cannot read chat.db (${b.chatDb}): ${e instanceof Error ? e.message : e}`);
    }
    try {
      target = rowid === null ? db.byGuid(v["to-guid"] ?? "") : db.byRowid(rowid);
    } finally {
      db.close();
    }
    line.in_reply_to = { guid: target?.guid ?? v["to-guid"] ?? null, rowid: target?.rowid ?? rowid };
    if (!target) return refuse("the message to reply to is not in chat.db");
    if (!target.chatIdentifier) return refuse(`chat.db row ${target.rowid} belongs to no chat`);
    handle = target.chatIdentifier;
    line.handle = handle;
    if (target.chatStyle !== 45) return refuse(`chat.db row ${target.rowid} is in a group chat; a threaded reply works in a one-to-one chat only`);
    if (v.to !== undefined && normaliseHandle(v.to) !== normaliseHandle(target.chatIdentifier)) {
      return refuse(`--to '${v.to}' is not the chat of the target message`);
    }
  }

  // What it says: the body may carry no footer of its own.
  const problem = imessageBodyProblem(body);
  if (problem) return refuse(problem);

  const compose = (ref: string) => {
    const footer = footerLine(bot, "plain", { kind: "imessage", ref });
    const text = `${body.replace(/\s+$/, "")}\n${footer}`;
    line.ref = `im:${ref}`;
    line.request.text_sha256 = sha256Hex(text);
    line.request.text_length = text.length;
    line.tools.imsg = mode === "send" ? toolVersion(b.imsg) : null;
    line.tools["imessage-reply"] = mode === "reply" ? toolVersion(b.reply) : null;
    return { footer, text };
  };

  if (dryRun) {
    const { text } = compose(mintRef(usedRefs(readLedger(ledger).lines)));
    return finish({ exit: 0, outcome: "dry_run", reason: null }, {}, text);
  }

  // One send at a time, on this Mac, across agents.
  const release = await takeLock(ledger, lockS * 1000);
  if (!release) return refuse(`another imsg-say send held the lock for ${lockS} s`);
  let tmpDir: string | null = null;
  try {
    const recovered = recoverInflight(ledger);
    if (recovered) console.error(`imsg-say: an earlier send (${recovered.ref}) was interrupted; recorded in the ledger as interrupted`);
    const { footer, text } = compose(mintRef(usedRefs(readLedger(ledger).lines)));
    const startNs = appleNs(Date.now() - 5000);
    writeInflight(ledger, line);

    let cmd: string[];
    if (mode === "send") {
      cmd = [b.imsg, "send", "--to", handle, "--text", text, "--service", service ?? "auto", "--json"];
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), "imsg-say-"));
      const f = join(tmpDir, "body.txt");
      writeFileSync(f, text, { mode: 0o600 });
      const targetGuid = target?.guid ?? "";
      cmd = [b.reply, "--to", handle, "--reply-to-guid", targetGuid, "--text-file", f, "--json", "--confirm-timeout-s", String(Math.ceil(confirmS))];
    }
    const tool = await runTool(cmd, mode === "send" ? 90_000 : 240_000);
    const out = lastJson(tool.stdout);
    const reportedRaw = mode === "send" ? out?.guid : out?.sent_guid;
    const reported = typeof reportedRaw === "string" && reportedRaw ? reportedRaw : null;
    const disposition = DISPOSITION.exec(`${tool.stdout}\n${tool.stderr}`)?.[1] ?? null;
    const failedEarly = tool.exit !== 0 && tool.exit !== null && disposition === "not_started";
    const waitS = failedEarly ? Math.min(3, confirmS) : confirmS;

    let row: MessageRow | null = null;
    let dbProblem: string | null = null;
    try {
      const db = new ChatDb(b.chatDb);
      try {
        row = await waitForRow(db, handle, footer, reported, startNs, waitS * 1000);
      } finally {
        db.close();
      }
    } catch (e) {
      dbProblem = `chat.db could not be read: ${e instanceof Error ? e.message : e}`;
    }
    let verdict = classify({ mode, toolExit: tool.exit, disposition, row, footer, target, waitedS: waitS });
    if (dbProblem && tool.exit === 0) verdict = { exit: 3, outcome: "sent_unconfirmed", reason: dbProblem };
    line.channel = channelOf(row?.service);
    const code = finish(verdict, {
      rowid: row?.rowid ?? (typeof out?.id === "number" ? out.id : null),
      guid: row?.guid ?? reported,
      service: row?.service ?? null,
      delivered: row ? row.isDelivered : null,
      thread_originator_guid: row?.threadOriginatorGuid ?? null,
      error: row ? row.error : null,
      tool_exit: tool.exit,
      tool_stderr: redact(tool.stderr, text),
    });
    clearInflight(ledger);
    return code;
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    release();
  }
}

const LEDGER_OPTIONS = {
  ref: { type: "string" },
  since: { type: "string" },
  limit: { type: "string" },
  from: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  ledger: { type: "string" },
  "chat-db": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function ledgerCmd(argv: string[], io: Io): number {
  const sub = argv[0];
  const { values: v } = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: false, options: LEDGER_OPTIONS });
  if (sub === undefined) throw new UsageError(`ledger needs a subcommand: ${SPEC.commands.ledger.usage}`);
  if (v.help) {
    console.log(SPEC.commands.ledger.usage);
    return 0;
  }
  const path = ledgerPath(v.ledger, io.env);
  if (sub === "path") {
    console.log(path);
    return 0;
  }
  if (sub === "show") {
    const { lines, bad } = readLedger(path);
    let rows = lines;
    if (v.ref) {
      const want = v.ref.startsWith("im:") ? v.ref : `im:${v.ref}`;
      rows = rows.filter((l) => l.ref === want);
    }
    if (v.since) {
      const t = parseSince(v.since);
      rows = rows.filter((l) => Date.parse(l.at) >= t);
    }
    const limit = v.limit === undefined ? 20 : Number(v.limit);
    if (!Number.isInteger(limit) || limit < 0) throw new UsageError("--limit: a whole number (0 = all)");
    if (limit > 0) rows = rows.slice(-limit);
    for (const n of bad) console.error(`imsg-say: ledger line ${n} is not JSON`);
    for (const l of rows) {
      if (v.json) {
        console.log(JSON.stringify(l));
        continue;
      }
      const r = l.result;
      const cols = [l.at, l.ref ?? "-", l.mode, r.outcome, `exit=${r.exit ?? "-"}`, `row=${r.rowid ?? "-"}`, l.channel ?? "-", l.handle, l.bot ? `bot=${l.bot.name}` : "person"];
      if (l.context.item) cols.push(`item=${l.context.item}`);
      console.log(cols.join("  "));
    }
    return 0;
  }
  if (sub === "migrate") {
    if (!v.from) throw new UsageError("ledger migrate needs --from <first-format ledger>");
    const used = usedRefs(readLedger(path).lines);
    let db: ChatDb | null = null;
    try {
      db = new ChatDb(bins(v, io.env).chatDb);
    } catch (e) {
      console.error(`imsg-say: chat.db not readable (${e instanceof Error ? e.message : e}); lines are converted without its facts`);
    }
    let added = 0;
    let skipped = 0;
    try {
      for (const raw of readFileSync(v.from, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        const old = JSON.parse(raw) as LegacyLine;
        if (typeof old.ref !== "string" || !/^im:[0-9a-f]{6}$/.test(old.ref) || typeof old.to !== "string" || typeof old.at !== "string") {
          throw new UsageError(`--from: a line without a valid at, ref and to: ${raw.slice(0, 80)}`);
        }
        if (used.has(old.ref.slice(3))) {
          skipped++;
          continue;
        }
        const row = old.guid && db ? db.byGuid(old.guid) : null;
        const facts = row ? { service: row.service, delivered: row.isDelivered, thread_originator_guid: row.threadOriginatorGuid, error: row.error } : null;
        const nl = fromLegacy(old, v.from, facts, VERSION);
        if (v["dry-run"]) console.log(JSON.stringify(nl));
        else appendLine(path, nl);
        used.add(old.ref.slice(3));
        added++;
      }
    } finally {
      db?.close();
    }
    console.error(`imsg-say: ${v["dry-run"] ? "would add" : "added"} ${added} line(s), skipped ${skipped} already in ${path}`);
    return 0;
  }
  throw new UsageError(`ledger: unknown subcommand '${sub}' (show, path, migrate)`);
}

export async function main(argv: string[], io: Partial<Io> = {}): Promise<number> {
  const ctx: Io = {
    env: io.env ?? process.env,
    argv: io.argv ?? argv,
    stdin: io.stdin ?? (() => readFileSync(0, "utf8")),
  };
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "send":
      case "reply":
        return await sendOrReply(cmd, rest, ctx);
      case "ledger":
        return ledgerCmd(rest, ctx);
      case "spec":
        console.log(JSON.stringify(SPEC, null, 2));
        return 0;
      case "--version":
        console.log(VERSION);
        return 0;
      case "help":
      case "--help":
      case "-h":
        console.log(HELP);
        return 0;
      case undefined:
        console.error(HELP);
        return 2;
      default:
        throw new UsageError(`unknown command '${cmd}' (send, reply, ledger, spec)`);
    }
  } catch (e) {
    const parseError = e instanceof TypeError && String((e as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS");
    if (e instanceof UsageError || parseError) {
      console.error(`imsg-say: ${(e as Error).message}\n(imsg-say --help; nothing was sent)`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
