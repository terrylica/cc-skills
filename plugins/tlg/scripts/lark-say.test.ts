// lark-say end to end, with nothing sent: a fake `lark-cli` that stores what it is given in a temporary directory, the way
// Lark would, and answers the send and the read-back like the real one (its JSON envelope, a post read back as elements).
// Every exit code, every refusal, refs and idempotency keys, crash recovery, and the ledger line against
// lark-ledger.schema.json. All ids are made up (oc_/ou_/om_ followed by example hex).

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../sevs/lib/jsonschema.ts";
import { appendLine, isoWithOffset } from "./imsg-ledger.ts";
import {
  idempotencyKey,
  type LarkLedgerLine,
  pendingLarkResult,
  priorLarkAttempt,
  readLarkLedger,
  reconcileLark,
  usedLarkRefs,
} from "./lark-ledger.ts";
import { buildPostContent, classifyLark, DEFAULT_TIMEOUT_S, parseEnvelope, readBackOf, SPEC, sentIds, storedText, toolError } from "./lark-say.ts";

const HERE = import.meta.dir;
const CLI = join(HERE, "lark-say.ts");
const SCHEMA = JSON.parse(readFileSync(join(HERE, "lark-ledger.schema.json"), "utf8"));
const SID = "00000000-0000-4000-8000-000000000000";
const CHAT = "oc_00000000000000000000000000000001";
const OTHER_CHAT = "oc_00000000000000000000000000000002";
const USER = "ou_00000000000000000000000000000003";
const TARGET_MSG = "om_00000000000000000000000000000004";
/** The idempotency key of the stopped attempt in the crash tests (built, not a literal: it only looks like a secret). */
const STOPPED_IDEM = ["lk", "abc123", "0".repeat(16)].join("-");
const ROOT = mkdtempSync(join(tmpdir(), "lark-say-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// The fake lark-cli: records its argv and stdin, keeps "sent" messages as files, answers like the real CLI.
const FAKE = `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("lark-cli version 9.9.9"); process.exit(0); }
const mode = process.env.FAKE_MODE ?? "ok";
const store = process.env.FAKE_STORE;
const out = (o) => { console.log(JSON.stringify(o, null, 2)); };
if (a[0] === "api" && a[1] === "GET") {
  if (mode === "readback-fail") { out({ ok: false, identity: "user", error: { type: "api", code: 230001, message: "no permission" } }); process.exit(0); }
  const id = a[2].split("/").pop();
  const f = join(store, id + ".json");
  if (!existsSync(f)) { out({ ok: false, identity: "user", error: { type: "api", code: 99992354, message: "not exists" } }); process.exit(0); }
  const m = JSON.parse(readFileSync(f, "utf8"));
  // Lark stores a post without its locale key, and an md element as text elements, one paragraph per line.
  const sent = JSON.parse(m.content).zh_cn.content;
  const paras = [];
  for (const p of sent) {
    if (p[0].tag === "md") for (const l of p[0].text.split("\\n")) paras.push([{ tag: "text", text: l.replace(/\\*\\*/g, ""), style: [] }]);
    else paras.push(p.map((e) => mode === "not-italic" ? { ...e, style: [] } : e));
  }
  if (mode === "wrong-footer") paras.pop();
  const item = { message_id: id, msg_type: "post", chat_id: mode === "wrong-chat" ? "${OTHER_CHAT}" : m.chat_id, deleted: mode === "deleted",
    parent_id: m.parent_id, root_id: m.parent_id, thread_id: m.thread ? "omt_0000000000000001" : undefined,
    body: { content: JSON.stringify({ title: "", content: paras }) } };
  out({ ok: true, identity: "user", data: { items: [item] } });
  process.exit(0);
}
writeFileSync(process.env.FAKE_CALLED, JSON.stringify(a));
const content = readFileSync(0, "utf8");
writeFileSync(process.env.FAKE_CALLED + ".stdin", content);
if (mode === "sleep") await Bun.sleep(60000);
if (mode === "api-error") { out({ ok: false, identity: "user", error: { type: "api", code: 230002, message: "Bot/User can NOT be out of the chat. text was: " + content.slice(20, 60) } }); process.exit(1); }
if (mode === "garbage") { console.error("network unreachable"); process.exit(1); }
if (mode === "no-id") { out({ ok: true, identity: "user", data: {} }); process.exit(0); }
const get = (f) => { const i = a.indexOf(f); return i === -1 ? undefined : a[i + 1]; };
const reply = a[1] === "+messages-reply";
const id = "om_" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
const chat = get("--chat-id") ?? (reply ? "${CHAT}" : "oc_dm0000000000000000000000000000");
writeFileSync(join(store, id + ".json"), JSON.stringify({ content, chat_id: chat,
  parent_id: reply && mode !== "not-a-reply" ? get("--message-id") : undefined, thread: reply && a.includes("--reply-in-thread") && mode !== "no-thread" }));
if (process.env.FAKE_BREAK_LEDGER) { const { chmodSync } = await import("node:fs"); chmodSync(process.env.FAKE_BREAK_LEDGER, 0o400); }
out({ ok: true, identity: "user", data: { message_id: id, chat_id: chat, create_time: "1765000000000" } });
`;

let n = 0;
function setup(mode = "ok") {
  const dir = join(ROOT, `t${n++}`);
  mkdirSync(join(dir, "store"), { recursive: true });
  const bin = join(dir, "lark-cli");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    CLAUDE_CODE_SESSION_ID: SID,
    FAKE_MODE: mode,
    FAKE_STORE: join(dir, "store"),
    FAKE_CALLED: join(dir, "called.json"),
    LARK_SAY_LARK_BIN: bin,
    LARK_SAY_LEDGER: join(dir, "ledger", "sent.jsonl"),
    LARK_SAY_LOCK: join(dir, "send.lock"),
  };
  return { dir, bin, env, ledger: env.LARK_SAY_LEDGER! };
}

function body(dir: string, text: string): string {
  const f = join(dir, `body-${Math.random().toString(16).slice(2, 8)}.md`);
  writeFileSync(f, text);
  return f;
}

function run(args: string[], env: Record<string, string>, timeout = 20_000): { code: number; out: string; err: string; json: Record<string, unknown> | null } {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env, stdout: "pipe", stderr: "pipe", timeout });
  const out = p.stdout.toString();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(out.trim().split("\n").pop() ?? "");
  } catch {
    json = null;
  }
  return { code: p.exitCode ?? -1, out, err: p.stderr.toString(), json };
}

