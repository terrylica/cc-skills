/**
 * A fake Gmail on localhost for the tests: made-up messages, drafts that can be made and deleted, and
 * answers that fail or change on request. It answers 204 without content where Gmail does.
 */

import { answerMcp } from "./fake-google-mcp.ts";

export interface Msg {
  id: string;
  thread?: string;
  from?: string;
  to?: string;
  subject?: string;
  /** internalDate in ms; `null` leaves it out. */
  date?: number | null;
  body?: string;
  /** An HTML-only message, with a snippet that shows nothing. */
  html?: string;
  refs?: string;
  cc?: string;
  /** Mail with files: Google's MCP server refuses its raw form. */
  files?: Array<{ filename: string; type: string; content: string }>;
  /** Further headers, such as Delivered-To. */
  more?: Record<string, string>;
  /** Label ids, INBOX when not set, and for a draft DRAFT beside them; `null`: Gmail leaves the list out. */
  labels?: string[] | null;
  /** Instead of the payload made from `body` or `html`; its headers are added when it has none. */
  payload?: Record<string, unknown>;
}

export interface Failing {
  /** Which requests fail: a reply-link lookup, a thread fetched in this format, a single message, ... */
  on: "links" | "metadata" | "minimal" | "full" | "message" | "attachment" | "POST" | "DELETE";
  status: number;
  /** How many of them fail; the rest are answered. */
  times?: number;
  headers?: Record<string, string>;
  /** The body of the answer; a string is sent as it is. */
  body?: unknown;
}

type Json = Record<string, any>;

/** Turn a MIME message into the payload Gmail would return for it. */
function mimePayload(raw: string): Json {
  const cut = raw.indexOf("\r\n\r\n");
  const headers = raw
    .slice(0, cut)
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")
    .map((l) => ({ name: l.slice(0, l.indexOf(":")), value: l.slice(l.indexOf(":") + 1).trim() }));
  const header = (n: string) => headers.find((h) => h.name.toLowerCase() === n)?.value ?? "";
  const body = raw.slice(cut + 4);
  const type = header("content-type");
  const mimeType = type.split(";")[0]!.trim() || "text/plain";
  const boundary = type.match(/boundary="?([^";]+)/)?.[1];
  if (boundary) {
    const parts = body.split(`--${boundary}`).slice(1, -1).map((p) => mimePayload(p.replace(/^\r\n/, "").replace(/\r\n$/, "")));
    return { mimeType, headers, parts, body: { size: 0 } };
  }
  const bytes = header("content-transfer-encoding").toLowerCase() === "base64" ? Buffer.from(body, "base64") : Buffer.from(body);
  return { mimeType, headers, body: { size: bytes.length, data: bytes.toString("base64url") } };
}

/** What a test can change about the fake's MCP side; see fake-google-mcp.ts. */
export interface McpBehaviour {
  /** Change a tool's answer, or answer with a Response of its own. */
  change?: (tool: string, args: Record<string, any>, result: Record<string, any>, id: number, params: Record<string, any>) => unknown;
  /** Ids of messages Google holds back: counted, not returned. */
  heldBack?: string[];
  /** What the search still knows, when it lags behind. */
  searchSees?: { msgs: Msg[]; drafts: FakeGmail["drafts"] };
  /** Whether the search knows a message; new mail may not be known yet. */
  indexed?: (m: Msg) => boolean;
  /** A reply draft names the message it answers. The live run could not confirm that it does. */
  replyLink?: boolean;
  /** The mailbox's own address, which every draft is made from. */
  mailbox?: string;
}

const MAILBOX_LABELS: Array<{ id: string; name: string }> = [{ id: "Label_7", name: "Board Prep" }];

/** The label ids that Gmail gives for a message; none at all is a list left out. */
export function labelIdsOf(m: Msg, drafts: Array<{ msg: Msg }>): { labelIds?: string[] } {
  if (m.labels === null) return {};
  const ids = [...(m.labels ?? ["INBOX"]), ...(drafts.some((d) => d.msg === m) ? ["DRAFT"] : [])];
  return ids.length > 0 ? { labelIds: ids } : {};
}

