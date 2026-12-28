#!/usr/bin/env bun
/**
 * What only Google can answer about its Gmail MCP server, asked with made-up mail on a test mailbox.
 *
 *   bun test-mailbox-sign-in.ts --client <client .json> --mailbox <address> -- bun google-mcp-live-check.ts --mailbox <address>
 *
 * The mailbox may hold other mail: the address is compared first, the mailbox is never listed, every request
 * passes own-mail-gate.ts, and at the end this run's own mail goes to Trash by id. Stops after an error too.
 *
 * It prints these answers, each with what it decides in gmail-cli/lib/google-mcp.ts:
 *   - for every header place on its own, whether the phrase search finds an address in a stored message with an
 *     attachment, as written, as owner+tag@, with dots at gmail.com, and by its domain (SEARCH_FINDS)
 *   - whether a search names only the messages it found
 *   - how long a new message stays unknown to the search (SEARCH_SAFE_DELAY_MS)
 *   - whether messageCount counts drafts, whether internalDate is there, what a refused RAW says
 *   - which headers a stored reply draft has, so whether its reply link can be confirmed
 *   - the verdicts of the real route on five conversations, with exactly what was proved
 * Exit: 0 everything is proved and all verdicts are right · 1 something is not proved, or a verdict differs ·
 * 2 refused, stopped or not cleaned up.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { McpClient, MinuteLimit, ToolRefusedError, type Tool } from "../gmail-cli/lib/google-mcp-client.ts";
import { McpMailbox, PLACES, SEARCH_SAFE_DELAY_MS, termsFor, type SearchFinds } from "../gmail-cli/lib/google-mcp.ts";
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
  const search = async (q: string): Promise<Set<string>> => {
    const ids = new Set<string>();
    let pageToken = "";
    for (let page = 0; page < 5; page++) {
      const r = await call("search_threads", { query: `(${q}) ${within(run)}`, pageSize: 50, includeTrash: true, view: "THREAD_VIEW_IDS_ONLY", ...(pageToken ? { pageToken } : {}) });
      for (const t of r.threads ?? []) ids.add(t.id);
      if (!(pageToken = r.nextPageToken ?? "")) return ids;
    }
    throw new Error("a search did not come to an end");
  };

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

  /** Seconds until a search finds all of these threads, or null after about two minutes. The waits grow, because every search counts as ten requests. */
  const foundAfter = async (threads: string[], q: string): Promise<number | null> => {
    const start = Date.now();
    for (let wait = pollMs; wait < pollMs * 20; wait *= 1.5) {
      const found = await search(q);
      if (threads.every((t) => found.has(t))) return (Date.now() - start) / 1000;
      await Bun.sleep(wait);
    }
    return null;
  };
  const seconds = (n: number | null) => (n === null ? "more than two minutes" : `${n.toFixed(1)} s`);

  let result = 2;
  try {
    const { emailAddress } = await rest("profile");
    if (String(emailAddress).toLowerCase() !== mailbox.toLowerCase()) throw new RunEnded("refused: the signed-in mailbox is not the one given with --mailbox; nothing was read or stored");
    gate.confirmAddress();

    // ── every header place, in every written form ─────────────────────────────────────────────────
    const unproved: string[] = [];
    const owner = `owner${code}`;
    const domain = `${code}.example.com`;
    const forms = {
      plain: { written: `${owner}@${domain}`, asked: `${owner}@${domain}` },
      plus: { written: `${owner}+tag@${domain}`, asked: `${owner}@${domain}` },
      dots: { written: `o.wner.${code}@gmail.com`, asked: `${owner}@gmail.com` },
    };
    type Form = keyof typeof forms;
    const all = Object.keys(forms) as Form[];
    const stored: Array<{ place: string; form: Form; threadId: string }> = [];
    for (const place of PLACES) {
      for (const form of all) {
        const a = forms[form].written;
        const m = await insert({ key: `${place}-${form}`, file: true, headers: { [place]: place === "List-Id" ? `<${a}>` : a } });
        stored.push({ place, form, threadId: m.threadId });
      }
    }
    const every = stored.map((x) => x.threadId);
    const byId = await foundAfter(every, within(run));
    // The sender stands in every message but those whose From is the place under test, and only in a header.
    const byPhrase = await foundAfter(stored.filter((x) => x.place !== "From").map((x) => x.threadId), '"sender@example.org"');
    say(`Search delay for ${every.length} new messages: ${seconds(byId)} by subject, then ${seconds(byPhrase)} more until a phrase finds an address in their headers.`);
    const slowest = byId === null || byPhrase === null ? null : byId + byPhrase;
    if (slowest === null) unproved.push("the search delay");
    else say(`The route waits ${SEARCH_SAFE_DELAY_MS / 60_000} minutes (SEARCH_SAFE_DELAY_MS): ${slowest * 10_000 <= SEARCH_SAFE_DELAY_MS ? "at least ten times as long" : "TOO SHORT, it must be raised"}.`);
    if (slowest !== null && slowest * 10_000 > SEARCH_SAFE_DELAY_MS) unproved.push("a safe delay");

    const finds = { plain: [] as string[], plus: [] as string[], dots: [] as string[], domain: [] as string[], namesHitsOnly: false };
    const operator: Record<Form, Set<string>> = { plain: new Set(), plus: new Set(), dots: new Set() };
    const placesOf = (form: Form, found: Set<string>) => stored.filter((x) => x.form === form && found.has(x.threadId)).map((x) => x.place);
    for (const form of all) {
      const [phrase, ...others] = termsFor(forms[form].asked);
      finds[form] = placesOf(form, await search(phrase!));
      for (const p of placesOf(form, await search(`{${others.join(" ")}}`))) operator[form].add(p);
    }
    const [domainPhrase] = termsFor(domain);
    const atDomain = await search(domainPhrase!);
    finds.domain = placesOf("plus", atDomain).filter((p) => placesOf("plain", atDomain).includes(p));
    say("\n| Header | as written | owner+tag@ | dots at gmail.com | by domain |\n| --- | --- | --- | --- | --- |");
    for (const place of PLACES) {
      const cell = (form: Form) => (finds[form].includes(place) ? "found" : operator[form].has(place) ? "NOT found (only by an operator)" : "NOT found");
      say(`| ${place} | ${cell("plain")} | ${cell("plus")} | ${cell("dots")} | ${finds.domain.includes(place) ? "found" : "NOT found"} |`);
    }
    say("\"found\" means by the phrase search, on which the route rests.");
    for (const form of ["plain", "plus", "dots", "domain"] as const) {
      const missing = PLACES.filter((p) => !finds[form].includes(p));
      if (missing.length > 0) unproved.push(`${form}: ${missing.length === PLACES.length ? "every header" : missing.join(", ")}`);
    }

    // ── the real route on five conversations ──────────────────────────────────────────────────────
    const first = await insert({ key: "plain" });
    await insert({ key: "plain" }, 2, { id: first.threadId, refs: [first.rfcId] });
    const talks: Array<[string, string, string]> = [["ordinary, two messages", first.threadId, "clear"]];
    const proved = (form: Form | "domain") => PLACES.every((p) => finds[form].includes(p));
    const attachments = proved("plain") && (proved("plus") || proved("domain"));
    const one = async (what: string, m: Mail, want: string) => {
      const x = await insert(m);
      talks.push([what, x.threadId, want]);
      return x;
    };
    const attached = await one("with an attachment", { key: "attached", file: true }, attachments ? "clear" : "unchecked");
    await one("attachment, delivered to a private address", { key: "hidden", file: true, headers: { "Delivered-To": forms.plain.written } }, attachments ? "private" : "unchecked");
    await one("mention in the text", { key: "mention", text: `ask ${forms.plain.written}` }, "private");
    const orphan = `gone-${code}@live-check.example.com`;
    run.rfcIds.push(orphan);
    const lastTalk = await one("answers a message that is not here", { key: "orphan", headers: { References: `<${orphan}>` } }, "clear");
    await foundAfter([first.threadId, lastTalk.threadId], within(run));
    const named = ((await call("search_threads", { query: `rfc822msgid:${first.rfcId}`, includeTrash: true, view: "THREAD_VIEW_METADATA_ONLY" })).threads ?? []).flatMap((t: Json) => t.messages ?? []);
    finds.namesHitsOnly = named.length === 1 && named[0].id === first.id;
    say(`\nA search for one of a conversation's two messages names ${finds.namesHitsOnly ? "only that one" : "NOT only that one"}.`);
    if (!finds.namesHitsOnly) unproved.push("a search names only what it found");
    const literal: SearchFinds = finds;
    say(`SEARCH_FINDS as proved: ${JSON.stringify(literal)}`);

    const list = parsePrivateAddresses(forms.plain.written);
    // Without the safe delay, which would make every new answer wait an hour.
    const route = new McpMailbox({ client: mcp, list, within: within(run), finds, safeDelayMs: 0 });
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
    const dated = outline.messages.every((m: Json) => typeof m.internalDate === "string");
    if (!dated) unproved.push("internalDate");
    say(`\ninternalDate: ${dated ? "there" : "MISSING; cut-off addresses then count every message as earlier, and an answer whose older message is not found stays hidden"}.`);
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
    say(`messageCount with 2 messages and 1 draft: ${messageCount}; ${messages.length} returned. ${messageCount === 3 ? "Drafts are counted, as the route assumes." : "Drafts are NOT counted: every conversation with a draft would stay hidden."}`);
    if (messageCount !== 3) unproved.push("messageCount counts drafts");
    say(`Requests counted: ${units}.`);
    say(unproved.length > 0 ? `NOT PROVED, so do not change SEARCH_FINDS beyond the line above: ${unproved.join("; ")}.` : "Everything the route rests on is proved.");
    result = wrong || unproved.length > 0 ? 1 : 0;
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
    const ask = (path: string, method: string) => gated(`${REST_ROOT}gmail/v1/users/me/${path}`, { method, headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
    let moved = 0;
    let changed = 0;
    // The gate refuses the answer when another message is behind the draft than the one this run made.
    for (const id of gate.snapshot().drafts) if (!(await ask(`drafts/${id}?format=minimal&fields=id,message(id,threadId)`, "GET"))?.ok) changed++;
    // Only ids of messages that this run stored: a changed draft has another one, which the gate does not know.
    const { messages } = gate.snapshot();
    for (const id of messages) if ((await ask(`messages/${id}/trash?fields=id`, "POST"))?.ok) moved++;
    say(`Moved to Trash: ${moved} of this run's ${messages.length} own messages and drafts.`);
    if (changed > 0) say("The made-up draft was changed, is gone or could not be read, so it was left alone.");
    if (moved < messages.length || unanswered > 0 || changed > 0) {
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
