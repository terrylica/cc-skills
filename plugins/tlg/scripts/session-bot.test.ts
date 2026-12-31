// Which bot a session is: every proof and every doubt, first the lookup alone (an invented Orca, in process), then through
// the three senders end to end (an invented `orca` executable; the message tools are never reached, or are scripted).

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Finding, findSessionBot, resolveSender } from "./session-bot.ts";
import { asker, BOT, dispatch, orcaBin, OTHER, S, type World, world } from "./session-bot.fixture.ts";
import { parseBotRegistry } from "./session-footer.ts";
import { run as tg } from "./tg-cli.ts";

const ROOT = mkdtempSync(join(tmpdir(), "session-bot-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => {
  const d = join(ROOT, `t${n++}`);
  mkdirSync(d);
  return d;
};
const SID = "00000000-0000-4000-8000-000000000000";
const find = (w: World, session: string, handle?: string): Finding =>
  findSessionBot({ ORCA_AGENT_SESSION_ID: session, ORCA_TERMINAL_HANDLE: handle }, "/", asker(w, session));
const isBot = (b: { id: string; name: string }): Finding => ({ kind: "bot", bot: b });
const CHECKOUT = "repo::/work/checkout";

describe("findSessionBot", () => {
  test("a bot's own chat, by Orca's word alone", () => {
    const calls: string[] = [];
    expect(findSessionBot({ ORCA_AGENT_SESSION_ID: S.home }, "/elsewhere", asker(world(fresh()), S.home, calls))).toEqual(isBot(BOT));
    expect(calls).toEqual(["bot chats", "bot list"]);
  });

  test("a terminal in a bot's home folder, with no session id", () => {
    const w = world(fresh());
    w.places.term_1 = "folder:home";
    expect(find(w, "", "term_1")).toEqual(isBot(BOT));
  });

  test("the name is the one Orca lists, not an old one in bot.json", () => {
    const w = world(fresh());
    w.places.term_1 = "folder:home";
    w.bots[0] = { ...BOT, name: "Renamed Bot" };
    expect(find(w, "", "term_1")).toEqual(isBot({ id: BOT.id, name: "Renamed Bot" }));
  });

  test("the owner's own chat and terminal are a person's", () => {
    const w = dispatch(world(fresh()), S.worker, S.home);
    w.places.term_1 = CHECKOUT;
    expect(find(w, S.person).kind).toBe("person");
    expect(find(w, "", "term_1").kind).toBe("person");
  });

  test("outside Orca nothing is asked: a person's", () => {
    expect(findSessionBot({ CLAUDE_CODE_SESSION_ID: SID }, "/work")).toEqual({ kind: "person" });
  });

  test("a worker in the owner's checkout names the bot that started it, wherever its dispatch is listed", () => {
    for (const state of ["active", "reclaimable", "retained", "released"]) {
      const w = world(fresh());
      w.places[S.worker] = CHECKOUT;
      dispatch(dispatch(w, S.worker, S.home, { state }), S.stranger, S.person, { state });
      expect(find(w, S.worker)).toEqual(isBot(BOT));
    }
  });

  test("a terminal worker is known by its handle", () => {
    const w = world(fresh());
    w.places.term_1 = CHECKOUT;
    dispatch(w, "", S.home, { handle: "term_1" });
    expect(find(w, "", "term_1")).toEqual(isBot(BOT));
  });

  test("a helper of a worker, and a worker of a chat that is closed by now", () => {
    const w = world(fresh());
    w.places[S.worker] = w.places[S.helper] = CHECKOUT;
    dispatch(dispatch(w, S.worker, S.closed), S.helper, S.worker);
    expect(find(w, S.helper)).toEqual(isBot(BOT));
  });

  test("a worker the owner started is a person's, also in a bot's workspace", () => {
    const w = world(fresh());
    w.workspaces["repo::/work/made"] = { botOwned: true, worktree: { path: "/work/made", botOwner: { botId: BOT.id, how: "created" } } };
    w.places[S.worker] = "repo::/work/made";
    expect(find(dispatch(w, S.worker, S.person), S.worker).kind).toBe("person");
  });

  test("the starter goes before the workspace, and the newest dispatch before an older one", () => {
    const w = world(fresh());
    w.workspaces["repo::/work/made"] = { botOwned: true, worktree: { path: "/work/made", botOwner: { botId: BOT.id, how: "created" } } };
    w.places[S.worker] = "repo::/work/made";
    dispatch(dispatch(w, S.worker, S.home), S.worker, S.otherHome);
    expect(find(w, S.worker)).toEqual(isBot(OTHER));
  });

  test("a session without a dispatch in a workspace a bot made is that bot's", () => {
    const w = world(fresh());
    w.workspaces["repo::/work/made"] = { botOwned: true, worktree: { path: "/work/made", botOwner: { botId: BOT.id, how: "created" } } };
    w.places[S.stranger] = "repo::/work/made";
    expect(find(w, S.stranger)).toEqual(isBot(BOT));
  });

  test("a workspace below a bot's: its recorded maker counts, a placement by hand does not", () => {
    const w = world(fresh());
    const line = (l: Record<string, string>) => ({ botOwned: true as const, worktree: { path: "/work/below", workspaceLineage: l } });
    w.places[S.stranger] = "repo::/work/below";
    w.workspaces["repo::/work/below"] = line({ origin: "orchestration", createdByTerminalHandle: `orca_session_id:${S.home}` });
    expect(find(w, S.stranger)).toEqual(isBot(BOT));
    w.workspaces["repo::/work/below"] = line({ origin: "manual" });
    expect(find(w, S.stranger)).toMatchObject({ kind: "unresolved", why: expect.stringContaining("placed under a bot") });
  });

  test("every doubt is unresolved, never a person's", () => {
    const cases: [string, (w: World) => void][] = [
      ["Orca did not answer", (w) => void (w.down = true)],
      ["Orca could not say whose chat", (w) => void (w.chatsError = { code: "internal", message: "broken" })],
      ["does not list", (w) => {
        w.workspaces[CHECKOUT] = { botOwned: true, worktree: { path: "/work/checkout", botOwner: { botId: "ffffffff-0000-4000-8000-000000000000", how: "created" } } };
      }],
      ["handed over", (w) => {
        w.workspaces[CHECKOUT] = { botOwned: true, worktree: { path: "/work/checkout", botOwner: { botId: BOT.id, how: "handed-over" } } };
      }],
      ["does not say who started it", (w) => void dispatch(w, S.worker, null)],
      ["closed, and no bot lists it", (w) => void dispatch(w, S.worker, S.stranger)],
      ["does not end", (w) => void dispatch(w, S.worker, S.worker)],
      ["Orca does not know this session", (w) => void delete w.places[S.worker]],
    ];
    for (const [why, change] of cases) {
      const w = world(fresh());
      w.places[S.worker] = CHECKOUT;
      change(w);
      expect(find(w, S.worker)).toMatchObject({ kind: "unresolved", why: expect.stringContaining(why) });
    }
  });

  test("an Orca with bots turned off has no bot's chat", () => {
    const w = world(fresh());
    w.chatsError = { code: "invalid_argument", message: "Bots are turned off in Settings › Bots." };
    expect(find(w, S.person).kind).toBe("person");
  });

  test("a bot's folder outside Orca is a doubt, with the bot it probably is", () => {
    const root = fresh();
    world(root);
    expect(findSessionBot({}, join(root, ".orca", "bots", "example"))).toMatchObject({ kind: "unresolved", candidate: BOT });
  });
});

describe("resolveSender: what a given name or id may do", () => {
  const env = { CLAUDE_CODE_SESSION_ID: SID };
  const as = (f: Finding) => () => f;
  const me = { name: BOT.name, id: BOT.id, session: SID };
  const doubt: Finding = { kind: "unresolved", why: "a test doubt" };

  test("a found bot needs none; the right ones confirm it, the short id included", () => {
    expect(resolveSender(env, {}, undefined, as(isBot(BOT)))).toEqual(me);
    expect(resolveSender(env, { botName: BOT.name, botId: "a1b2c3d4" }, undefined, as(isBot(BOT)))).toEqual(me);
  });

  test("a name or id that is not the found bot's is refused, from the flags and from the environment", () => {
    for (const [e, flags] of [
      [env, { botName: OTHER.name }],
      [env, { botId: OTHER.id }],
      [env, { botName: BOT.name, botId: OTHER.id }],
      [{ ...env, ORCA_BOT_NAME: OTHER.name }, {}],
      [{ ...env, ORCA_BOT_ID: OTHER.id }, { botName: BOT.name, botId: BOT.id }],
    ] as const) {
      expect(() => resolveSender(e, flags, undefined, as(isBot(BOT)))).toThrow("signs only as its own bot. Nothing was sent.");
    }
    expect(() => resolveSender(env, { botName: OTHER.name, botId: OTHER.id }, undefined, as({ ...doubt, candidate: BOT }))).toThrow("its own bot");
  });

  test("unresolved: refused alone; a complete pair names the bot, half a pair or another's name does not", () => {
    expect(() => resolveSender(env, {}, undefined, as(doubt))).toThrow("the bot's name is not certain: a test doubt");
    expect(resolveSender(env, { botName: BOT.name, botId: BOT.id }, undefined, as(doubt))).toEqual(me);
    expect(() => resolveSender(env, { botName: BOT.name }, undefined, as(doubt))).toThrow("the bot id");
    const listed = (id: string) => (id === BOT.id ? BOT.name : undefined);
    expect(() => resolveSender(env, { botName: OTHER.name, botId: BOT.id }, undefined, as({ ...doubt, listed }))).toThrow("Orca lists the given bot id");
  });

  test("outside Orca (a relay, a job): the given pair, as before; none is a person's", () => {
    const pair = { ...env, ORCA_BOT_NAME: BOT.name, ORCA_BOT_ID: BOT.id };
    expect(resolveSender(pair, {}, undefined, as({ kind: "person" }))).toEqual(me);
    expect(resolveSender(env, {}, undefined, as({ kind: "person" }))).toBeNull();
  });

  test("the registry check stays, and is read only for a bot's send", () => {
    const reg = (name: string) => () => parseBotRegistry({ schema: "example-bots/v1", bot: [{ id: BOT.id, name }] });
    expect(resolveSender(env, {}, reg(BOT.name), as(isBot(BOT)))).toEqual(me);
    expect(() => resolveSender(env, {}, reg("Registered Bot"), as(isBot(BOT)))).toThrow("registered as");
    const never = () => {
      throw new Error("read");
    };
    expect(resolveSender(env, {}, never, as({ kind: "person" }))).toBeNull();
  });

  test("a found bot still needs a Claude Code session id", () => {
    expect(() => resolveSender({}, {}, undefined, as(isBot(BOT)))).toThrow("CLAUDE_CODE_SESSION_ID");
  });
});

// End to end. A send that is allowed prints its final text (--dry-run, or --check on Telegram); one that is refused says why.
const saved = { ...process.env };
beforeEach(() => {
  for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CLI_COMMAND", "ORCA_BOT_NAME", "ORCA_BOT_ID", "TLG_BOT_REGISTRY"]) delete process.env[k];
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

type Send = (dir: string, env: Record<string, string>, flags?: string[]) => Promise<string>;
const say =
  (cli: string, to: string[]): Send =>
  async (dir, env, flags = []) => {
    writeFileSync(join(dir, "body.txt"), "Hello.");
    const p = Bun.spawnSync(["bun", join(import.meta.dir, cli), "send", ...to, "--text-file", join(dir, "body.txt"), "--dry-run", ...flags], {
      env: { PATH: process.env.PATH ?? "", HOME: dir, CLAUDE_CODE_SESSION_ID: SID, IMSG_SAY_LEDGER: join(dir, "l"), LARK_SAY_LEDGER: join(dir, "l"), ...env },
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = p.stdout.toString() + p.stderr.toString();
    if (p.exitCode !== 0) throw new Error(`exit ${p.exitCode}: ${out}`);
    return out;
  };
const telegram: Send = async (_dir, env, flags = []) => {
  Object.assign(process.env, { CLAUDE_CODE_SESSION_ID: SID }, env);
  const client: any = {
    getEntity: async () => ({ id: 77, className: "User", firstName: "Example" }),
    getInputEntity: async () => ({}),
    getParticipants: async () => [],
    disconnect: async () => {},
    sendMessage: () => {
      throw new Error("a test sent a message");
    },
  };
  const r = await tg(["send", "77", "--stdin", "--check", ...flags], {
    connect: async () => client,
    stdin: (async function* () {
      yield new TextEncoder().encode("Hello.");
    })(),
    write: async () => {},
  } as any);
  return JSON.parse(r.text).parts[0].text;
};

describe.each([
  ["Telegram", telegram, `Hello.\n${BOT.name} · cc:00000000`, "Hello.\ncc:00000000"],
  ["iMessage", say("imsg-say.ts", ["--to", "+15555550101"]), `Hello.\nvia ${BOT.name} · bot:a1b2c3d4 · cc:00000000 · im:`, "Hello.\nvia Claude Code · cc:00000000 · im:"],
  ["Lark", say("lark-say.ts", ["--chat-id", "oc_00000000000000000000000000000001"]), `Hello.\nvia ${BOT.name} · bot:a1b2c3d4 · cc:00000000 · lk:`, "Hello.\nvia Claude Code · cc:00000000 · lk:"],
] as [string, Send, string, string][])("%s", (_name, send, botText, personText) => {
  test("a bot's chat signs as the bot with no flags", async () => {
    const d = fresh();
    expect(await send(d, orcaBin(d, world(d), S.home))).toContain(botText);
  });
  test("a bot's worker in the owner's checkout signs as the bot", async () => {
    const d = fresh();
    const w = dispatch(world(d), S.worker, S.home);
    w.places[S.worker] = CHECKOUT;
    expect(await send(d, orcaBin(d, w, S.worker))).toContain(botText);
  });
  test("the owner's session keeps the person's form", async () => {
    const d = fresh();
    expect(await send(d, orcaBin(d, world(d), S.person))).toContain(personText);
  });
  test("a worker whose bot cannot be found: refused", async () => {
    const d = fresh();
    const w = dispatch(world(d), S.worker, null);
    w.places[S.worker] = CHECKOUT;
    await expect(send(d, orcaBin(d, w, S.worker))).rejects.toThrow("the bot's name is not certain");
  });
  test("Orca does not answer, or is not there: refused", async () => {
    const d = fresh();
    await expect(send(d, orcaBin(d, { ...world(d), down: true }, S.home))).rejects.toThrow("Orca did not answer");
    await expect(send(d, { ORCA_AGENT_SESSION_ID: S.home, ORCA_CLI_COMMAND: join(d, "gone") })).rejects.toThrow("Orca did not answer");
  });
  test("another bot's name or id: refused", async () => {
    const d = fresh();
    const env = orcaBin(d, world(d), S.home);
    await expect(send(d, env, ["--bot-name", OTHER.name])).rejects.toThrow("signs only as its own bot");
    await expect(send(d, env, ["--bot-id", OTHER.id])).rejects.toThrow("signs only as its own bot");
  });
  test("outside Orca the given pair names the bot", async () => {
    expect(await send(fresh(), {}, ["--bot-name", BOT.name, "--bot-id", BOT.id])).toContain(botText);
    expect(await send(fresh(), { ORCA_BOT_NAME: BOT.name, ORCA_BOT_ID: BOT.id })).toContain(botText);
  });
});

test("Telegram: --no-footer is refused for a found bot, on a file send too", async () => {
  const d = fresh();
  const env = orcaBin(d, world(d), S.home);
  await expect(telegram(d, env, ["--no-footer"])).rejects.toThrow("--no-footer is refused");
  writeFileSync(join(d, "a.txt"), "a");
  const offline = { connect: async () => Promise.reject(new Error("connected")), stdin: (async function* () {})(), write: async () => {} } as any;
  await expect(tg(["send-file", "77", join(d, "a.txt"), "--no-footer"], offline)).rejects.toThrow("--no-footer is refused");
});
