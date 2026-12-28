#!/usr/bin/env bun
/**
 * What only Google can answer about its Gmail MCP server, asked with made-up mail on a test mailbox.
 *
 *   bun test-mailbox-sign-in.ts --client <client .json> --mailbox <address> -- bun google-mcp-live-check.ts --mailbox <address>
 *
 * The mailbox may hold other mail: the address is compared first, the mailbox is never listed, every request
 * passes own-mail-gate.ts, and at the end this run's own mail goes to Trash by id. Stops after an error too.
 *
 * It prints a table and these answers, each with what it decides in gmail-cli/lib/google-mcp.ts:
 *   - which operators find an address in a stored message with an attachment, in which written form
 *     (SEARCH_FINDS), and whether deliveredto and list also match by domain
 *   - how long a new message stays unknown to the search
 *   - whether messageCount counts drafts, whether internalDate is there, what a refused RAW says
 *   - which headers a stored reply draft has, so whether its reply link can be confirmed
 *   - the verdicts of the real route on five conversations
 * Exit: 0 all verdicts as expected · 1 a verdict differs · 2 refused, stopped or not cleaned up.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { McpClient, MinuteLimit, ToolRefusedError, type Tool } from "../gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox } from "../gmail-cli/lib/google-mcp.ts";
import { headerOf, readMime } from "../gmail-cli/lib/mime.ts";
import { parsePrivateAddresses, screenThreads } from "../gmail-cli/lib/private-addresses.ts";
import { Gate, REST_ROOT, RunEnded, within, type Created, type RunIds } from "./own-mail-gate.ts";

export const TOKEN_ENV = "GMAIL_LIVE_CHECK_TOKEN";
const MAX_UNITS = 1500;
type Json = Record<string, any>;

interface Mail {
  key: string;
  headers?: Record<string, string>;
  text?: string;
  file?: boolean;
}

/** Runs the check. `send` is the network, so that the offline test can put its fake there. */
export async function liveCheck(mailbox: string, token: string, send: typeof fetch, say: (line: string) => void, pollMs = 3000, minute = new MinuteLimit()): Promise<number> {
  const code = `gmlc${randomBytes(8).toString("hex")}`;
  const run: RunIds = { code, rfcIds: [], messages: [], threads: [], drafts: [] };
  let unanswered = 0;
  const gate = new Gate(run, {}, false, (c: Created) => void (unanswered += c.step === "asked" ? 1 : -1));
  const gated = gate.wrap(send);
  // Ctrl-C, a closed terminal or a stop from the sign-in program: the run ends, and its clean-up still happens.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const stop = () => gate.stop();
  for (const s of signals) process.on(s, stop);
  const rest = async (path: string, body?: Json): Promise<Json> => {
    const res = await gated(`${REST_ROOT}gmail/v1/users/me/${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    gate.assertOpen();
    if (!res.ok) throw new Error(`Gmail answered HTTP ${res.status} to ${path.split(/[/?]/)[0]}`);
    return (await res.json()) as Json;
  };
  let units = 0;
  const day = { add: (n: number) => { if ((units += n) > MAX_UNITS) throw new RunEnded(`stopped at ${MAX_UNITS} requests`); } };
  const mcp = new McpClient({ token: async () => token, day, minute, fetch: gated });
  const call = async (tool: Tool, args: Json): Promise<Json> => {
    const answer = await mcp.call(tool, args).catch((e: unknown) => {
      gate.assertOpen();
      throw e;
    });
    gate.assertOpen();
    return answer;
  };
  const search = async (q: string): Promise<Set<string>> => new Set(((await call("search_threads", { query: `(${q}) ${within(run)}`, pageSize: 50, includeTrash: true, view: "THREAD_VIEW_IDS_ONLY" })).threads ?? []).map((t: Json) => t.id));

  const insert = async (m: Mail, n = 1, thread?: { id: string; refs: string[] }): Promise<{ id: string; threadId: string; rfcId: string }> => {
    const rfcId = `${m.key}-${n}-${code}@live-check.example.com`;
    run.rfcIds.push(rfcId);
    const headers = {
      "Delivered-To": mailbox,
      From: "Sample Sender <sender@example.org>",
      To: mailbox,
      Subject: `${thread ? "Re: " : ""}Live check ${code} ${m.key}`,
      Date: new Date().toUTCString().replace("GMT", "+0000"),
      "Message-ID": `<${rfcId}>`,
      ...(thread ? { References: thread.refs.map((r) => `<${r}>`).join(" ") } : {}),
      ...m.headers,
    };
    const body = `Content-Type: text/plain; charset=utf-8\r\n\r\n${m.text ?? "Made-up text."}`;
    const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n");
    const raw = m.file
      ? `${head}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="live"\r\n\r\n--live\r\n${body}\r\n--live\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="made-up.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==\r\n--live--\r\n`
      : `${head}\r\nMIME-Version: 1.0\r\n${body}\r\n`;
    const made = await rest("messages", { raw: Buffer.from(raw).toString("base64url"), ...(thread ? { threadId: thread.id } : {}) });
    return { id: made.id, threadId: made.threadId, rfcId };
  };

  /** Seconds until the search finds a message, or null after two minutes. */
  const foundAfter = async (rfcId: string): Promise<number | null> => {
    const start = Date.now();
    while (Date.now() - start < 120_000) {
      if (((await call("search_threads", { query: `rfc822msgid:${rfcId}`, includeTrash: true, view: "THREAD_VIEW_IDS_ONLY" })).threads ?? []).length > 0) return (Date.now() - start) / 1000;
      await Bun.sleep(pollMs);
    }
    return null;
  };

  let result = 2;
  try {
    const { emailAddress } = await rest("profile");
    if (String(emailAddress).toLowerCase() !== mailbox.toLowerCase()) throw new RunEnded("refused: the signed-in mailbox is not the one given with --mailbox; nothing was read or stored");
    gate.confirmAddress();

    // ── the operators ─────────────────────────────────────────────────────────────────────────────
    const owner = `owner${code}`;
    const forms = {
      exact: { written: `${owner}@example.com`, asked: `${owner}@example.com` },
      plus: { written: `${owner}+tag@example.com`, asked: `${owner}@example.com` },
      dots: { written: `o.wner.${code}@gmail.com`, asked: `${owner}@gmail.com` },
    };
    const place = (role: string, a: string): Partial<Mail> => {
      if (role === "phrase") return { text: `Please ask ${a} about it.` };
      const name = { from: "From", to: "To", cc: "Cc", bcc: "Bcc", deliveredto: "Delivered-To", list: "List-Id" }[role]!;
      return { headers: { [name]: role === "list" ? `<${a}>` : a } };
    };
    const roles = ["from", "to", "cc", "bcc", "deliveredto", "list", "phrase"];
    const stored: Array<{ role: string; form: keyof typeof forms; threadId: string }> = [];
    let last = "";
    for (const role of roles) {
      for (const form of Object.keys(forms) as Array<keyof typeof forms>) {
        const m = await insert({ key: `${role}-${form}`, file: true, ...place(role, forms[form].written) });
        stored.push({ role, form, threadId: m.threadId });
        last = m.rfcId;
      }
    }
    const uncovered: Array<{ name: string; threadId: string; a: string }> = [];
    for (const name of ["Reply-To", "Sender", "X-Forwarded-To"]) {
      const a = `${name.toLowerCase().replaceAll("-", "")}${code}@example.com`;
      uncovered.push({ name, a, threadId: (await insert({ key: `only-${name}`, file: true, headers: { [name]: a } })).threadId });
    }
    const domainMail = await insert({ key: "domain", file: true, headers: { "Delivered-To": `x@${code}.example.com`, "List-Id": `<x@${code}.example.com>` } });

    const delay = await foundAfter(last);
    await foundAfter(domainMail.rfcId);
    say(`Search delay: a new message was found after ${delay === null ? "more than 120" : delay.toFixed(1)} s.`);

    // Headers that no operator covers: only the phrase could find them.
    const covered: string[] = [];
    for (const { name, threadId, a } of uncovered) covered.push(`${name} ${(await search(`"${a}"`)).has(threadId) ? "found" : "NOT found"}`);

    const found: Record<string, Record<string, boolean>> = {};
    say("\n| Operator | exact | owner+tag@ | dots at gmail.com |\n| --- | --- | --- | --- |");
    for (const role of roles) {
      const row: Record<string, boolean> = (found[role] = {});
      for (const { form, threadId } of stored.filter((s) => s.role === role)) {
        const a = forms[form].asked;
        row[form] = (await search(role === "phrase" ? `"${a}"` : `${role}:${a}`)).has(threadId);
      }
      say(`| ${role} | ${["exact", "plus", "dots"].map((f) => (row[f] ? "found" : "NOT found")).join(" | ")} |`);
    }
    const byDomain = { deliveredto: (await search(`deliveredto:${code}.example.com`)).has(domainMail.threadId), list: (await search(`list:${code}.example.com`)).has(domainMail.threadId) };
    say(`\nBy domain alone: deliveredto ${byDomain.deliveredto ? "found" : "NOT found"}, list ${byDomain.list ? "found" : "NOT found"}. ${byDomain.deliveredto && byDomain.list ? "" : "The route relies on both: do NOT switch an account."}`);
    say(`As a phrase, an address that stands only in a header without an operator: ${covered.join(", ")}. What is not found is a gap of the route.`);
    say(`Exact form: ${roles.every((r) => found[r]!.exact) ? "every operator works." : "NOT every operator works: do NOT switch an account before the attachment rule is changed."}`);
    const hidden = ["deliveredto", "list"]; // the two that no visible field shows
    say(`SEARCH_FINDS may be set to: plusForms ${hidden.every((r) => found[r]!.plus)}, gmailDots ${hidden.every((r) => found[r]!.dots)}.`);

    // ── the real route on five conversations ──────────────────────────────────────────────────────
    const first = await insert({ key: "plain" });
    await insert({ key: "plain" }, 2, { id: first.threadId, refs: [first.rfcId] });
    const talks: Array<[string, string, string]> = [["ordinary, two messages", first.threadId, "clear"]];
    const one = async (what: string, m: Mail, want: string) => {
      const x = await insert(m);
      talks.push([what, x.threadId, want]);
      return x;
    };
    const attached = await one("with an attachment", { key: "attached", file: true }, "clear");
    await one("attachment, delivered to a private address", { key: "hidden", file: true, headers: { "Delivered-To": forms.exact.written } }, "private");
    await one("mention in the text", { key: "mention", text: `ask ${forms.exact.written}` }, "private");
    const orphan = `gone-${code}@live-check.example.com`;
    run.rfcIds.push(orphan);
    const lastTalk = await one("answers a message that is not here", { key: "orphan", headers: { References: `<${orphan}>` } }, "clear");
    await foundAfter(lastTalk.rfcId);

    const list = parsePrivateAddresses(forms.exact.written);
    const route = new McpMailbox({ client: mcp, list, within: within(run) });
    const s = await screenThreads(route.source, talks.map(([, threadId]) => ({ threadId })), list);
    gate.assertOpen();
    say("\n| Conversation | Expected | The route says |\n| --- | --- | --- |");
    let wrong = 0;
    for (const [what, threadId, want] of talks) {
      const got = s.private.has(threadId) ? "private" : s.unchecked.has(threadId) ? "unchecked" : "clear";
      if (got !== want) wrong++;
      say(`| ${what} | ${want} | ${got} |`);
    }

    // ── what Google's answers look like ───────────────────────────────────────────────────────────
    const outline = await call("get_thread", { threadId: first.threadId, messageFormat: "METADATA_ONLY" });
    say(`\ninternalDate: ${outline.messages.every((m: Json) => typeof m.internalDate === "string") ? "there" : "MISSING; cut-off addresses then count every message as earlier"}.`);
    const refusal = await mcp.call("get_message", { messageId: attached.id, messageFormat: "RAW" }).then(() => "not refused", (e: unknown) => (e instanceof ToolRefusedError ? e.reason || "refused without a reason" : (e as Error).name));
    gate.assertOpen();
    say(`RAW of a message with an attachment: ${refusal}.`);

    // ── the reply draft ───────────────────────────────────────────────────────────────────────────
    await route.getMessage(first.id);
    route.answering(first.id);
    const draft = await route.writeDraft({ threadId: first.threadId, raw: Buffer.from(`From: ${mailbox}\r\nTo: sender@example.org\r\nSubject: Re: Live check ${code} plain\r\nContent-Type: text/plain\r\n\r\nThank you.`).toString("base64url") });
    gate.assertOpen();
    for (const note of route.notes) say(`Draft: ${note.replaceAll(mailbox, "the mailbox")}`);
    const raw = readMime((await call("get_draft", { draftId: draft.id, messageFormat: "RAW" })).raw);
    say(`Headers of the stored draft: ${raw.headers.map((h) => h.name).join(", ")}.`);
    const names = ["In-Reply-To", "References"].filter((n) => headerOf(raw.headers, n).includes(first.rfcId));
    say(`Of these, ${names.join(" and ") || "none"} name${names.length === 1 ? "s" : ""} the message it answers.`);
    const { messageCount, messages } = await call("get_thread", { threadId: first.threadId, messageFormat: "METADATA_ONLY" });
    say(`messageCount with 2 messages and 1 draft: ${messageCount}; ${messages.length} returned. ${messageCount === 3 ? "Drafts are counted, as the route assumes." : "Drafts are NOT counted: change #thread in google-mcp.ts before switching an account."}`);
    say(`Requests counted: ${units}.`);
    result = wrong ? 1 : 0;
  } catch (e) {
    let why = e;
    try {
      gate.assertOpen();
    } catch (ended) {
      why = ended;
    }
    // Next to other mail only this program's own sentences are printed.
    say(why instanceof Error ? `STOPPED: ${why.message}` : "STOPPED.");
  } finally {
    let moved = 0;
    for (const id of gate.snapshot().drafts) {
      // Tells the gate which message is behind the draft.
      const res = await gated(`${REST_ROOT}gmail/v1/users/me/drafts/${id}?format=minimal&fields=id,message(id,threadId)`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
      if (!res?.ok) unanswered++; // reported below as something that may be left
    }
    const { messages } = gate.snapshot();
    for (const id of messages) {
      const res = await gated(`${REST_ROOT}gmail/v1/users/me/messages/${id}/trash?fields=id`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
      if (res?.ok) moved++;
    }
    say(`Moved to Trash: ${moved} of this run's ${messages.length} own messages and drafts.`);
    if (moved < messages.length || unanswered > 0) {
      say(`Something of this run may be left: search Gmail for ${code}.`);
      result = 2;
    }
    for (const s of signals) process.off(s, stop);
  }
  return result;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { mailbox: { type: "string" } } });
  const token = process.env[TOKEN_ENV];
  if (!values.mailbox || !token) {
    console.error(`usage: bun google-mcp-live-check.ts --mailbox <address>, with the token in ${TOKEN_ENV} (test-mailbox-sign-in.ts puts it there)`);
    process.exit(2);
  }
  process.exit(await liveCheck(values.mailbox, token, fetch, console.log));
}
