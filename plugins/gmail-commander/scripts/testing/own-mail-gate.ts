/**
 * The gate of the live check: the mailbox may hold other mail, so every request passes this one place.
 *
 * Out: a request leaves only when it names an id this run created, or is a search that can find nothing but
 * this run's mail: the run's code, one of its Message-IDs, or `(anything) subject:<code>`. The part in
 * parentheses may hold none itself, so no OR can reach around the code. The rest is refused before it is sent.
 * Back: an answer that names any other id is dropped, unread by the caller, and ends the run.
 * After an end only the clean-up of this run's own ids still passes.
 *
 * It keeps this program honest; it is not a lock on the access token.
 */
import { GOOGLE_MCP_URL, parseReply } from "../gmail-cli/lib/google-mcp-client.ts";

export const REST_ROOT = "https://gmail.googleapis.com/";

export interface RunIds {
  code: string;
  /** Message-IDs this run uses, without angle brackets. */
  rfcIds: string[];
  messages: string[];
  threads: string[];
  drafts: string[];
}

/** Narrows any search to this run's mail; McpMailbox adds it as `(the query) <this>`. */
export const within = (run: RunIds): string => `subject:${run.code}`;

/** What the gate reports as it happens, so that a run that stops halfway still knows what it made. */
export type Created = { kind: "message" | "draft"; step: "asked" | "not-made" } | { kind: "message" | "draft"; step: "made"; id: string };

export class RunEnded extends Error {}
export const FOREIGN = "The run was ended: an answer named an id outside this run. Nothing from it was kept or shown.";
export const REFUSED = "The run was ended: a request outside this run was refused before it was sent.";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
interface Allowed {
  creates?: "message" | "draft";
  /** The thread a creation asked for; none for the first message of a new thread. */
  threadId?: string;
  cleanUp?: true;
  /** Set for MCP: the JSON-RPC id of the request. */
  rpcId?: number;
}

export class Gate {
  #ended = "";
  #address: boolean;
  /** The message behind each draft, as this run made it. A person who edits the draft gives it another. */
  readonly #behind = new Map<string, string>();
  readonly #ids: { messages: Set<string>; threads: Set<string>; drafts: Set<string> };

  constructor(
    private readonly run: RunIds,
    private readonly at: { root?: string; endpoint?: string } = {},
    /** False until the signed-in address was compared: until then only that question may be asked. */
    addressConfirmed = false,
    private readonly report: (c: Created) => void = () => {},
  ) {
    this.#address = addressConfirmed;
    this.#ids = { messages: new Set(run.messages), threads: new Set(run.threads), drafts: new Set(run.drafts) };
  }

  confirmAddress(): void {
    this.#address = true;
  }

  /** Ends the run from outside (Ctrl-C): nothing but the clean-up passes any more. */
  stop(): void {
    this.#ended ||= "The run was stopped by request.";
  }

