/** Where the bot starts Claude (lib/claude-start.ts). The real SDK starts a stand-in program; no model, no mail, no network. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAgentQuery } from "./lib/agent-router.ts";
import { claudeOptions, setClaudeStart } from "./lib/claude-start.ts";
import { registerCommands } from "./lib/commands.ts";
import { setMailFilter } from "./lib/mail-filter.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-start-")));
const folder = join(dir, "empty");
const seen = join(dir, "seen");
mkdirSync(folder);
const program = (name: string, text: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(dir, name), 0o755);
  return join(dir, name);
};
/** Where the plugin counts its failures in a row; a refused start is one. */
const FAILURES = "/tmp/gmail-commander-agent-circuit.json";
const settings: Record<string, string> = {
  AUDIT_DIR: join(dir, "audit"), GMAIL_OP_UUID: "none", HAIKU_MODEL: "made-up", SECRET_OF_THE_SERVICE: "made-up",
  GMAIL_CLI_BIN: program("gmail", `echo '[{"id":"m1","threadId":"t1","from":"ann@example.org","subject":"Plan","date":"today","snippet":"made-up"}]'`),
  CLAUDE_BIN: program("claude", [
    `{ pwd; env; } > '${seen}'`,
    `echo '{"type":"assistant","message":{"content":[{"type":"text","text":"made-up answer"}]},"session_id":"s","parent_tool_use_id":null,"uuid":"u"}'`,
    `echo '{"type":"result","subtype":"success","is_error":false,"result":"made-up answer","session_id":"s","uuid":"v"}'`,
    "cat >/dev/null", // until the SDK closes its side, as Claude does
  ].join("\n")),
};
const saved = Object.keys(settings).map((n) => [n, process.env[n]] as const);
Object.assign(process.env, settings);
beforeEach(() => {
  setMailFilter(undefined);
  setClaudeStart(undefined);
  rmSync(seen, { force: true });
  rmSync(FAILURES, { force: true });
});
afterAll(() => {
  setClaudeStart(undefined);
  for (const [n, v] of saved) v === undefined ? delete process.env[n] : (process.env[n] = v);
  rmSync(FAILURES, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

const shown: string[] = [];
const say = async (...a: unknown[]) => (shown.push(String(a.find((x) => typeof x === "string"))), { message_id: 1 });
const state = { incrementAgentQueries() {}, incrementAgentFailed() {}, incrementCommands() {}, incrementDigests() {}, save() {} };
const ctx = (text: string) => ({ reply: say, api: { editMessageText: say }, chat: { id: 1 }, from: { id: 1 }, message: { text }, match: "" }) as never;
function command(name: string): (c: never) => Promise<void> {
  let found: ((c: never) => Promise<void>) | undefined;
  registerCommands({ command: (n: string, f: typeof found) => void (n === name && (found = f)), hears() {}, use() {} } as never, state as never, "1" as never);
  return found!;
}
const WAYS: Array<[string, () => Promise<void>]> = [
  ["a free question", () => handleAgentQuery(ctx("what is new?"), "what is new?", state as never)],
  ["/digest", () => command("digest")(ctx("/digest"))],
];

describe("each Claude of the bot", () => {
  test.each(WAYS)("%s: starts in the folder of the caller, with the caller's variables only", async (_name, act) => {
    setClaudeStart(() => ({ cwd: folder, env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home") } }));
    await act();
    const [where, ...variables] = readFileSync(seen, "utf-8").trim().split("\n");
    expect(where).toBe(folder);
    expect(variables).toContain(`HOME=${join(dir, "home")}`);
    expect(variables.join("\n")).not.toContain("SECRET_OF_THE_SERVICE");
  });
  test.each(WAYS)("%s: is not started when the caller refuses", async (_name, act) => {
    setClaudeStart(() => { throw new Error("the folder is not empty"); });
    await act();
    expect(existsSync(seen)).toBe(false);
    expect(shown.at(-1)).toContain("the folder is not empty");
  });
  test("without a caller's rule nothing changes", () => {
    expect(claudeOptions()).toEqual({ pathToClaudeCodeExecutable: settings.CLAUDE_BIN! });
  });
});

test("every query() of the bot takes its options from claudeOptions()", () => {
  const files = ["bot.ts", ...readdirSync(join(import.meta.dir, "lib")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `lib/${f}`).sort()];
  const code = files.map((f) => [f, new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(join(import.meta.dir, f), "utf-8"))] as const);
  const using = code.filter(([, t]) => /claude-agent-sdk/.test(t)).map(([f]) => f);
  expect(using).toEqual(["lib/agent-router.ts", "lib/commands.ts"]);
  for (const [f, t] of code) {
    const calls = t.match(/\b(?:query|ask)\(\{/g)?.length ?? 0;
    expect([f, t.match(/\.\.\.claudeOptions\(\)/g)?.length ?? 0]).toEqual([f, calls]);
  }
});
