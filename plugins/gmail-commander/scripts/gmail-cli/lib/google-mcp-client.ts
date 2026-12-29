/**
 * One tool call to Google's Gmail MCP server: a stateless HTTPS POST, counted against Google's limits.
 *
 * - The token comes from the plugin's sign-in code through a function, goes only to Google's address,
 *   and is never written, printed or put in an error. Google's own words are not passed on either:
 *   they could repeat a query or mail.
 * - Only the tools below can be called, so this client cannot send, delete or relabel mail.
 * - Limits (https://developers.google.com/workspace/gmail/api/reference/quota, read 2026-12-28): 5,000
 *   requests a day per Cloud project (more on the paid tier, see route.ts), some tools counting as 10, and 15,000 cost units a minute per user.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApprovalNeededError, GmailHttpError, IncompleteAnswerError, RunStoppedError } from "./private-addresses.ts";
import { DAY_LIMIT } from "./route.ts";

export const GOOGLE_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
const PROTOCOL = "2026-07-28";

/** What each tool counts as: requests toward the day's limit, cost units toward the minute's. */
export const TOOLS = {
  search_threads: { day: 10, minute: 700 },
  list_drafts: { day: 10, minute: 600 },
  get_thread: { day: 1, minute: 110 },
  get_message: { day: 1, minute: 60 },
  get_draft: { day: 1, minute: 45 },
  list_labels: { day: 1, minute: 1 },
  create_draft: { day: 1, minute: 10 },
} as const;
export type Tool = keyof typeof TOOLS;

/** A run stops here, so that Google never has to refuse: 2 % below the limit, 4,900 of 5,000. */
export const dayStop = (limit = DAY_LIMIT) => Math.floor(limit * 0.98);
const MINUTE_LIMIT = 13_000;
const AT_ONCE = 8;

/** The tool itself refused (`isError`), with Google's status word when it gave one. */
export class ToolRefusedError extends Error {
  constructor(readonly tool: Tool, readonly reason: string) {
    super(`Google's Gmail connection refused ${tool}${reason ? ` (${reason})` : ""}`);
    this.name = "ToolRefusedError";
  }
}

/** A call that needs a person's approval, from a client that did not say it can ask for one (mcp-elicitation guide). */
const NEEDS_APPROVAL = -32021;
/** What Google says by default when an administrator blocks a call; the structured reason can be missing. */
const ADMIN_BLOCK = "Your administrator has blocked third-party agents";

