/**
 * Google's Gmail MCP server, as far as the plugin calls it, over the same made-up mail as fake-gmail.ts.
 *
 * SHAPES. From Google's published schemas and seen in the live run with made-up mail (2026-12-28): the two
 * headers a call must carry, the answer in `structuredContent`, RAW as the whole message in base64url, RAW
 * refused for mail with files, drafts left out of get_thread but counted in messageCount, an empty object for
 * no result, and a reply draft that lands in the right thread without a reply link that could be read back.
 * NOT yet seen live, and asked by the live check: how the address operators match other written forms, whether
 * internalDate is always there, how soon new mail is found, and what a refused call says about its reason.
 */
import { MinuteLimit } from "../gmail-cli/lib/google-mcp-client.ts";
import type { FakeGmail, Msg } from "./fake-gmail.ts";

type Json = Record<string, any>;
class Refused extends Error {}

const addressesOf = (v = "") => (v.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((a) => a.toLowerCase());
const threadOf = (m: Msg) => m.thread ?? "t";

export async function answerMcp(g: FakeGmail, defaults: { subject: string; date: number }, req: Request): Promise<Response> {
  const { id, method, params } = (await req.json()) as Json;
  const { name: tool, arguments: args } = params as { name: string; arguments: Json };
  g.requests.push(`mcp ${tool}${args.messageFormat ? ` ${args.messageFormat}` : ""}`);
  if (method !== "tools/call" || req.headers.get("mcp-method") !== method || req.headers.get("mcp-name") !== tool) return new Response("Header mismatch", { status: 400 });
  if (!/^Bearer .+/.test(req.headers.get("authorization") ?? "")) return new Response("{}", { status: 401 });

  const mailbox = g.mcp.mailbox ?? "me@example.net";
  const headersOf = (m: Msg): Json =>
    m.payload?.headers
      ? Object.fromEntries((m.payload.headers as Json[]).map((h) => [h.name, h.value]))
      : {
          From: m.from ?? "Ann <ann@example.net>",
          To: m.to ?? mailbox,
          Subject: m.subject ?? defaults.subject,
          "Message-ID": `<${m.id}@mail.example.net>`,
          ...(m.refs ? { References: m.refs } : {}),
          ...(m.cc ? { Cc: m.cc } : {}),
          ...m.more,
        };
  const text = (m: Msg) => m.body ?? (m.html ? undefined : defaults.subject);
  const mimeOf = (m: Msg): string => {
    const part = (type: string, content: string) => `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(content).toString("base64")}`;
    const parts = [...(text(m) === undefined ? [] : [part("text/plain", text(m)!)]), ...(m.html ? [part("text/html", m.html)] : [])];
    const head = Object.entries(headersOf(m)).map(([n, v]) => `${n}: ${v}`).join("\r\n");
    return parts.length === 1 ? `${head}\r\n${parts[0]}` : `${head}\r\nContent-Type: multipart/alternative; boundary="b"\r\n\r\n${parts.map((p) => `--b\r\n${p}\r\n`).join("")}--b--\r\n`;
  };
  const show = (m: Msg, format: string): Json => {
    const h = headersOf(m);
    if (format === "RAW") {
      if (m.files?.length) throw new Refused("INVALID_ARGUMENT");
      return { id: m.id, threadId: threadOf(m), raw: Buffer.from(mimeOf(m)).toString("base64url") };
    }
    const lists = { toRecipients: addressesOf(h.To), ccRecipients: addressesOf(h.Cc), bccRecipients: addressesOf(h.Bcc) };
    const at = m.date ?? defaults.date;
    return {
      id: m.id,
      threadId: threadOf(m),
      sender: addressesOf(h.From)[0],
      ...Object.fromEntries(Object.entries(lists).filter(([, v]) => v.length > 0)),
      date: new Date(at).toISOString().replace(/\.\d+Z$/, "Z"),
      ...(m.date === null ? {} : { internalDate: String(at) }),
      labelIds: m.labels ?? ["INBOX"],
      ...(format === "METADATA_ONLY" ? {} : { subject: h.Subject, snippet: (text(m) ?? "see below").slice(0, 60) }),
      ...(format === "FULL_CONTENT"
        ? {
            ...(text(m) ? { plaintextBody: text(m) } : {}),
            ...(m.html ? { htmlBody: m.html } : {}),
            attachments: (m.files ?? []).map((f, i) => ({ id: `a${i}`, filename: f.filename, mimeType: f.type, partId: String(i + 1) })),
          }
        : {}),
    };
  };

  // ── search ──────────────────────────────────────────────────────────────────────────────────────
  const sameAddress = (asked: string, written: string): boolean => {
    if (asked === written || asked === written.split("@")[1]) return true;
    if (!g.mcp.findsForms) return false;
    const base = (a: string) => {
      const [local = "", domain = ""] = a.split("@");
      return `${domain === "gmail.com" ? local.split("+")[0]!.replaceAll(".", "") : local.split("+")[0]}@${domain}`;
    };
    return base(asked) === base(written);
  };
  const matches = (m: Msg, term: string): boolean => {
    const h = headersOf(m);
    const [, op, value = ""] = /^([a-z0-9]+):"?([^"]*)"?$/.exec(term) ?? [];
    const at = m.date ?? defaults.date;
    if (g.mcp.indexed && !g.mcp.indexed(m, op ?? "phrase")) return false;
    const roles: Record<string, string> = { from: "From", to: "To", cc: "Cc", bcc: "Bcc", deliveredto: "Delivered-To", list: "List-Id" };
    if (op && roles[op]) return addressesOf(h[roles[op]!]).some((a) => sameAddress(value.toLowerCase(), a));
    if (op === "rfc822msgid") return h["Message-ID"] === `<${value}>`;
    if (op === "after") return at >= Date.parse(`${value.replaceAll("/", "-")}T00:00:00Z`);
    if (op === "before") return at < Date.parse(`${value.replaceAll("/", "-")}T00:00:00Z`);
    if (op === "in" || op === "is") return (m.labels ?? ["INBOX"]).includes(value.toUpperCase());
    if (op === "subject") return h.Subject.toLowerCase().includes(value.toLowerCase());
    if (op) return true;
    const word = term.replaceAll('"', "").toLowerCase();
    if (!term.startsWith('"')) return true;
    if (g.mcp.phraseInHeaders && Object.values(h).some((v) => addressesOf(String(v)).some((a) => sameAddress(word, a)))) return true;
    return `${text(m) ?? ""} ${m.html ?? ""}`.toLowerCase().includes(word);
  };
  const find = (q: string, mail: Msg[]) => {
    const any = [...q.matchAll(/\{([^}]*)\}/g)].map((x) => x[1]!.match(/[a-z0-9]+:"[^"]*"|"[^"]*"|\S+/g) ?? []);
    const all = q.replace(/\{[^}]*\}/g, " ").replace(/[()]/g, " ").match(/[a-z0-9]+:"[^"]*"|"[^"]*"|\S+/g) ?? [];
    return mail.filter((m) => all.every((t) => matches(m, t)) && any.every((group) => group.some((t) => matches(m, t))));
  };

  const drafts = () => g.drafts.map((d) => d.msg);
  const received = () => g.msgs.filter((m) => !drafts().includes(m));
  const visible = () => received().filter((m) => !g.mcp.heldBack?.includes(m.id));
  const draft = (d: { id: string; msg: Msg }, format: string) => ({ ...show(d.msg, format), id: d.id, messageId: d.msg.id });
  const written = (parent: Msg | undefined, old: Msg | undefined): Msg => {
    const n = String(g.requests.length).padStart(13, "9");
    const headers: Json = {
      From: `Me <${mailbox}>`,
      To: args.to.join(", "),
      // As Google documents: a field the update leaves out keeps its old value.
      ...(args.cc ? { Cc: args.cc.join(", ") } : old && headersOf(old).Cc ? { Cc: headersOf(old).Cc } : {}),
      Subject: args.subject,
      ...(parent && g.mcp.replyLink ? { "In-Reply-To": headersOf(parent)["Message-ID"], References: headersOf(parent)["Message-ID"] } : {}),
    };
    return {
      id: `n${n}`,
      thread: old ? threadOf(old) : parent ? threadOf(parent) : `t${n}`,
      date: defaults.date + 1000,
      payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
      // Google joins the answered message below the new text.
      body: `${args.body ?? ""}${parent ? `\n\n${text(parent) ?? ""}` : ""}`,
      html: `${args.htmlBody ?? ""}${parent ? `<blockquote>${text(parent) ?? ""}</blockquote>` : ""}`,
      files: (args.attachments ?? []).map((a: Json) => ({ filename: a.filename, type: a.mimeType, content: Buffer.from(a.content, "base64").toString() })),
    };
  };
  const tools: Record<string, () => Json> = {
    search_threads: () => {
      const hits = find(args.query ?? "", visible());
      const threads = [...new Set(hits.map(threadOf))].map((t) => ({
        id: t,
        ...(args.view === "THREAD_VIEW_IDS_ONLY" ? {} : { messages: hits.filter((m) => threadOf(m) === t).slice(0, 5).map((m) => show(m, "METADATA_ONLY")) }),
      }));
      const from = Number(args.pageToken ?? 0);
      const size = args.pageSize ?? 20;
      return threads.length ? { threads: threads.slice(from, from + size), ...(threads.length > from + size ? { nextPageToken: String(from + size) } : {}) } : {};
    },
    get_thread: () => {
      const all = received().filter((m) => threadOf(m) === args.threadId);
      const count = all.length + drafts().filter((m) => threadOf(m) === args.threadId).length;
      if (count === 0) throw new Refused("NOT_FOUND");
      return { id: args.threadId, messageCount: count, messages: visible().filter((m) => threadOf(m) === args.threadId).map((m) => show(m, args.messageFormat)) };
    },
    get_message: () => {
      const m = received().find((x) => x.id === args.messageId);
      if (!m) throw new Refused("NOT_FOUND");
      return show(m, args.messageFormat);
    },
    list_drafts: () => (g.drafts.length ? { drafts: g.drafts.map((d) => draft(d, "METADATA_ONLY")) } : {}),
    get_draft: () => {
      const d = g.drafts.find((x) => x.id === args.draftId);
      if (!d) throw new Refused("NOT_FOUND");
      return draft(d, args.messageFormat);
    },
    list_labels: () => ({ labels: [{ labelId: "Label_7", name: "Board Prep" }] }),
    create_draft: () => {
      const parent = received().find((m) => m.id === args.replyToMessageId);
      const msg = written(parent, undefined);
      g.drafts.push({ id: `r${msg.id.slice(1)}`, msg });
      return { id: `r${msg.id.slice(1)}`, threadId: threadOf(msg) };
    },
    update_draft: () => {
      const d = g.drafts.find((x) => x.id === args.draftId);
      if (!d) throw new Refused("NOT_FOUND");
      d.msg = written(undefined, d.msg);
      return { id: d.id, threadId: threadOf(d.msg) };
    },
  };

  let result: Json;
  try {
    if (!tools[tool]) throw new Refused("unknown tool");
    const answer = tools[tool]!();
    const changed = g.mcp.change?.(tool, args, answer, id) ?? answer;
    if (changed instanceof Response) return changed;
    result = { structuredContent: changed, content: [{ type: "text", text: JSON.stringify(changed) }] };
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    // Google's words can repeat the request, so the fake's do too.
    result = { isError: true, content: [{ type: "text", text: `${e.message}: ${JSON.stringify(args)}` }], ...(e.message === "NOT_FOUND" ? { _meta: { "google.com/error": { code: 404, status: "NOT_FOUND" } } } : {}) };
  }
  return Response.json({ jsonrpc: "2.0", id, result });
}

/** The minute's limit on a clock of its own: it counts as usual, and waiting takes no time. */
export function limitWithoutWaiting(): MinuteLimit {
  let now = 0;
  return new MinuteLimit(() => now, async (ms) => void (now += ms));
}