const none = () => new Response(null, { status: 204 });

export type FakeGmail = ReturnType<typeof startFakeGmail>;

export function startFakeGmail(defaults: { subject: string; date: number }) {
  const g = {
    base: "",
    msgs: [] as Msg[],
    drafts: [] as Array<{ id: string; msg: Msg }>,
    /** Attachment contents by id. */
    files: {} as Record<string, string>,
    /** The labels of the mailbox. */
    labels: MAILBOX_LABELS,
    /** The addresses this mailbox can send from, the default one first. Gmail puts that one in place of any other. */
    sendAs: ["me@example.net"],
    failing: undefined as Failing | undefined,
    /** Change an answer before it is sent; `what` as in Failing, or the path. Nothing returned: as it is; a string or a Response is sent as such. */
    change: undefined as ((what: string, answer: Json, url: URL) => unknown) | undefined,
    mcp: {} as McpBehaviour,
    atOnce: Number.POSITIVE_INFINITY,
    failures: 0,
    running: 0,
    peak: 0,
    requests: [] as string[],
    /** Forget what was asked, keep the mail. */
    forget() {
      g.failures = g.running = g.peak = 0;
      g.requests = [];
    },
    /** Back to an empty mailbox that answers everything. */
    reset() {
      Object.assign(g, { msgs: [], drafts: [], files: {}, labels: MAILBOX_LABELS, sendAs: ["me@example.net"], failing: undefined, change: undefined, mcp: {}, atOnce: Number.POSITIVE_INFINITY });
      g.forget();
    },
    /** One call to Google's MCP server without the network between, for tests with thousands of calls. */
    askMcp: (init?: RequestInit): Promise<Response> => answerMcp(g, defaults, new Request("http://localhost/mcp/v1", init)),
    stop: () => server.stop(true),
  };

  /** `named`: the headers a request asks for; Gmail sends no other then. */
  const shape = (m: Msg, format: string, fields: string | null = null, named: string[] = []): Json => {
    const text = m.html ?? m.body ?? defaults.subject;
    const every = (m.payload?.headers as Json[] | undefined) ?? [
      { name: "From", value: m.from ?? "Ann <ann@example.net>" },
      { name: "To", value: m.to ?? "me@example.net" },
      { name: "Subject", value: m.subject ?? defaults.subject },
      { name: "Message-ID", value: `<${m.id}@mail.example.net>` },
      ...(m.refs ? [{ name: "References", value: m.refs }] : []),
      ...(m.cc ? [{ name: "Cc", value: m.cc }] : []),
      ...Object.entries(m.more ?? {}).map(([name, value]) => ({ name, value })),
    ];
    const wanted = new Set(named.map((n) => n.toLowerCase()));
    const headers = format === "metadata" && wanted.size > 0 ? every.filter((h) => wanted.has(h.name.toLowerCase())) : every;
    const content = m.payload ?? { mimeType: m.html ? "text/html" : "text/plain", body: { size: Buffer.byteLength(text), data: Buffer.from(text).toString("base64url") } };
    return {
      id: m.id,
      threadId: m.thread ?? "t",
      // Only for a request that asks for them, as Gmail does.
      ...(!fields || /\blabelIds\b/.test(fields) ? labelIdsOf(m, g.drafts) : {}),
      ...(m.date === null ? {} : { internalDate: String(m.date ?? defaults.date) }),
      snippet: m.html || m.payload ? "see below" : text.slice(0, 60),
      payload: format === "full" ? { ...content, headers } : { headers },
    };
  };
  const all = () => [...g.msgs, ...g.drafts.map((d) => d.msg).filter((m) => !g.msgs.includes(m))];

  const answer = async (req: Request, kind: string, id: string | undefined, rest: string[], format: string, rfc: string | undefined, query: URLSearchParams): Promise<Json | null> => {
    if (req.method === "POST") {
      const message = ((await req.json()) as Json).message;
      const n = `${g.requests.length}`.padStart(13, "9");
      const msg: Msg = { id: `n${n}`, thread: message.threadId ?? `t${n}`, date: defaults.date + 1000, payload: mimePayload(Buffer.from(message.raw, "base64url").toString("utf-8")) };
      g.drafts.push({ id: `r${n}`, msg });
      return { id: `r${n}`, message: { id: msg.id, threadId: msg.thread } };
    }
    const fields = query.get("fields");
    const named = query.getAll("metadataHeaders");
    if (kind === "profile") return { emailAddress: g.sendAs[0] };
    if (kind === "settings") return { sendAs: g.sendAs.map((sendAsEmail, i) => ({ sendAsEmail, isPrimary: i === 0, isDefault: i === 0, verificationStatus: "accepted" })) };
    if (kind === "labels") return { labels: g.labels };
    if (kind === "drafts") {
      const drafts = g.drafts.map((d) => ({ id: d.id, message: { id: d.msg.id, threadId: d.msg.thread ?? "t" } }));
      if (!id) return { drafts };
      const d = g.drafts.find((x) => x.id === id);
      return d ? { id, message: shape(d.msg, format, null, named) } : null;
    }
    if (kind === "threads") return { messages: all().filter((m) => (m.thread ?? "t") === id).map((m) => shape(m, format, fields, named)) };
    if (kind === "messages" && !id) return { messages: g.msgs.filter((m) => (!rfc || m.id === rfc) && (query.get("labelIds") !== "SENT" || m.labels?.includes("SENT"))).map((m) => ({ id: m.id, threadId: m.thread ?? "t" })) };
    if (rest[0] === "attachments") return { data: Buffer.from(g.files[rest[1]!] ?? "").toString("base64url") };
    const m = all().find((x) => x.id === id);
    return m ? shape(m, format, fields, named) : null;
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/mcp/v1") return answerMcp(g, defaults, req);
      const path = url.pathname.split("/me/")[1] ?? "";
      const [kind = "", id, ...rest] = path.split("/");
      const format = url.searchParams.get("format") ?? "full";
      const rfc = url.searchParams.get("q")?.match(/^rfc822msgid:(.+)@/)?.[1];
      const get = rfc ? "links" : kind === "threads" ? format : rest[0] === "attachments" ? "attachment" : kind === "messages" && id ? "message" : path;
      const what = req.method === "GET" ? get : req.method;
      g.requests.push(req.method === "GET" ? get : `${req.method} ${path}`);
      g.peak = Math.max(g.peak, ++g.running);
      try {
        const f = g.failing;
        if (g.running > g.atOnce || (f?.on === what && g.failures < (f.times ?? Infinity))) {
          g.failures++;
          const status = f?.status ?? 429;
          if (status === 204) return none();
          // Gmail's own answers can repeat the query, so the fake's do too.
          const body = f?.body ?? { error: { code: status, message: `no: ${defaults.subject} ${decodeURIComponent(url.href)}` } };
          return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...f?.headers } });
        }
        await Bun.sleep(5);
        if (req.method === "DELETE") {
          g.drafts = g.drafts.filter((d) => d.id !== id);
          return none();
        }
        const plain = await answer(req, kind, id, rest, format, rfc, url.searchParams);
        if (!plain) return Response.json({ error: { code: 404, message: "Not Found" } }, { status: 404 });
        const sent = g.change?.(what, plain, url) ?? plain;
        if (sent instanceof Response) return sent;
        // As Gmail does: a lookup that finds nothing has no content at all, not an empty list.
        if (rfc && sent === plain && plain.messages.length === 0) return none();
        return typeof sent === "string" ? new Response(sent, { headers: { "content-type": "application/json" } }) : Response.json(sent);
      } finally {
        g.running--;
      }
    },
  });
  g.base = `http://localhost:${server.port}`;
  return g;
}