const lines = (ledger: string): LarkLedgerLine[] => readLarkLedger(ledger).lines;
const schemaErrors = (l: unknown) => validate(SCHEMA, l);

describe("send: exit codes from lark-cli and the read-back", () => {
  test("0: a chat send, confirmed; the footer is the last line, italic, with this ref", () => {
    const s = setup();
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hello **there**.\n\n"), "--item", "42", "--json"], s.env);
    expect(r.code).toBe(0);
    const j = r.json!;
    expect(j.outcome).toBe("sent_confirmed");
    expect(j.ref).toMatch(/^lk:[0-9a-f]{6}$/);
    expect(j.message_id).toMatch(/^om_/);
    const argv = JSON.parse(readFileSync(s.env.FAKE_CALLED!, "utf8")) as string[];
    expect(argv.slice(0, 6)).toEqual(["im", "+messages-send", "--as", "user", "--chat-id", CHAT]);
    expect(argv).toContain("--idempotency-key");
    expect(argv[argv.indexOf("--idempotency-key") + 1]).toMatch(new RegExp(`^lk-${String(j.ref).slice(3)}-[0-9a-f]{16}$`));
    expect(argv[argv.indexOf("--content") + 1]).toBe("-");
    expect(argv.join(" ")).not.toContain("Hello");
    const sent = JSON.parse(readFileSync(`${s.env.FAKE_CALLED}.stdin`, "utf8"));
    const last = sent.zh_cn.content.at(-1);
    expect(last).toEqual([{ tag: "text", text: `via Claude Code · cc:00000000 · ${j.ref}`, style: ["italic"] }]);
    expect(sent.zh_cn.content[0]).toEqual([{ tag: "md", text: "Hello **there**." }]);
    const ls = lines(s.ledger);
    expect(ls.map((l) => l.result.outcome)).toEqual(["pending", "sent_confirmed"]);
    const fin = ls[1]!;
    expect(fin.message_id).toBe(j.message_id as string);
    expect(fin.chat_id).toBe(CHAT);
    expect(fin.result.footer_italic).toBe(true);
    expect(fin.context.item).toBe("42");
    expect(fin.tools["lark-cli"]).toBe("9.9.9");
    for (const l of ls) expect(schemaErrors(l)).toEqual([]);
  });

  test("0: a direct message by open_id; --plain sends one text element per line", () => {
    const s = setup();
    const r = run(["send", "--user-id", USER, "--text-file", body(s.dir, "line *one*\nline two"), "--plain", "--json"], s.env);
    expect(r.code).toBe(0);
    const argv = JSON.parse(readFileSync(s.env.FAKE_CALLED!, "utf8")) as string[];
    expect(argv.slice(4, 6)).toEqual(["--user-id", USER]);
    const sent = JSON.parse(readFileSync(`${s.env.FAKE_CALLED}.stdin`, "utf8"));
    expect(sent.zh_cn.content.slice(0, 2)).toEqual([[{ tag: "text", text: "line *one*" }], [{ tag: "text", text: "line two" }]]);
  });

  test("0 with a note: the footer did not read back italic", () => {
    const s = setup("not-italic");
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json"], s.env);
    expect(r.code).toBe(0);
    expect(String(r.json!.reason)).toContain("italic");
    expect(lines(s.ledger).at(-1)!.result.footer_italic).toBe(false);
  });

  test("1: Lark rejects the request; its message is kept with the text redacted", () => {
    const s = setup("api-error");
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "A private sentence nobody else should read."), "--json"], s.env);
    expect(r.code).toBe(1);
    expect(r.json!.outcome).toBe("send_failed");
    const fin = lines(s.ledger).at(-1)!;
    expect(fin.result.tool_error).toContain("230002");
    expect(readFileSync(s.ledger, "utf8")).not.toContain("private sentence");
    expect(schemaErrors(fin)).toEqual([]);
  });

  test("3: lark-cli fails without a clear answer", () => {
    const s = setup("garbage");
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json"], s.env);
    expect(r.code).toBe(3);
    expect(r.json!.outcome).toBe("sent_unconfirmed");
  });

  test("3: success without a message id", () => {
    const s = setup("no-id");
    expect(run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi")], s.env).code).toBe(3);
  });

  for (const [mode, why] of [
    ["readback-fail", "read-back failed"],
    ["wrong-footer", "does not end with this message's footer"],
    ["wrong-chat", "is in chat"],
    ["deleted", "deleted"],
  ] as const) {
    test(`3: sent, but ${mode}`, () => {
      const s = setup(mode);
      const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json", "--confirm-timeout-s", "1"], s.env);
      expect(r.code).toBe(3);
      expect(String(r.json!.reason)).toContain(why);
      expect(r.json!.message_id).toMatch(/^om_/);
      expect(lines(s.ledger).at(-1)!.message_id).toMatch(/^om_/);
    });
  }

  test("3: a hung lark-cli ends inside --timeout-s, uncertain", { timeout: 40_000 }, () => {
    const s = setup("sleep");
    const t0 = Date.now();
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json", "--timeout-s", "15"], s.env, 35_000);
    expect(r.code).toBe(3);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  test("4: confirmed, but the ledger's final line could not be written; the JSON still names the message", () => {
    const s = setup();
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json"], { ...s.env, FAKE_BREAK_LEDGER: s.ledger });
    expect(r.code).toBe(4);
    expect(r.json!.message_id).toMatch(/^om_/);
    expect(r.json!.ledger_written).toBe(false);
  });
});

describe("reply", () => {
  test("0: in thread, under the target", () => {
    const s = setup();
    const r = run(["reply", "--message-id", TARGET_MSG, "--reply-in-thread", "--text-file", body(s.dir, "On it."), "--json"], s.env);
    expect(r.code).toBe(0);
    const argv = JSON.parse(readFileSync(s.env.FAKE_CALLED!, "utf8")) as string[];
    expect(argv.slice(0, 7)).toEqual(["im", "+messages-reply", "--as", "user", "--message-id", TARGET_MSG, "--reply-in-thread"]);
    const fin = lines(s.ledger).at(-1)!;
    expect(fin.target).toEqual({ kind: "message_id", id: TARGET_MSG });
    expect(fin.result.parent_id).toBe(TARGET_MSG);
    expect(fin.result.thread_id).toBeTruthy();
    expect(schemaErrors(fin)).toEqual([]);
  });

  test("3: not stored as a reply to the target; 3: not in a thread", () => {
    const a = setup("not-a-reply");
    expect(run(["reply", "--message-id", TARGET_MSG, "--text-file", body(a.dir, "x")], a.env).code).toBe(3);
    const b = setup("no-thread");
    expect(run(["reply", "--message-id", TARGET_MSG, "--reply-in-thread", "--text-file", body(b.dir, "x")], b.env).code).toBe(3);
  });
});

describe("refused before sending (exit 2, lark-cli never sends)", () => {
  const refusals: Array<[string, string[], string, Record<string, string>?]> = [
    ["a footer in the body", [], "Hi\nvia Claude Code · cc:00000000"],
    ["an lk: ref in the body", [], "see lk:abcdef"],
    ["an im: ref in the body", [], "see im:abcdef"],
    ["a hand-written bot line", [], "Hi\n— Example Bot · bot:a1b2c3d4"],
    ["a markdown-italic footer", [], "Hi\n*via Claude Code · cc:00000000 · lk:abcdef*"],
    ["an empty body", [], "  \n"],
    ["a bad chat id", ["--chat-id", "chat-123"], "Hi"],
    ["--no-footer", ["--no-footer"], "Hi"],
    ["a bot without an id", [], "Hi", { ORCA_BOT_NAME: "Example Bot" }],
    ["a bot without a session", [], "Hi", { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4", CLAUDE_CODE_SESSION_ID: "" }],
    ["--no-footer for a bot", ["--no-footer"], "Hi", { ORCA_BOT_NAME: "Example Bot", ORCA_BOT_ID: "a1b2c3d4" }],
    ["content over 30 KB", [], "x".repeat(31_000)],
  ];
  for (const [name, extra, text, envExtra] of refusals) {
    test(name, () => {
      const s = setup();
      const target = extra.includes("--chat-id") ? [] : ["--chat-id", CHAT];
      const r = run(["send", ...target, ...extra, "--text-file", body(s.dir, text), "--json"], { ...s.env, ...envExtra });
      expect(r.code).toBe(2);
      expect(r.json!.outcome).toBe("refused");
      expect(existsSync(s.env.FAKE_CALLED!)).toBe(false);
      const ls = lines(s.ledger);
      expect(ls.length).toBe(1);
      expect(ls[0]!.result.outcome).toBe("refused");
      expect(schemaErrors(ls[0])).toEqual([]);
    });
  }

  test("usage errors exit 2 with no ledger line: both targets, no target, reply flags on send, text in argv", () => {
    const s = setup();
    const f = body(s.dir, "Hi");
    for (const args of [
      ["send", "--chat-id", CHAT, "--user-id", USER, "--text-file", f],
      ["send", "--text-file", f],
      ["send", "--chat-id", CHAT, "--reply-in-thread", "--text-file", f],
      ["send", "--chat-id", CHAT, "--text", "Hi"],
      ["send", "--chat-id", CHAT],
      ["reply", "--chat-id", CHAT, "--text-file", f],
    ]) {
      expect(run(args, s.env).code).toBe(2);
    }
    expect(existsSync(s.ledger)).toBe(false);
  });

  test("a missing lark-cli is a refusal, with no intent line", () => {
    const s = setup();
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json"], { ...s.env, LARK_SAY_LARK_BIN: join(s.dir, "nope") });
    expect(r.code).toBe(2);
    expect(lines(s.ledger).map((l) => l.result.outcome)).toEqual(["refused"]);
  });
});

describe("bot footer", () => {
  test("via <name> · bot:<8 hex> · cc:<8 hex> · lk:<ref>, from the environment or the flags", () => {
    const s = setup();
    const r = run(
      ["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json", "--bot-name", "Example_Bot", "--bot-id", "a1b2c3d4-0000-4000-8000-000000000000"],
      s.env,
    );
    expect(r.code).toBe(0);
    const sent = JSON.parse(readFileSync(`${s.env.FAKE_CALLED}.stdin`, "utf8"));
    expect(sent.zh_cn.content.at(-1)[0].text).toBe(`via Example_Bot · bot:a1b2c3d4 · cc:00000000 · ${r.json!.ref}`);
    expect(lines(s.ledger).at(-1)!.bot).toEqual({ name: "Example_Bot", id: "a1b2c3d4-0000-4000-8000-000000000000" });
  });
});

describe("dry run", () => {
  test("prints the final text, the post content and the ledger line; sends and writes nothing", () => {
    const s = setup();
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hello."), "--dry-run"], s.env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("DRY RUN: nothing sent");
    expect(r.out).toMatch(/\nHello\.\nvia Claude Code · cc:00000000 · lk:[0-9a-f]{6}\n/);
    expect(r.out).toContain('"style":["italic"]');
    expect(existsSync(s.env.FAKE_CALLED!)).toBe(false);
    expect(existsSync(s.ledger)).toBe(false);
    const j = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hello."), "--dry-run", "--json"], s.env).json!;
    expect(j.outcome).toBe("dry_run");
    expect(String(j.text)).toMatch(/^Hello\.\nvia Claude Code/);
    expect(schemaErrors(j.ledger)).toEqual([]);
  });
});

describe("the ledger never holds the text", () => {
  test("no body appears in the ledger, whatever the outcome", { timeout: 30_000 }, () => {
    const secret = "Unique sentence 7f3a9 that must never be logged anywhere.";
    for (const mode of ["ok", "api-error", "garbage", "wrong-footer"]) {
      const s = setup(mode);
      run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, secret), "--confirm-timeout-s", "1"], s.env);
      expect(readFileSync(s.ledger, "utf8")).not.toContain("7f3a9");
    }
  });
});