/** The status words that Google's API errors have (google.rpc.Code). Any other word is Google's own text and is not repeated. */
const STATUS_WORDS = new Set(["CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS", "PERMISSION_DENIED", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS"]);
const statusWord = (v: unknown): string => (v === undefined || v === "" ? "" : typeof v === "string" && STATUS_WORDS.has(v) ? v : "unknown");

/** So many times in a row Google may ask about one call. */
const MAX_ROUNDS = 3;

export interface Choice {
  value: string;
  label: string;
}
/** Google's question to a person, in its own words. */
export interface Question {
  tool: Tool;
  message: string;
  title: string;
  choices: Choice[];
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** The one question in an answer that waits for a person, and the names under which the choice goes back. Any other form is not guessed at. */
function questionIn(tool: Tool, result: Json): { q: Question; request: string; field: string } {
  const requests = Object.entries(isObject(result.inputRequests) ? result.inputRequests : {});
  const [request, asked] = requests[0] ?? [];
  const params = isObject(asked) && asked.method === "elicitation/create" && isObject(asked.params) ? asked.params : {};
  const schema = isObject(params.requestedSchema) && isObject(params.requestedSchema.properties) ? params.requestedSchema.properties : {};
  const [field, form] = Object.entries(schema)[0] ?? [];
  const values = isObject(form) && Array.isArray(form.enum) ? (form.enum as unknown[]) : [];
  const names = isObject(form) && Array.isArray(form.enumNames) ? (form.enumNames as unknown[]) : [];
  if (requests.length !== 1 || params.mode !== "form" || Object.keys(schema).length !== 1 || !request || !field || !isObject(form) || values.length === 0 || !values.every((v) => typeof v === "string" && v !== "")) {
    throw new Error("Google asked in a form that this tool does not know. Nothing was answered.");
  }
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  // A choice without a name of its own is shown by its value.
  return { q: { tool, message: text(params.message), title: text(form.title), choices: values.map((v, i) => ({ value: v as string, label: text(names[i]) || (v as string) })) }, request, field };
}

/** The JSON-RPC reply in a plain JSON body or in server-sent events; Google documents both. */
export function parseReply(text: string, contentType: string, id: number): Json | undefined {
  const bodies = contentType.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((e) => e.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n"))
    : [text];
  for (const body of bodies) {
    try {
      const v: unknown = JSON.parse(body);
      if (isObject(v) && v.id === id) return v;
    } catch {
      // Not this event; no reply at all is reported by the caller.
    }
  }
  return undefined;
}

/**
 * The day's count for one account, shared by every program on this computer: a file that grows by one
 * byte per counted request, so programs running at the same time never lose each other's count. Google's
 * day starts at midnight Pacific time.
 */
export class DayCount {
  readonly #name: string;
  constructor(
    account: string,
    private readonly now: () => Date = () => new Date(),
    private readonly dir = join(homedir(), ".claude", "tools", "gmail-mcp-usage"),
    /** What Google allows the project of this account; it must serve no other account, because this count does not see that. */
    private readonly limit = DAY_LIMIT,
  ) {
    this.#name = `${encodeURIComponent(account)}.`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The counts of earlier days, of exactly this account: home.1 is another one.
    for (const old of readdirSync(dir)) {
      const day = old.startsWith(this.#name) ? old.slice(this.#name.length) : "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < this.#day()) rmSync(join(dir, old), { force: true });
    }
  }
  #day(): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(this.now());
  }
  /** Named by the day of this very moment, so a run over midnight counts for both days. */
  get #file(): string {
    return join(this.dir, this.#name + this.#day());
  }
  get used(): number {
    return statSync(this.#file, { throwIfNoEntry: false })?.size ?? 0;
  }
  /** Counts first and looks afterwards, so of two programs at the same moment at least one sees both. */
  add(units: number): void {
    appendFileSync(this.#file, ".".repeat(units), { mode: 0o600 });
    if (this.used > dayStop(this.limit)) {
      throw new RunStoppedError(
        `Stopped: this account has used ${dayStop(this.limit).toLocaleString("en-US")} of the ${this.limit.toLocaleString("en-US")} requests Google allows its Gmail MCP connection per day. The count starts again at midnight Pacific time.`,
      );
    }
  }
}

/** Keeps a run under the minute's limit by waiting. */
export class MinuteLimit {
  #spent: Array<{ at: number; cost: number }> = [];
  #turn: Promise<void> = Promise.resolve();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}
  /** Resolves when `cost` fits into the last 60 seconds; callers are served in order. */
  spend(cost: number): Promise<void> {
    const mine = this.#turn.then(async () => {
      for (;;) {
        this.#spent = this.#spent.filter((s) => s.at > this.now() - 60_000);
        if (this.#spent.reduce((n, s) => n + s.cost, cost) <= MINUTE_LIMIT) break;
        const wait = this.#spent[0]!.at + 60_001 - this.now();
        if (wait > 2000) console.error(`Waiting ${Math.ceil(wait / 1000)} s for Google's per-minute limit...`);
        await this.sleep(wait);
      }
      this.#spent.push({ at: this.now(), cost });
    });
    this.#turn = mine;
    return mine;
  }
}

export interface McpOptions {
  token: () => Promise<string>;
  day: Pick<DayCount, "add">;
  minute?: MinuteLimit;
  /**
   * Shows Google's question to a person and gives back the value they chose; undefined: none. ONLY the set-up run has it
   * (approval.ts). Without it Google is told that nobody can be asked, and refuses the call.
   */
  ask?: (q: Question) => Promise<string | undefined>;
  /** Told what Google sends beside an answer, for the set-up run. */
  meta?: (meta: unknown) => void;
  /** For the tests. */
  fetch?: typeof fetch;
}

export class McpClient {
  #id = 0;
  #running = 0;
  /** Whether Google withheld an answer of this run for want of an approval. */
  approvalNeeded = false;
  readonly #waiting: Array<() => void> = [];
  readonly #o: McpOptions & Required<Pick<McpOptions, "minute" | "fetch">>;
  constructor(options: McpOptions) {
    this.#o = { minute: new MinuteLimit(), fetch: ((...a) => fetch(...a)) as typeof fetch, ...options };
  }

  async call(tool: Tool, args: Json): Promise<Json> {
    if (this.#running >= AT_ONCE) await new Promise<void>((r) => this.#waiting.push(r));
    else this.#running++;
    try {
      let answered: Json = {};
      for (let round = 0; ; round++) {
        await this.#o.minute.spend(TOOLS[tool].minute);
        this.#o.day.add(TOOLS[tool].day);
        const result = await this.#send(tool, args, answered);
        if (result.resultType !== "input_required") return contentOf(result);
        if (!this.#o.ask || round === MAX_ROUNDS) throw this.#needsApproval();
        const { q, request, field } = questionIn(tool, result);
        const value = await this.#o.ask(q);
        // The same call again, with the answer and what Google wants back unchanged.
        answered = { ...(result.requestState === undefined ? {} : { requestState: result.requestState }), inputResponses: { [request]: value === undefined ? { action: "cancel" } : { action: "accept", content: { [field]: value } } } };
      }
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }

  #needsApproval(byAdmin = false): ApprovalNeededError {
    this.approvalNeeded = true;
    return new ApprovalNeededError(byAdmin);
  }
  /** One request; its result as Google sent it, which can be a question. */
  async #send(tool: Tool, args: Json, answered: Json): Promise<Json> {
    const id = ++this.#id;
    const res = await this.#o.fetch(GOOGLE_MCP_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: {
        authorization: `Bearer ${await this.#o.token()}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        // Without these two the server answers 400 "Header mismatch" (measured 2026-12-28).
        "mcp-method": "tools/call",
        "mcp-name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          ...answered,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "gmail-commander", version: "1" },
            // Without a person no approval form: a call that needs a yes fails instead of waiting for it.
            "io.modelcontextprotocol/clientCapabilities": this.#o.ask ? { elicitation: { form: {} } } : {},
          },
        },
      }),
    });
    const text = await res.text();
    const reply = parseReply(text, res.headers.get("content-type") ?? "", id);
    if (isObject(reply?.error) && reply.error.code === NEEDS_APPROVAL) throw this.#needsApproval();
    if (!res.ok) {
      const why = res.status === 401 ? "the sign-in was refused; it must come from an OAuth client marked for an AI-powered agent" : res.status === 429 ? "too many requests" : "refused";
      throw new GmailHttpError(`Google's Gmail connection answered HTTP ${res.status} to ${tool}: ${why}`, res.status, res.headers.get("retry-after"));
    }
    if (!reply) throw new IncompleteAnswerError();
    if (reply.error !== undefined) throw new ToolRefusedError(tool, "protocol error");
    const result = reply.result;
    if (!isObject(result)) throw new IncompleteAnswerError();
    this.#o.meta?.(result._meta);
    const error = errorIn(result);
    if (error) throw this.#refusal(tool, error.is, [result.content, result.structuredContent]);
    return result;
  }
  /** What a refused call throws. Of Google's own words only the known ones are kept. */
  #refusal(tool: Tool, error: unknown, said: unknown): Error {
    const { code, status, details } = isObject(error) ? error : {};
    if (JSON.stringify(details ?? "").includes('"AdminPolicyBlock"') || JSON.stringify(said ?? "").includes(ADMIN_BLOCK)) return this.#needsApproval(true);
    if (code === 404 || code === 429 || (Number.isInteger(code) && (code as number) >= 500 && (code as number) < 600)) return new GmailHttpError(`Google's Gmail connection answered ${code} to ${tool}`, code as number);
    return new ToolRefusedError(tool, statusWord(status));
  }
}

/** The value of the first entry whose name speaks of an error: `error`, `errors`, `isError: true`. */
const errorEntry = (v: unknown): { is: unknown } | undefined => {
  const found = isObject(v) ? Object.entries(v).find(([name, x]) => /error/i.test(name) && !!x && !(Array.isArray(x) && x.length === 0)) : undefined;
  return found && { is: found[1] };
};
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
/** Words of a refusal. Looked for only beside an answer that is empty, so never in mail. */
const REFUSAL = /\b(?:errors?|denied|refused|forbidden|blocked|failed|failure|unauthori[sz]ed|not (?:allowed|permitted|authori[sz]ed))\b/i;

/**
 * The error in a result, wherever it stands; any sign of one wins over an answer beside it, because read as an answer it
 * would be an empty one. Only the outermost names are looked at: what mail says is no sign.
 */
function errorIn(result: Json): { is: unknown } | undefined {
  const meta = isObject(result._meta) ? result._meta["google.com/error"] : undefined;
  if (meta !== undefined) return { is: meta };
  const texts = (Array.isArray(result.content) ? (result.content as unknown[]) : []).flatMap((c) => (isObject(c) && typeof c.text === "string" ? [c.text] : []));
  // The one that says most comes first: `isError: true` alone has no code.
  const found = [errorEntry(result.structuredContent), ...texts.map((t) => errorEntry(parsed(t))), errorEntry(result)].filter((e) => e !== undefined);
  if (found.length > 0) return found.find((e) => isObject(e.is)) ?? found[0];
  if (typeof result.resultType === "string" && /error/i.test(result.resultType)) return { is: undefined };
  const empty = isObject(result.structuredContent) && Object.keys(result.structuredContent).length === 0;
  return empty && texts.some((t) => parsed(t) === undefined && REFUSAL.test(t)) ? { is: undefined } : undefined;
}

/** What a tool answered. */
function contentOf(result: Json): Json {
  if (isObject(result.structuredContent)) return result.structuredContent;
  // The same answer as one block of JSON text.
  const [block, ...more] = Array.isArray(result.content) ? (result.content as unknown[]) : [];
  if (!isObject(block) || typeof block.text !== "string" || more.length > 0) throw new IncompleteAnswerError();
  try {
    const v: unknown = JSON.parse(block.text);
    if (isObject(v)) return v;
  } catch {
    // Not JSON: reported below like any answer that lacks what was asked for.
  }
  throw new IncompleteAnswerError();
}
