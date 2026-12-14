/**
 * Tests for pretooluse-lark-raw-send-guard. They SPAWN THE REAL HOOK and speak the real stdin/stdout protocol. The allow
 * table matters as much as the deny table: agents read Lark chats, send as the bot and preview requests with --dry-run, and
 * a guard that fires on those gets disabled. All ids are made up (oc_/ou_/om_ followed by example characters).
 */

import { describe, expect, it } from "bun:test";
import { findRawLarkSends } from "./lib/lark-raw-send-detector.ts";

const HOOK_PATH = new URL("./pretooluse-lark-raw-send-guard.ts", import.meta.url).pathname;
const MARKER = ["LARK", "RAW", "SEND", "OK"].join("-");

async function bash(command: string) {
  const proc = Bun.spawn(["bun", HOOK_PATH], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
  await proc.stdin.end();
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(stdout);
  return {
    decision: parsed.hookSpecificOutput.permissionDecision as string,
    reason: (parsed.hookSpecificOutput.permissionDecisionReason ?? "") as string,
  };
}

const TABLE: Array<[string, "deny" | "allow"]> = [
  // lark-cli as the user, or with no --as (the default identity can be the user)
  ['lark-cli im +messages-send --as user --chat-id oc_example01 --text "hi"', "deny"],
  ['lark-cli im +messages-send --as=user --user-id ou_example01 --markdown "**hi**"', "deny"],
  ['lark-cli im +messages-send --chat-id oc_example01 --text "hi"', "deny"],
  ["lark-cli im +messages-reply --as user --message-id om_example01 --reply-in-thread --text hi", "deny"],
  ["/opt/homebrew/bin/lark-cli im +messages-reply --message-id om_example01 --text hi", "deny"],
  ["lark-cli api POST /open-apis/im/v1/messages --as user --params '{\"receive_id_type\":\"chat_id\"}' --data @body.json", "deny"],
  ["lark-cli api POST /open-apis/im/v1/messages/om_example01/reply --data @b.json", "deny"],
  ["lark-cli api POST '/open-apis/im/v1/messages?receive_id_type=open_id' --as user --data @b.json", "deny"],
  ['bash -c "lark-cli im +messages-send --as user --chat-id oc_example01 --text hi"', "deny"],
  ["echo ok && lark-cli im +messages-send --as user --chat-id oc_example01 --text hi", "deny"],
  ["for c in oc_example01 oc_example02; do lark-cli im +messages-send --as user --chat-id $c --text hi; done", "deny"],
  ["L=$(which lark-cli); $L im +messages-send --as user --chat-id oc_example01 --text hi", "deny"],
  ["bunx lark-cli im +messages-send --as user --chat-id oc_example01 --text hi", "deny"],
  ["echo 'lark-cli im +messages-send --as user --chat-id oc_example01 --text hi' | bash", "deny"],
  ["ssh host.example.com 'lark-cli im +messages-send --as user --chat-id oc_example01 --text hi'", "deny"],
  ["python3 -c \"import subprocess; subprocess.run(['lark-cli','im','+messages-send','--as','user','--chat-id','oc_x','--text','hi'])\"", "deny"],
  ["node -e \"require('child_process').execSync('lark-cli im +messages-reply --message-id om_x --text hi')\"", "deny"],
  // The owner's older local scripts
  ['node ~/.claude/tools/lark-automation/lark-send.mjs staging "hello"', "deny"],
  ["echo hi | node lark-send.mjs oc_example01", "deny"],
  ['node ~/.claude/tools/lark-automation/lark-msg.mjs send oc_example01 "hello"', "deny"],
  ["bun lark-msg.mjs reply om_example01 hello", "deny"],
  ["node lark-msg.mjs thread om_example01 hello", "deny"],
  ["node lark-msg.mjs quote om_example01 hello", "deny"],
  ["node mcp-call.mjs call im.v1.message.create '{\"data\":{}}'", "deny"],
  ["node mcp-call.mjs call im.v1.message.reply '{\"path\":{}}'", "deny"],
  // Passes: the bot, dry runs, help, reads, forwards and recalls, the sender, mentions
  ['lark-cli im +messages-send --as bot --chat-id oc_example01 --text "build done"', "allow"],
  ["lark-cli im +messages-reply --as=bot --message-id om_example01 --text ok", "allow"],
  ['lark-cli im +messages-send --as user --chat-id oc_example01 --text "hi" --dry-run', "allow"],
  ["lark-cli im +messages-send --help", "allow"],
  ["lark-cli api GET /open-apis/im/v1/messages/om_example01 --as user", "allow"],
  ["lark-cli im +chat-messages-list --chat-id oc_example01", "allow"],
  ["lark-cli api POST /open-apis/im/v1/messages --as bot --data @b.json", "allow"],
  ["lark-cli api POST /open-apis/im/v1/messages --as user --data @b.json --dry-run", "allow"],
  ["lark-cli api POST /open-apis/im/v1/chats --as user --data @b.json", "allow"],
  ["lark-cli schema im.messages.patch", "allow"],
  ["lark-cli auth status", "allow"],
  ['node lark-send.mjs --dry staging "hello"', "allow"],
  ["node lark-msg.mjs send oc_example01 hello --dry", "allow"],
  ["node lark-msg.mjs recall om_example01", "allow"],
  ["node lark-msg.mjs fwd om_example01 oc_example02", "allow"],
  ["node mcp-call.mjs list", "allow"],
  ["node lark-draft.mjs staging", "allow"],
  ['bun "$(cc-plugin-root tlg)/scripts/lark-say.ts" send --chat-id oc_example01 --text-file body.md --item 42', "allow"],
  ["bun plugins/tlg/scripts/lark-say.ts reply --message-id om_example01 --reply-in-thread --text-file b.md --dry-run", "allow"],
  ['git commit -m "docs: never call lark-cli im +messages-send --as user directly; use lark-say"', "allow"],
  ['grep -rn "+messages-send" plugins/', "allow"],
  ['echo "use lark-say, not lark-send.mjs"', "allow"],
  ["cat > notes.md <<'EOF'\nlark-cli im +messages-send --as user is denied\nEOF", "allow"],
  ["python3 -c \"print('lark-cli im +messages-send --as user')\"", "allow"],
  ["python3 -c \"import subprocess; subprocess.run(['lark-cli','im','+messages-send','--as','bot','--chat-id','oc_x','--text','hi'])\"", "allow"],
];

describe("the guard table (spawned hook)", () => {
  for (const [command, expected] of TABLE) {
    it(`${expected}: ${command.split("\n")[0]}`, async () => {
      const r = await bash(command);
      expect(r.decision).toBe(expected);
      if (expected === "deny") {
        expect(r.reason).toContain("lark-say");
        expect(r.reason).toContain(MARKER);
      }
    });
  }

  it("has at least 15 rows each way", () => {
    expect(TABLE.filter((t) => t[1] === "deny").length).toBeGreaterThanOrEqual(15);
    expect(TABLE.filter((t) => t[1] === "allow").length).toBeGreaterThanOrEqual(15);
  });
});

describe("escape hatch", () => {
  it("a reason of 10+ characters passes the command", async () => {
    expect((await bash(`lark-cli im +messages-send --as user --chat-id oc_example01 --text hi  # ${MARKER}: owner asked for a raw test send`)).decision).toBe("allow");
  });
  it("a bare marker or a short reason does not", async () => {
    expect((await bash(`lark-cli im +messages-send --as user --chat-id oc_example01 --text hi  # ${MARKER}`)).decision).toBe("deny");
    expect((await bash(`lark-cli im +messages-send --as user --chat-id oc_example01 --text hi  # ${MARKER}: short`)).decision).toBe("deny");
  });
});

describe("detector", () => {
  it("names the route", () => {
    expect(findRawLarkSends("lark-cli im +messages-send --as user --chat-id oc_x --text y").map((f) => f.route)).toEqual(["lark-cli im +messages-send --as user"]);
    expect(findRawLarkSends("lark-cli im +messages-reply --message-id om_x --text y")[0]!.route).toContain("no --as");
    expect(findRawLarkSends("node lark-msg.mjs send oc_x hi").map((f) => f.route)).toEqual(["lark-msg.mjs send"]);
    expect(findRawLarkSends("").length).toBe(0);
  });
});