/** A send that stopped after its intent line, `minutesAgo` minutes ago. */
function stoppedAttempt(ledger: string, bodyText: string, minutesAgo: number): LarkLedgerLine {
  const ref = "lk:abc123";
  const at = isoWithOffset(new Date(Date.now() - minutesAgo * 60_000));
  const l: LarkLedgerLine = {
    schema: 1,
    at,
    ref,
    mode: "send",
    target: { kind: "chat_id", id: CHAT },
    message_id: null,
    chat_id: CHAT,
    bot: null,
    cc_session: SID,
    context: { item: null, label: null, orca_session: null },
    request: {
      argv: [],
      format: "markdown",
      reply_in_thread: false,
      idempotency_key: STOPPED_IDEM,
      dry_run: false,
      body_sha256: new Bun.CryptoHasher("sha256").update(bodyText).digest("hex"),
      body_length: bodyText.length,
      content_sha256: null,
      content_length: null,
    },
    result: pendingLarkResult("pending"),
    tools: { "lark-say": "1.0.0", "lark-cli": null },
  };
  appendLine(ledger, l);
  return l;
}

describe("crash safety and retries", () => {
  test("a stopped attempt is settled as interrupted; the same text is refused until --resend-after-check, which reuses its ref and key", () => {
    const s = setup();
    mkdirSync(join(s.dir, "ledger"), { recursive: true });
    stoppedAttempt(s.ledger, "Hi", 5);
    const f = body(s.dir, "Hi");
    const r1 = run(["send", "--chat-id", CHAT, "--text-file", f, "--json"], s.env);
    expect(r1.code).toBe(2);
    expect(String(r1.json!.reason)).toContain("lk:abc123");
    expect(existsSync(s.env.FAKE_CALLED!)).toBe(false);
    const settled = lines(s.ledger).filter((l) => l.result.outcome === "interrupted");
    expect(settled.length).toBe(1);
    expect(settled[0]!.result.settled_by).toBe("reconcile");
    const r2 = run(["send", "--chat-id", CHAT, "--text-file", f, "--json", "--resend-after-check"], s.env);
    expect(r2.code).toBe(0);
    expect(r2.json!.ref).toBe("lk:abc123");
    const argv = JSON.parse(readFileSync(s.env.FAKE_CALLED!, "utf8")) as string[];
    expect(argv[argv.indexOf("--idempotency-key") + 1]).toBe(STOPPED_IDEM);
  });

  test("after Lark's idempotency hour, a resend mints a new ref and key", () => {
    const s = setup();
    mkdirSync(join(s.dir, "ledger"), { recursive: true });
    stoppedAttempt(s.ledger, "Hi", 90);
    const r = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Hi"), "--json", "--resend-after-check"], s.env);
    expect(r.code).toBe(0);
    expect(r.json!.ref).not.toBe("lk:abc123");
  });

  test("a different text is a new message and is sent", () => {
    const s = setup();
    mkdirSync(join(s.dir, "ledger"), { recursive: true });
    stoppedAttempt(s.ledger, "Hi", 5);
    expect(run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "Something else")], s.env).code).toBe(0);
  });

  test("the same text after a confirmed send is sent again; --retry-ref of a confirmed one is already_sent", () => {
    const s = setup();
    const f = body(s.dir, "Yes");
    const a = run(["send", "--chat-id", CHAT, "--text-file", f, "--json"], s.env);
    const b = run(["send", "--chat-id", CHAT, "--text-file", f, "--json"], s.env);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(a.json!.ref).not.toBe(b.json!.ref);
    const c = run(["send", "--chat-id", CHAT, "--text-file", f, "--json", "--retry-ref", String(a.json!.ref)], s.env);
    expect(c.code).toBe(0);
    expect(c.json!.outcome).toBe("already_sent");
    expect(c.json!.message_id).toBe(a.json!.message_id);
    const d = run(["send", "--chat-id", CHAT, "--text-file", body(s.dir, "No"), "--json", "--retry-ref", String(a.json!.ref)], s.env);
    expect(d.code).toBe(2);
  });

  test("ledger reconcile settles a stopped attempt; show and path", () => {
    const s = setup();
    mkdirSync(join(s.dir, "ledger"), { recursive: true });
    stoppedAttempt(s.ledger, "Hi", 5);
    const r = run(["ledger", "reconcile", "--json"], s.env);
    expect(r.code).toBe(0);
    expect(r.json!.pending).toBe(0);
    expect(run(["ledger", "path"], s.env).out.trim()).toBe(s.ledger);
    const show = run(["ledger", "show", "--ref", "abc123", "--json"], s.env);
    expect(JSON.parse(show.out.trim()).result.outcome).toBe("interrupted");
    expect(run(["ledger", "show", "--since", "24h"], s.env).out).toContain("lk:abc123");
  });
});

