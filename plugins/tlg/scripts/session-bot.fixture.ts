// An invented Orca for the tests of session-bot.ts and of the three senders: `answer` gives what Orca's CLI prints for a
// world of bots, chats, workspaces and workers, in process (`asker`) or as an executable (`orcaBin`). Every name, id and
// path is made up; the shapes are those of Orca 1.4.329. Nothing here talks to a real Orca.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AskOrca, findSessionBot } from "./session-bot.ts";

export const uuid = (n: number): string => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
export const BOT = { id: "a1b2c3d4-0000-4000-8000-000000000000", name: "Example Bot" };
export const OTHER = { id: "e5f6a7b8-0000-4000-8000-000000000000", name: "Other Bot" };
/** Session ids of the invented world. */
export const S = { home: uuid(1), worker: uuid(2), helper: uuid(3), person: uuid(4), closed: uuid(5), stranger: uuid(6), otherHome: uuid(7) };

export interface World {
  bots: { id: string; name: string; server?: { name: string } }[];
  /** bot id → its chats' session ids, closed ones included */
  chats: Record<string, string[]>;
  /** session id or terminal handle → workspace id */
  places: Record<string, string>;
  workspaces: Record<string, { botOwned?: true; worktree: Record<string, unknown> }>;
  workers: { state: string; dispatchId: string; taskId: string; session?: string; handle?: string }[];
  /** task id → its newest dispatch */
  dispatches: Record<string, Record<string, unknown>>;
  /** every call fails to answer */
  down?: boolean;
  /** `bot chats` answers with this error instead */
  chatsError?: { code: string; message: string };
}

/** Two bots with a home chat each, an owner's checkout with the owner's chat, and no worker yet. */
export function world(root: string): World {
  const home = (folder: string, bot: { id: string; name: string }) => {
    const path = join(root, ".orca", "bots", folder);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "bot.json"), JSON.stringify(bot));
    return path;
  };
  return {
    bots: [BOT, OTHER],
    chats: { [BOT.id]: [S.home, S.closed], [OTHER.id]: [S.otherHome] },
    places: { [S.home]: "folder:home", [S.otherHome]: "folder:other", [S.person]: "repo::/work/checkout" },
    workspaces: {
      "folder:home": { botOwned: true, worktree: { path: home("example", BOT) } },
      "folder:other": { botOwned: true, worktree: { path: home("other", OTHER) } },
      "repo::/work/checkout": { worktree: { path: "/work/checkout" } },
    },
    workers: [],
    dispatches: {},
  };
}

/** Adds a worker's dispatch: `session` was started by `by` (null: Orca does not say). */
export function dispatch(w: World, session: string, by: string | null, o: { state?: string; at?: string; handle?: string } = {}): World {
  const k = w.workers.length + 1;
  // Orca lists the newest first.
  w.workers.unshift({ state: o.state ?? "active", dispatchId: `ctx_${k}`, taskId: `task_${k}`, session, ...(o.handle ? { handle: o.handle } : {}) });
  const terminal = by?.startsWith("term_");
  w.dispatches[`task_${k}`] = {
    id: `ctx_${k}`,
    creator_orca_session_id: terminal ? null : by,
    creator_handle: terminal ? by : null,
    dispatched_at: o.at ?? `2026-01-01 00:00:0${k}`,
  };
  return w;
}

export function answer(w: World, args: readonly string[], self: string): Record<string, unknown> | null {
  if (w.down) return null;
  const ok = (result: unknown) => ({ ok: true, result });
  const no = (code: string, message = code) => ({ ok: false, error: { code, message } });
  const flag = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  switch (args.slice(0, 2).join(" ")) {
    case "bot list":
      return ok({ bots: w.bots, unreachable: [] });
    case "bot chats": {
      if (w.chatsError) return no(w.chatsError.code, w.chatsError.message);
      const id = flag("--bot") ?? w.bots.find((b) => w.chats[b.id]?.includes(self))?.id;
      if (!id) return no("invalid_argument", "Name the bot with --bot, or run this from the bot’s chat.");
      return ok({ bot: w.bots.find((b) => b.id === id)?.name, chats: (w.chats[id] ?? []).map((c) => ({ id: c })) });
    }
    case "agent show": {
      const s = (args[2] ?? "").replace("orca_session_id:", "");
      return w.places[s] ? ok({ places: [{ worktreeId: w.places[s] }] }) : no("agent_unknown");
    }
    case "terminal show": {
      const at = w.places[flag("--terminal") ?? ""];
      return at ? ok({ terminal: { worktreeId: at } }) : no("terminal_not_found");
    }
    case "worktree show": {
      const ws = w.workspaces[(flag("--worktree") ?? "").replace(/^id:/, "")];
      return ws ? ok(ws) : no("selector_not_found");
    }
    case "orchestration worker-list": {
      // One worker a page, so every lookup has to follow the cursor.
      const rows = w.workers.filter((x) => x.state === flag("--terminal-state"));
      const at = Number(flag("--cursor") ?? "0");
      const page = rows.slice(at, at + 1).map((x) => ({
        dispatchId: x.dispatchId,
        taskId: x.taskId,
        agentTerminalHandle: x.handle ?? null,
        resource: x.session ? { endpointIncarnation: `structured:${x.session}` } : null,
      }));
      return ok({ workers: page, page: { nextCursor: at + 1 < rows.length ? String(at + 1) : null } });
    }
    case "orchestration dispatch-show":
      return ok({ dispatch: w.dispatches[flag("--task") ?? ""] });
    default:
      return no("unknown_command", args.join(" "));
  }
}

/** The world as session-bot's `ask`, called from session `self`. */
export function asker(w: World, self: string, calls: string[] = []): AskOrca {
  return (args) => {
    calls.push(args.slice(0, 2).join(" "));
    const r = answer(w, args, self) as { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } } | null;
    return r && { ok: r.ok, result: r.result ?? {}, code: r.error?.code ?? "", message: r.error?.message ?? "" };
  };
}

/**
 * The world as an `orca` executable, and the environment of a session `self` in it. A plain shell script with the answers to
 * the calls this session's lookup makes, recorded in process: a send makes several, and starting Bun for each is slow.
 */
export function orcaBin(dir: string, w: World, self: string): Record<string, string> {
  const quoted = (t: string) => `'${t.replaceAll("'", "'\\''")}'`;
  const cases = new Map<string, string>();
  const ask = asker(w, self);
  const record: AskOrca = (args) => {
    const r = answer(w, args, self);
    cases.set([...args, "--json"].join(" "), r ? `printf '%s\\n' ${quoted(JSON.stringify(r))}; exit ${r.ok ? 0 : 1}` : "exit 1");
    return ask(args);
  };
  findSessionBot({ ORCA_AGENT_SESSION_ID: self }, "/", record);
  record(["bot", "list"]);
  const bin = join(dir, "orca");
  writeFileSync(bin, `#!/bin/sh\ncase "$*" in\n${[...cases].map(([k, v]) => `${quoted(k)}) ${v} ;;`).join("\n")}\nesac\necho "unexpected call" >&2\nexit 1\n`);
  chmodSync(bin, 0o755);
  return { ORCA_CLI_COMMAND: bin, ORCA_AGENT_SESSION_ID: self };
}
