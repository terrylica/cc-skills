// session-bot.ts — which Orca bot is this session's? The one lookup all three senders use (tg-cli, imsg-say, lark-say), so a
// bot signs with its own name without passing --bot-name / --bot-id.
//
// Why: Orca does not put a bot's name or id in the environment of its chats. A sender that read only ORCA_BOT_NAME /
// ORCA_BOT_ID therefore took every bot that forgot the flags for a person's session, and said nothing.
//
// The source is Orca's own CLI, asked about THIS session (ORCA_AGENT_SESSION_ID, or ORCA_TERMINAL_HANDLE in a terminal),
// never the current folder, which a chat changes. The first proof that settles it wins:
//   1. `orca bot chats`      Orca names the bot whose chat (home chat, other chat, group seat) this session is.
//   2. its workspace         a bot's own home folder (~/.orca/bots/<folder>, Orca's `botOwned`): the id in its bot.json.
//   3. its live dispatch     a supervised worker belongs to the session that started it; that session is looked up the same
//                            way, so a helper of a worker is followed up to the bot, or to a person's session.
//   4. its workspace's owner `botOwner` with how = "created": a bot made this workspace, and a session in it that no
//                            dispatch explains is that bot's. "handed-over" and a workspace someone nested under a bot by
//                            hand prove nothing about who started the session: unresolved.
//   5. a settled dispatch    like 3, for a worker that already reported and works on in a workspace no bot owns.
// The name always comes from `orca bot list`, by the bot's id.
//
// Three answers: a bot; nothing that points at a bot (a person's session); or UNRESOLVED (a bot or a worker is involved, or
// Orca did not answer, and no name is certain). resolveSender turns unresolved into a refusal, never into a person's footer.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { type BotIdentity, type BotRegistry, FooterError, resolveBot, short8 } from "./session-footer.ts";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

/** A bot as Orca lists it. */
export interface FoundBot {
  readonly id: string;
  readonly name: string;
}

export type Finding =
  | { readonly kind: "bot"; readonly bot: FoundBot }
  /** Nothing ties the session to a bot. */
  | { readonly kind: "person"; readonly listed?: BotNames }
  /** `why` is a plain clause; `candidate` is the bot it probably is, which a given name must not contradict. */
  | { readonly kind: "unresolved"; readonly why: string; readonly candidate?: FoundBot; readonly listed?: BotNames };

/** The name Orca lists for a bot id, asked only when a name was given; undefined when it lists none. */
export type BotNames = (id: string) => string | undefined;

/** One Orca CLI call: its JSON envelope, or null when there was no usable answer. */
export type AskOrca = (args: readonly string[]) => { ok: boolean; result: Json; code: string; message: string } | null;

const CALL_TIMEOUT_MS = 20_000;
/** All calls of one lookup together: past this the lookup is unresolved, and the send is refused. */
const LOOKUP_BUDGET_MS = 60_000;
const MAX_CHAIN = 8;
const MAX_PAGES = 200;

class Unresolved extends Error {
  constructor(why: string, readonly candidate?: FoundBot) {
    super(why);
  }
}

const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** Orca's own error code, verbatim, when it gave one. */
const coded = (code: string): string => (code ? ` (${code})` : "");
const bareId = (id: string): string => id.replace(/^orca_session_id:/, "");