describe("pure parts", () => {
  test("buildPostContent: md body or one text element per line, then the italic footer paragraph", () => {
    const md = JSON.parse(buildPostContent("Hi **x**\n\n", "via Claude Code · lk:abcdef", "markdown"));
    expect(md).toEqual({ zh_cn: { content: [[{ tag: "md", text: "Hi **x**" }], [{ tag: "text", text: "via Claude Code · lk:abcdef", style: ["italic"] }]] } });
    const plain = JSON.parse(buildPostContent("a\n\nb", "F", "plain"));
    expect(plain.zh_cn.content).toEqual([[{ tag: "text", text: "a" }], [{ tag: "text", text: "" }], [{ tag: "text", text: "b" }], [{ tag: "text", text: "F", style: ["italic"] }]]);
  });

  test("parseEnvelope and sentIds: lark-cli's envelope, a raw API body, log lines before the JSON", () => {
    expect(sentIds(parseEnvelope('{"ok":true,"data":{"message_id":"om_1","chat_id":"oc_1"}}'))).toEqual({ messageId: "om_1", chatId: "oc_1" });
    expect(sentIds(parseEnvelope('{"code":0,"msg":"success","data":{"message_id":"om_2"}}'))).toEqual({ messageId: "om_2", chatId: null });
    expect(sentIds(parseEnvelope('{"ok":true,"data":{"code":0,"data":{"message_id":"om_3"}}}')).messageId).toBe("om_3");
    expect(parseEnvelope('note: refreshing token\n{"ok":false,"error":{"type":"api","code":1,"message":"m"}}')!.error).toEqual({ type: "api", code: 1, message: "m" });
    expect(parseEnvelope('{"code":230002,"msg":"out of chat"}')!.error).toEqual({ type: "api", code: 230002, message: "out of chat" });
    expect(parseEnvelope("not json")).toBeNull();
  });

  test("storedText and readBackOf: a stored post, a locale-wrapped post, a text message", () => {
    const footer = "via Claude Code · cc:00000000 · lk:abcdef";
    const post = JSON.stringify({ title: "", content: [[{ tag: "text", text: "Hi " }, { tag: "at", user_id: "ou_x", user_name: "Ann" }], [{ tag: "text", text: footer, style: ["italic"] }]] });
    expect(storedText("post", post, footer)).toEqual({ text: `Hi @Ann\n${footer}`, footerItalic: true });
    const wrapped = JSON.stringify({ en_us: { content: [[{ tag: "text", text: footer, style: ["bold"] }]] } });
    expect(storedText("post", wrapped, footer)).toEqual({ text: footer, footerItalic: false });
    expect(storedText("text", JSON.stringify({ text: `x\n${footer}` }), footer).text).toBe(`x\n${footer}`);
    const env = parseEnvelope(JSON.stringify({ ok: true, data: { items: [{ message_id: "om_1", msg_type: "post", chat_id: "oc_1", body: { content: post } }] } }));
    expect(readBackOf(env, footer)).toMatchObject({ messageId: "om_1", chatId: "oc_1", deleted: false, footerItalic: true });
    expect(readBackOf(parseEnvelope('{"ok":true,"data":{"items":[]}}'), footer)).toBeNull();
  });

  test("classifyLark covers every outcome", () => {
    const footer = "F · lk:abcdef";
    const base = { mode: "send" as const, target: { kind: "chat_id" as const, id: "oc_1" }, replyInThread: false, toolExit: 0, readBackError: null, footer };
    const rb = { messageId: "om_1", msgType: "post", chatId: "oc_1", deleted: false, parentId: null, rootId: null, threadId: null, text: `x\n${footer}`, footerItalic: true };
    const ok = { ok: true, data: { message_id: "om_1" }, error: null };
    expect(classifyLark({ ...base, sent: ok, messageId: "om_1", readBack: rb }).exit).toBe(0);
    expect(classifyLark({ ...base, sent: { ok: false, data: null, error: { type: "api", code: 1, message: "" } }, messageId: null, readBack: null }).exit).toBe(1);
    expect(classifyLark({ ...base, toolExit: null, sent: null, messageId: null, readBack: null }).exit).toBe(3);
    expect(classifyLark({ ...base, sent: ok, messageId: "om_1", readBack: null, readBackError: "x" }).exit).toBe(3);
    expect(classifyLark({ ...base, sent: ok, messageId: "om_1", readBack: { ...rb, messageId: "om_2" } }).exit).toBe(3);
    expect(classifyLark({ ...base, sent: ok, messageId: "om_1", readBack: { ...rb, text: "x" } }).exit).toBe(3);
    const reply = { ...base, mode: "reply" as const, target: { kind: "message_id" as const, id: "om_t" }, replyInThread: true };
    expect(classifyLark({ ...reply, sent: ok, messageId: "om_1", readBack: { ...rb, parentId: "om_t", threadId: "omt_1" } }).exit).toBe(0);
    expect(classifyLark({ ...reply, sent: ok, messageId: "om_1", readBack: { ...rb, parentId: "om_t" } }).exit).toBe(3);
  });

  test("toolError redacts the text; idempotency keys fit Lark's 50 characters and differ per call", () => {
    const text = "Please do not log this sentence.";
    expect(toolError({ ok: false, data: null, error: { type: "api", code: 9, message: `bad: ${text}` } }, "", text)).toBe("api 9: bad: [text]");
    const k1 = idempotencyKey("abcdef");
    expect(k1).toMatch(/^lk-abcdef-[0-9a-f]{16}$/);
    expect(k1.length).toBeLessThanOrEqual(50);
    expect(idempotencyKey("abcdef")).not.toBe(k1);
  });

  test("priorLarkAttempt, usedLarkRefs and reconcileLark on a ledger in memory and on disk", () => {
    const dir = mkdtempSync(join(ROOT, "pure-"));
    const ledger = join(dir, "l.jsonl");
    const l = {
      schema: 1,
      at: isoWithOffset(),
      ref: "lk:00aa11",
      mode: "send",
      target: { kind: "user_id", id: USER },
      message_id: null,
      chat_id: null,
      bot: null,
      cc_session: null,
      context: { item: null, label: null, orca_session: null },
      request: { argv: [], format: "plain", reply_in_thread: false, idempotency_key: null, dry_run: false, body_sha256: "b", body_length: 1, content_sha256: null, content_length: null },
      result: pendingLarkResult("pending"),
      tools: { "lark-say": "1.0.0", "lark-cli": null },
    } as LarkLedgerLine;
    appendLine(ledger, l);
    expect(usedLarkRefs([l])).toEqual(new Set(["00aa11"]));
    const { settled } = reconcileLark(ledger);
    expect(settled.map((x) => x.result.outcome)).toEqual(["interrupted"]);
    const key = { target: `user_id:${USER}`, bodySha: "b", format: "plain" as const, replyInThread: false };
    expect(priorLarkAttempt(readLarkLedger(ledger).lines, key)?.kind).toBe("uncertain");
    expect(priorLarkAttempt(readLarkLedger(ledger).lines, { ...key, format: "markdown" })).toBeNull();
  });

  test("spec is machine-readable JSON with the exit codes, commands and transport; the default budget fits Bash's 120 s", () => {
    const s = setup();
    const spec = JSON.parse(run(["spec"], s.env).out);
    expect(Object.keys(spec.exit_codes)).toEqual(["0", "1", "2", "3", "4"]);
    expect(Object.keys(spec.commands)).toEqual(["send", "reply", "ledger", "spec"]);
    expect(spec.commands.send.flags["text-file"]).toBeDefined();
    expect(spec.commands.send.flags.item).toBeDefined();
    expect(spec.transport.confirm).toContain("/open-apis/im/v1/messages/");
    expect(SPEC.name).toBe("lark-say");
    expect(DEFAULT_TIMEOUT_S).toBeLessThan(120);
  });
});