  /** Throws when the run has ended: callers see only a refused request, so they ask this afterwards. */
  assertOpen(): void {
    if (this.#ended) throw new RunEnded(this.#ended);
  }

  snapshot(): RunIds {
    return { code: this.run.code, rfcIds: this.run.rfcIds, messages: [...this.#ids.messages], threads: [...this.#ids.threads], drafts: [...this.#ids.drafts] };
  }

  wrap(inner: typeof fetch): typeof fetch {
    const gated = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const allowed = this.#decide(input, init);
      if (allowed.creates) this.report({ kind: allowed.creates, step: "asked" });
      const res = await inner(input, { ...init, redirect: "error" });
      if (!res.ok) {
        // Google's own words about an error could quote mail; the status is enough.
        if (allowed.creates && res.status < 500) this.report({ kind: allowed.creates, step: "not-made" });
        return new Response("", { status: res.status });
      }
      const body = await res.text();
      // Gmail answers a lookup that finds nothing with 204 and no body (measured). It names no id, so nothing is judged.
      if (res.status === 204 && body === "" && !allowed.creates) {
        if (!allowed.cleanUp) this.assertOpen();
        return new Response(null, { status: 204 });
      }
      this.#examine(allowed, body, res.headers.get("content-type") ?? "");
      return new Response(body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
    };
    // A plain 403 instead of an exception: the Gmail client repeats a request that failed without an
    // answer, and after an end nothing may be tried again. The reason is kept for assertOpen().
    const quiet = async (input: string | URL | Request, init?: RequestInit) =>
      gated(input, init).catch((e: unknown) => {
        if (e instanceof RunEnded) return new Response("", { status: 403 });
        throw e;
      });
    return quiet as typeof fetch;
  }

  #end(why: string): never {
    this.#ended ||= why;
    throw new RunEnded(this.#ended);
  }

  // ── out ─────────────────────────────────────────────────────────────────────────────────────────

  #decide(input: string | URL | Request, init?: RequestInit): Allowed {
    if (input instanceof Request) return this.#end(REFUSED);
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (method !== "GET" && init?.body) {
      try {
        body = JSON.parse(init.body as string);
      } catch {
        return this.#end(REFUSED);
      }
    }
    const allowed = url.href === (this.at.endpoint ?? GOOGLE_MCP_URL) ? this.#mcp(method, body) : this.#rest(url, method, body);
    return allowed ?? this.#end(REFUSED);
  }

  #query(q: unknown): boolean {
    const end = `) ${within(this.run)}`;
    if (typeof q === "string" && q.startsWith("(") && q.endsWith(end)) {
      const inner = q.slice(1, -end.length);
      if (!/[()]/.test(inner) && inner.split('"').length % 2 === 1) return true; // no parenthesis and no open quote
    }
    return q === within(this.run) || (typeof q === "string" && q.startsWith("rfc822msgid:") && this.run.rfcIds.includes(q.slice("rfc822msgid:".length)));
  }

  #mcp(method: string, body: unknown): Allowed | undefined {
    if (this.#ended || !this.#address || method !== "POST" || !isObject(body) || body.method !== "tools/call" || !isObject(body.params)) return undefined;
    const a = body.params.arguments;
    if (!isObject(a)) return undefined;
    const own: Record<string, () => boolean> = {
      search_threads: () => this.#query(a.query),
      list_drafts: () => this.#query(a.query),
      get_thread: () => this.#ids.threads.has(String(a.threadId)),
      get_message: () => this.#ids.messages.has(String(a.messageId)),
      get_draft: () => this.#ids.drafts.has(String(a.draftId)),
      create_draft: () => this.#ids.messages.has(String(a.replyToMessageId)) && String(a.subject).includes(this.run.code),
    };
    const tool = String(body.params.name);
    if (!Object.hasOwn(own, tool) || !own[tool]!()) return undefined;
    return { rpcId: Number(body.id), ...(tool === "create_draft" ? { creates: "draft" as const } : {}) };
  }

  #rest(url: URL, method: string, body: unknown): Allowed | undefined {
    const root = `${this.at.root ?? REST_ROOT}gmail/v1/users/me/`;
    const [address] = url.href.split("?");
    if (!address!.startsWith(root)) return undefined;
    const [kind = "", id, action, more] = address!.slice(root.length).split("/");
    if (more !== undefined) return undefined;
    if (!this.#address) return method === "GET" && kind === "profile" && id === undefined ? {} : undefined;

    // Clean-up of this run's own mail: the only thing that still passes after an end.
    if (method === "POST" && kind === "messages" && action === "trash" && this.#ids.messages.has(id!)) return { cleanUp: true };
    if (method === "GET" && kind === "drafts" && action === undefined && this.#ids.drafts.has(id!)) return { cleanUp: true };
    if (this.#ended || action !== undefined) return undefined;

    if (method === "GET") {
      if (kind === "messages" && id === undefined) return url.searchParams.getAll("q").length === 1 && this.#query(url.searchParams.get("q")) ? {} : undefined;
      if (kind === "messages") return this.#ids.messages.has(id!) ? {} : undefined;
      if (kind === "threads") return this.#ids.threads.has(id ?? "") ? {} : undefined;
      return undefined;
    }
    if (method !== "POST" || id !== undefined || !isObject(body)) return undefined;
    const message = kind === "drafts" ? body.message : body;
    if (!isObject(message) || typeof message.raw !== "string") return undefined;
    const head = Buffer.from(message.raw, "base64url").toString("utf-8").split("\r\n\r\n")[0]!;
    const subject = /^Subject: (.*)$/m.exec(head)?.[1] ?? "";
    if (!subject.includes(this.run.code)) return undefined;
    const inOwnThread = this.#ids.threads.has(String(message.threadId));
    if (kind === "drafts") return inOwnThread ? { creates: "draft", threadId: String(message.threadId) } : undefined;
    const rfcId = /^Message-ID: <(.*)>\r?$/m.exec(head)?.[1] ?? "";
    if (kind !== "messages" || !this.run.rfcIds.includes(rfcId)) return undefined;
    if (message.threadId === undefined) return { creates: "message" };
    return inOwnThread ? { creates: "message", threadId: String(message.threadId) } : undefined;
  }

  // ── back ────────────────────────────────────────────────────────────────────────────────────────

  #examine(allowed: Allowed, body: string, contentType: string): void {
    const answers: unknown[] = [];
    try {
      if (allowed.rpcId === undefined) answers.push(JSON.parse(body));
      else {
        const result = parseReply(body, contentType, allowed.rpcId)?.result;
        if (isObject(result) && !result.isError) {
          if (isObject(result.structuredContent)) answers.push(result.structuredContent);
          for (const c of Array.isArray(result.content) ? result.content : []) answers.push(JSON.parse(String((c as Json).text)));
        } else if (allowed.creates) this.report({ kind: allowed.creates, step: "not-made" });
      }
    } catch {
      this.#end(FOREIGN); // an answer that cannot be read cannot be cleared
    }
    if (allowed.creates && answers.length) this.#learn(allowed.creates, allowed.threadId, answers[0]);
    for (const a of answers) this.#walk(a, allowed.cleanUp !== true);
    // Another request may have ended the run while this one was under way.
    if (!allowed.cleanUp) this.assertOpen();
  }

  /**
   * A creation answer is the one place where a new id is accepted. The first message of a new thread
   * gives the thread its id (ASSUMED, A9: seen in Gmail, not documented). Any other thread id could be
   * a conversation that was already there, so the run ends before that thread is asked for.
   */
  #learn(kind: "message" | "draft", asked: string | undefined, answer: unknown): void {
    const a = isObject(answer) ? answer : {};
    const threadId = String(a.threadId ?? (isObject(a.message) ? a.message.threadId : ""));
    if (typeof a.id !== "string" || !a.id) this.#end(FOREIGN);
    // The message or draft itself is this run's in any case, so clean-up has to know it.
    this.#ids[kind === "draft" ? "drafts" : "messages"].add(a.id);
    this.report({ kind, step: "made", id: a.id });
    const right = asked !== undefined ? threadId === asked : kind === "draft" ? this.#ids.threads.has(threadId) : threadId === a.id;
    if (!right) this.#end(FOREIGN);
    this.#ids.threads.add(threadId);
  }

  /** `learning`: while the run goes on. The clean-up takes no new id: what it does not know, a person made. */
  #walk(v: unknown, learning: boolean): void {
    if (Array.isArray(v)) {
      for (const x of v) this.#walk(x, learning);
      return;
    }
    if (!isObject(v)) return;
    // The message behind this run's own draft gets its id from Gmail; it is known only from the first answer about the draft.
    if (typeof v.id === "string" && this.#ids.drafts.has(v.id)) {
      const inner = isObject(v.message) ? v.message : { id: v.messageId, threadId: v.threadId };
      if (typeof inner.id === "string" && this.#ids.threads.has(String(inner.threadId)) && learning && !this.#behind.has(v.id)) {
        this.#behind.set(v.id, inner.id);
        this.#ids.messages.add(inner.id);
      }
    }
    for (const list of ["messages", "threads", "drafts"]) {
      if (Array.isArray(v[list]) && v[list].some((x) => !isObject(x) || typeof x.id !== "string")) this.#end(FOREIGN);
    }
    for (const [key, value] of Object.entries(v)) {
      if (["id", "messageId", "threadId", "draftId", "originalMessageId"].includes(key)) {
        const id = String(value);
        if (!this.#ids.messages.has(id) && !this.#ids.threads.has(id) && !this.#ids.drafts.has(id)) this.#end(FOREIGN);
      } else if (key !== "attachments") this.#walk(value, learning); // attachment ids are not message ids
    }
  }
}