/** The real CLI: the one the session names (ORCA_CLI_COMMAND), else `orca` on PATH. */
export function orcaCli(env: Env): AskOrca {
  const deadline = Date.now() + LOOKUP_BUDGET_MS;
  const named = str(env.ORCA_CLI_COMMAND);
  const bin = Bun.which(named || "orca", { PATH: env.PATH ?? "" });
  return (args) => {
    const left = deadline - Date.now();
    if (!bin || left <= 0) return null;
    try {
      const p = Bun.spawnSync([bin, ...args, "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: Math.min(CALL_TIMEOUT_MS, left) });
      const j = obj(JSON.parse(p.stdout.toString()));
      if (typeof j.ok !== "boolean") return null;
      const error = obj(j.error);
      return { ok: j.ok, result: obj(j.result), code: str(error.code), message: str(error.message) };
    } catch {
      return null;
    }
  };
}

/** The bot whose home folder this path is, from its bot.json; null when the path is no bot's home folder. */
export function homeFolderBot(path: string): FoundBot | null {
  const bots = dirname(path);
  if (basename(bots) !== "bots" || basename(dirname(bots)) !== ".orca") return null;
  try {
    const j = obj(JSON.parse(readFileSync(join(path, "bot.json"), "utf8")));
    const [id, name] = [str(j.id), str(j.name)];
    return id && name ? { id, name } : null;
  } catch {
    return null;
  }
}

/** The bot home folder that holds `cwd`, or null. */
function homeFolderAround(cwd: string): string | null {
  const m = /^(.*\/\.orca\/bots\/[^/]+)(?:\/|$)/.exec(cwd);
  return m?.[1] && existsSync(join(m[1], "bot.json")) ? m[1] : null;
}

/** A session as Orca knows it: a chat or reported agent by its session id, a terminal by its handle, or both. */
interface Subject {
  readonly session: string;
  readonly handle: string;
}

class Lookup {
  private bots: Json[] | null = null;
  private readonly rows = new Map<string, Json[]>();
  constructor(private readonly ask: AskOrca) {}

  private must(args: readonly string[]): Json {
    const r = this.ask(args);
    if (!r) throw new Unresolved("Orca did not answer");
    if (!r.ok) throw new Unresolved(`Orca refused "${args.slice(0, 2).join(" ")}"${coded(r.code)}`);
    return r.result;
  }

  listed(): Json[] {
    this.bots ??= list(this.must(["bot", "list"]).bots);
    return this.bots;
  }

  /** The bot with this id, under the name Orca lists. */
  byId(id: string): FoundBot {
    const b = this.listed().find((x) => str(x.id) === id);
    if (!b || !str(b.name)) throw new Unresolved("the session belongs to a bot that this Orca does not list");
    return { id, name: str(b.name) };
  }

  /** For checking a given pair: no answer from Orca is no contradiction. */
  readonly nameOf: BotNames = (id) => {
    try {
      return str(this.listed().find((x) => short8(str(x.id)) === short8(id))?.name) || undefined;
    } catch (e) {
      if (e instanceof Unresolved) return undefined;
      throw e;
    }
  };

  private localByName(name: string): FoundBot {
    const hits = this.listed().filter((x) => !x.server && str(x.name) === name && str(x.id));
    if (hits.length !== 1) throw new Unresolved(`Orca lists ${hits.length} bots under this chat's bot name`);
    return { id: str(hits[0]!.id), name };
  }

  /** Step 1. Only Orca can answer it, and only for the calling session. */
  ownChat(): FoundBot | null {
    const r = this.ask(["bot", "chats"]);
    if (!r) throw new Unresolved("Orca did not answer");
    if (r.ok) return this.localByName(str(r.result.bot));
    // Orca's answer to a session that is no bot's chat, and to an Orca with bots turned off.
    if (/run this from the bot.s chat/i.test(r.message) || /\bbots are (?:turned )?off\b/i.test(r.message)) return null;
    throw new Unresolved(`Orca could not say whose chat this is${coded(r.code)}`);
  }

  /** The workspace a session is open in (`{worktree, botOwned}`), or null when it is open nowhere. */
  private workspace(s: Subject): Json | null {
    let id = "";
    if (s.session) {
      const r = this.ask(["agent", "show", `orca_session_id:${s.session}`]);
      if (!r) throw new Unresolved("Orca did not answer");
      if (!r.ok && r.code !== "agent_unknown") throw new Unresolved(`Orca could not show the session${coded(r.code)}`);
      id = str(list(r.result.places)[0]?.worktreeId);
    }
    if (!id && s.handle.startsWith("term_")) {
      const r = this.ask(["terminal", "show", "--terminal", s.handle]);
      if (!r) throw new Unresolved("Orca did not answer");
      id = str(obj(r.result.terminal).worktreeId) || str(r.result.worktreeId);
    }
    if (!id) return null;
    return this.must(["worktree", "show", "--worktree", id.startsWith("folder:") ? id : `id:${id}`]);
  }

  private dispatches(state: string): Json[] {
    const known = this.rows.get(state);
    if (known) return known;
    const all: Json[] = [];
    let cursor = "";
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Unresolved("Orca's list of workers did not end");
      const r = this.must(["orchestration", "worker-list", "--full", "--limit", "100", "--terminal-state", state, ...(cursor ? ["--cursor", cursor] : [])]);
      all.push(...list(r.workers));
      cursor = str(obj(r.page).nextCursor) || str(r.nextCursor);
      if (!cursor) break;
    }
    this.rows.set(state, all);
    return all;
  }

  /** Who started this worker, by its newest dispatch in these states; null when it has none there. */
  private starter(s: Subject, states: readonly string[]): Subject | null {
    const mine = (w: Json): boolean => {
      const res = obj(w.resource);
      return (
        (s.session !== "" && str(res.endpointIncarnation) === `structured:${s.session}`) ||
        (s.handle !== "" && (str(w.agentTerminalHandle) === s.handle || str(res.terminalHandle) === s.handle))
      );
    };
    const rows = states.flatMap((state) => this.dispatches(state).filter(mine));
    if (!rows.length) return null;
    const shown = rows
      .map((w) => ({ id: str(w.dispatchId), d: obj(this.must(["orchestration", "dispatch-show", "--full", "--task", str(w.taskId)]).dispatch) }))
      // A retried task shows its newer dispatch, which may be another worker's.
      .filter(({ id, d }) => str(d.id) === id)
      .sort((a, b) => str(b.d.dispatched_at).localeCompare(str(a.d.dispatched_at)));
    const d = shown[0]?.d;
    const by = { session: bareId(str(d?.creator_orca_session_id)), handle: str(d?.creator_handle) };
    return by.session || by.handle ? by : { session: "", handle: "" };
  }

  /** A closed chat is open nowhere, and still in its bot's list of chats. */
  private ownerOfClosedChat(session: string): FoundBot | null {
    for (const b of this.listed()) {
      if (b.server || !str(b.id)) continue;
      const chats = list(this.must(["bot", "chats", "--bot", str(b.id), "--all"]).chats);
      if (chats.some((c) => bareId(str(c.id)) === session)) return this.byId(str(b.id));
    }
    return null;
  }

  /** Steps 2 to 5, for this session or for the one that started it. Null: a person's session. */
  botOf(s: Subject, chain: readonly string[] = []): FoundBot | null {
    const key = s.session || s.handle;
    const isStarter = chain.length > 0;
    if (!key) throw new Unresolved("this session is a worker, and Orca does not say who started it");
    if (chain.includes(key) || chain.length >= MAX_CHAIN) throw new Unresolved("the chain of workers above this session does not end");

    const shown = this.workspace(s);
    const wt = obj(shown?.worktree);
    const home = shown?.botOwned === true ? homeFolderBot(str(wt.path)) : null;
    if (home) return this.byId(home.id);

    const next = (by: Subject): FoundBot | null => this.botOf(by, [...chain, key]);
    const live = this.starter(s, ["active", "reclaimable", "retained"]);
    if (live && (live.session || live.handle)) return next(live);

    const owner = obj(wt.botOwner);
    if (str(owner.botId)) {
      const bot = this.byId(str(owner.botId));
      if (owner.how === "created") return bot;
      throw new Unresolved("its workspace was handed over to a bot, which does not say who started this session", bot);
    }
    if (live) throw new Unresolved("this session is a worker, and Orca does not say who started it");

    const settled = s.session ? this.starter(s, ["released"]) : null;
    if (settled) return next(settled);

    if (shown?.botOwned === true) {
      const line = obj(wt.workspaceLineage);
      const by = str(line.createdByTerminalHandle);
      if (line.origin === "orchestration" && by) {
        return next(by.startsWith("orca_session_id:") ? { session: bareId(by), handle: "" } : { session: "", handle: by });
      }
      throw new Unresolved("its workspace is placed under a bot, which does not say who started this session");
    }
    if (shown) return null;
    const closed = isStarter && s.session ? this.ownerOfClosedChat(s.session) : null;
    if (closed) return closed;
    throw new Unresolved(isStarter ? "the session that started this worker is closed, and no bot lists it" : "Orca does not know this session");
  }
}

const cache = new Map<string, Finding>();

/** Finds the bot this session is or works for. `ask` is Orca's CLI; answers are kept for the life of the process. */
export function findSessionBot(env: Env = process.env, cwd: string = process.cwd(), ask?: AskOrca): Finding {
  const session = bareId(str(env.ORCA_AGENT_SESSION_ID));
  const handle = str(env.ORCA_TERMINAL_HANDLE);
  if (!session && !handle) {
    // Not in Orca (a plain shell, a relay, a job). A bot's own folder still says a bot is involved.
    const home = homeFolderAround(cwd);
    if (!home) return { kind: "person" };
    const candidate = homeFolderBot(home);
    return { kind: "unresolved", why: "it runs in a bot's folder, outside an Orca session", ...(candidate ? { candidate } : {}) };
  }
  const key = JSON.stringify([session, handle, env.ORCA_CLI_COMMAND ?? ""]);
  const known = ask ? undefined : cache.get(key);
  if (known) return known;
  const look = new Lookup(ask ?? orcaCli(env));
  let found: Finding;
  try {
    const bot = (session ? look.ownChat() : null) ?? look.botOf({ session, handle });
    found = bot ? { kind: "bot", bot } : { kind: "person", listed: look.nameOf };
  } catch (e) {
    if (!(e instanceof Unresolved)) throw e;
    found = { kind: "unresolved", why: e.message, listed: look.nameOf, ...(e.candidate ? { candidate: e.candidate } : {}) };
  }
  if (!ask) cache.set(key, found);
  return found;
}

export interface SenderFlags {
  readonly botName?: string | undefined;
  readonly botId?: string | undefined;
}

/** Why a given name or id is not this bot's, or null. */
function contradiction(given: { name: string; id: string }, bot: FoundBot): string | null {
  if (given.id && short8(given.id) !== short8(bot.id)) return `the given bot id is not that of "${bot.name}", the bot this session belongs to`;
  if (given.name && given.name !== bot.name) return `this session belongs to the bot "${bot.name}", not "${given.name}"`;
  return null;
}

const refusal = (why: string): FooterError => new FooterError(`${why}: a session signs only as its own bot. Nothing was sent.`);

/**
 * Who a message is from: the bot this session is or works for, or null for a person's session. The bot is found by itself;
 * a name or id given (flags, else ORCA_BOT_NAME / ORCA_BOT_ID) may only confirm it. Outside Orca (a relay, a job on another
 * machine), and where Orca cannot tell, a complete given pair names the bot, as before. Unresolved with no given pair is a
 * FooterError: nothing is sent. `registry` is read only for a bot's send.
 */
export function resolveSender(
  env: Env = process.env,
  flags: SenderFlags = {},
  registry: () => BotRegistry | null = () => null,
  find: (env: Env) => Finding = findSessionBot,
): BotIdentity | null {
  const given = [
    { name: str(flags.botName), id: str(flags.botId) },
    { name: str(env.ORCA_BOT_NAME), id: str(env.ORCA_BOT_ID) },
  ];
  const anyGiven = flags.botName !== undefined || flags.botId !== undefined || given.some((g) => g.name || g.id);
  const found = find(env);
  const bot = found.kind === "bot" ? found.bot : found.kind === "unresolved" ? found.candidate : undefined;
  if (bot) {
    for (const g of given) {
      const problem = contradiction(g, bot);
      if (problem) throw refusal(problem);
    }
  }
  if (found.kind === "bot") {
    return resolveBot({ ...env, ORCA_BOT_NAME: found.bot.name, ORCA_BOT_ID: found.bot.id }, {}, registry());
  }
  if (anyGiven) {
    const own = resolveBot(env, flags, registry());
    const listed = own ? found.listed?.(own.id) : undefined;
    if (own && listed !== undefined && listed !== own.name) throw refusal(`Orca lists the given bot id as "${listed}", not "${own.name}"`);
    return own;
  }
  if (found.kind === "unresolved") {
    throw new FooterError(
      `this session runs under an Orca bot or could not be checked, and the bot's name is not certain: ${found.why}. ` +
        "Try again, or send from the bot's own chat; a bot that knows its own name and id may give both (--bot-name, --bot-id). Nothing was sent.",
    );
  }
  return null;
}
