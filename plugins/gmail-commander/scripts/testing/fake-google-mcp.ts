/**
 * Google's Gmail MCP server, as far as the plugin calls it, over the same made-up mail as fake-gmail.ts.
 *
 * SHAPES. From Google's published schemas and seen in the live run with made-up mail (2026-12-28): the two
 * headers a call must carry, the answer in `structuredContent`, RAW as the whole message in base64url, RAW
 * refused for mail with files, drafts left out of get_thread but counted in messageCount, an empty object for
 * no result, and a reply draft that lands in the right thread without a reply link that could be read back.
 * Also from live runs: a search names up to five messages of the whole conversation and its messageCount, drafts
 * counted; Message-IDs can be joined with OR, and in braces find nothing.
 * A search is only as good here as the route needs it: Message-IDs, labels, and everything else matches.
 */
import { MinuteLimit } from "../gmail-cli/lib/google-mcp-client.ts";
import { labelIdsOf, type FakeGmail, type Msg } from "./fake-gmail.ts";

type Json = Record<string, any>;
class Refused extends Error {}

const addressesOf = (v = "") => (v.match(/"(?:[^"\\]|\\.)*"@[^\s<>,;"]+|[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((a) => a.toLowerCase());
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
          Date: new Date(m.date ?? defaults.date).toUTCString(),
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
      ...labelIdsOf(m, g.drafts),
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
  const matches = (m: Msg, term: string): boolean => {
    const [, op, value = ""] = /^([a-z0-9]+):"?([^"]*)"?$/.exec(term) ?? [];
    if (g.mcp.indexed && !g.mcp.indexed(m)) return false;
    if (op === "rfc822msgid") return headersOf(m)["Message-ID"] === `<${value}>`;
    return op === "in" || op === "is" ? (m.labels ?? ["INBOX"]).includes(value.toUpperCase()) : true;
  };
  /** `from:a`, `to:a`, `cc:a`, `bcc:a` or a phrase in quotes, in one message. Gmail compares without regard to capitals. */
  const holds = (m: Msg, term: string): boolean => {
    const h = headersOf(m);
    const [, op, value = ""] = /^(from|to|cc|bcc):(.+)$/.exec(term) ?? [];
    if (op) return addressesOf(h[{ from: "From", to: "To", cc: "Cc", bcc: "Bcc" }[op]!]).includes(value.toLowerCase());
    return `${Object.values(h).join(" ")} ${text(m) ?? ""} ${m.html ?? ""}`.toLowerCase().includes(term.replaceAll('"', "").toLowerCase());
  };
  const find = (q: string, mail: Msg[]) => {
    // Two groups in brackets, both of which one message has to match.
    const [, one, two] = /^\((from:[^()]+)\) \((from:[^()]+)\)$/.exec(q) ?? [];
    if (one && two) return mail.filter((m) => [one, two].every((group) => group.split(" OR ").some((t) => holds(m, t))));
    if (/^rfc822msgid:\S+( OR rfc822msgid:\S+)+$/.test(q)) return mail.filter((m) => q.split(" OR ").some((t) => matches(m, t)));
    if (q.includes("rfc822msgid:") && /[{}]/.test(q)) return []; // seen live on 2026-12-28
    const any = [...q.matchAll(/\{([^}]*)\}/g)].map((x) => x[1]!.match(/[a-z0-9]+:"[^"]*"|"[^"]*"|\S+/g) ?? []);
    const all = q.replace(/\{[^}]*\}/g, " ").replace(/[()]/g, " ").match(/[a-z0-9]+:"[^"]*"|"[^"]*"|\S+/g) ?? [];
    return mail.filter((m) => all.every((t) => matches(m, t)) && any.every((group) => group.some((t) => matches(m, t))));
  };

  const drafts = () => g.drafts.map((d) => d.msg);
  const received = () => g.msgs.filter((m) => !drafts().includes(m));
  /** Google counts drafts although it leaves them out. */
  const count = (t: string) => [...received(), ...drafts()].filter((m) => threadOf(m) === t).length;
  const visible = () => received().filter((m) => !g.mcp.heldBack?.includes(m.id));
  // Google's schema of a draft has no internalDate and no list of its files, and its list of drafts names no labels.
  const draft = (d: { id: string; msg: Msg }, format: string) => {
    const { internalDate: _date, attachments: _files, ...shown } = show(d.msg, format);
    return { ...shown, id: d.id, messageId: d.msg.id };
  };
  const written = (parent: Msg | undefined): Msg => {
    const n = String(g.requests.length).padStart(13, "9");
    const headers: Json = {
      From: `Me <${mailbox}>`,
      To: args.to.join(", "),
      ...(args.cc ? { Cc: args.cc.join(", ") } : {}),
      Subject: args.subject,
      ...(parent && g.mcp.replyLink ? { "In-Reply-To": headersOf(parent)["Message-ID"], References: headersOf(parent)["Message-ID"] } : {}),
    };
    return {
      id: `n${n}`,
      thread: parent ? threadOf(parent) : `t${n}`,
      date: defaults.date + 1000,
      payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
      // Google joins the answered message below the new text.
      body: `${args.body ?? ""}${parent ? `\n\n${text(parent) ?? ""}` : ""}`,
      html: `${args.htmlBody ?? ""}${parent ? `<blockquote>${text(parent) ?? ""}</blockquote>` : ""}`,
      files: (args.attachments ?? []).map((a: Json) => ({ filename: a.filename, type: a.mimeType, content: Buffer.from(a.content, "base64").toString() })),
    };
  };
  const search = (): Json => {
    const hits = find(args.query ?? "", visible());
    const threads = [...new Set(hits.map(threadOf))].map((t) => ({
      id: t,
      ...(args.view === "THREAD_VIEW_IDS_ONLY" ? {} : { messageCount: count(t), messages: visible().filter((m) => threadOf(m) === t).slice(0, 5).map((m) => show(m, args.view === "THREAD_VIEW_MINIMAL" ? "MINIMAL" : "METADATA_ONLY")) }),
    }));
    const from = Number(args.pageToken ?? 0);
    const size = args.pageSize ?? 20;
    return threads.length ? { threads: threads.slice(from, from + size), ...(threads.length > from + size ? { nextPageToken: String(from + size) } : {}) } : {};
  };
  const tools: Record<string, () => Json> = {
    search_threads: () => {
      const now = { msgs: g.msgs, drafts: g.drafts };
      Object.assign(g, g.mcp.searchSees ?? now);
      try {
        return search();
      } finally {
        Object.assign(g, now);
      }
    },
    get_thread: () => {
      if (count(args.threadId) === 0) throw new Refused("NOT_FOUND");
      return { id: args.threadId, messageCount: count(args.threadId), messages: visible().filter((m) => threadOf(m) === args.threadId).map((m) => show(m, args.messageFormat)) };
    },
    get_message: () => {
      const m = received().find((x) => x.id === args.messageId);
      if (!m) throw new Refused("NOT_FOUND");
      return show(m, args.messageFormat);
    },
    list_drafts: () => (g.drafts.length ? { drafts: g.drafts.map((d) => (({ labelIds: _labels, ...listed }) => listed)(draft(d, "METADATA_ONLY") as Json)) } : {}),
    get_draft: () => {
      const d = g.drafts.find((x) => x.id === args.draftId);
      if (!d) throw new Refused("NOT_FOUND");
      return draft(d, args.messageFormat);
    },
    list_labels: () => ({ labels: g.labels.map(({ id: labelId, name }) => ({ labelId, name })) }),
    create_draft: () => {
      const parent = received().find((m) => m.id === args.replyToMessageId);
      const msg = written(parent);
      g.drafts.push({ id: `r${msg.id.slice(1)}`, msg });
      return { id: `r${msg.id.slice(1)}`, threadId: threadOf(msg) };
    },
  };

  let result: Json;
  try {
    if (!tools[tool]) throw new Refused("unknown tool");
    const answer = tools[tool]!();
    const changed = g.mcp.change?.(tool, args, answer, id, params) ?? answer;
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
