/**
 * Tests for pretooluse-imessage-raw-send-guard. They SPAWN THE REAL HOOK and speak the real stdin/stdout protocol. The
 * allow table matters as much as the deny table: agents read chat.db and `imsg history` constantly, and a guard that
 * fires on reading gets disabled. Test numbers are 555-01xx and addresses example.com.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRawImessageSends } from "./lib/imessage-raw-send-detector.ts";

const HOOK_PATH = new URL("./pretooluse-imessage-raw-send-guard.ts", import.meta.url).pathname;
const MARKER = ["IMSG", "RAW", "SEND", "OK"].join("-");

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

const scpt = join(mkdtempSync(join(tmpdir(), "imsg-guard-")), "send.applescript");
writeFileSync(scpt, 'tell application "Messages"\n  send "hi" to buddy "+15555550101" of (service 1 whose service type is iMessage)\nend tell\n');

// [command, expected] — the table the task asks for (at least 15 rows; both directions).
const TABLE: Array<[string, "deny" | "allow"]> = [
  // Raw sends
  ['imsg send --to +15555550101 --text "hi"', "deny"],
  ["/opt/homebrew/bin/imsg send --to +15555550101 --text hi --json", "deny"],
  ['IMSG_X=1 imsg send --to someone@example.com --text "hi"', "deny"],
  ['env FOO=1 imsg send --to +15555550101 --text "hi"', "deny"],
  ['bash -c \'imsg send --to +15555550101 --text "hi"\'', "deny"],
  ['sh -c "imsg send --to +15555550101 --text hi"', "deny"],
  ['cat body.txt | xargs -0 imsg send --to +15555550101 --text', "deny"],
  ['echo ok && imsg send --chat-id 42 --text "hi"', "deny"],
  ['out=$(imsg send --to +15555550101 --text "hi" --json)', "deny"],
  ['imsg send-rich --to +15555550101 --text "hi" --reply-to X', "deny"],
  ['imsg send-attachment --to +15555550101 --file a.png', "deny"],
  ['imsg poll --to +15555550101 --question "lunch?"', "deny"],
  ['imsg send --to +15555550101 --text "--help"', "deny"],
  ['ssh host.example.com \'imsg send --to +15555550101 --text hi\'', "deny"],
  ["imessage-reply --to +15555550101 --reply-to-last-incoming --text hi", "deny"],
  ["~/.claude/tools/bin/imessage-reply --to +15555550101 --reply-to-guid G --text-file b.txt --json", "deny"],
  ['osascript -e \'tell application "Messages" to send "hi" to buddy "+15555550101"\'', "deny"],
  ["osascript -e 'tell application id \"com.apple.iChat\"' -e 'send \"hi\" to buddy \"x\"' -e 'end tell'", "deny"],
  [`osascript ${scpt}`, "deny"],
  ["osascript <<'EOF'\ntell application \"Messages\"\nsend \"hi\" to buddy \"+15555550101\"\nend tell\nEOF", "deny"],
  ['echo \'tell application "Messages" to send "hi" to buddy "x"\' | osascript', "deny"],
  ["osascript -l JavaScript -e \"Application('Messages').send('hi', {to: Application('Messages').buddies['x']})\"", "deny"],
  ['shortcuts run "Send iMessage" -i body.txt', "deny"],
  ['shortcuts run "Text Mom"', "deny"],
  ["python3 -c \"import subprocess; subprocess.run(['imsg','send','--to','+15555550101','--text','hi'])\"", "deny"],
  ["node -e \"require('child_process').execFileSync('imsg', ['send', '--to', 'x', '--text', 'hi'])\"", "deny"],
  ["python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['imsg', 'send', '--to', 'x', '--text', 'hi'])\nEOF", "deny"],
  // Review of PR 61: bypasses that must be denied
  ['osascript -e \'tell app "Messages" to send "hi" to buddy "x"\'', "deny"],
  ["osascript -e \"tell app \\\"Messages\\\" to send \\\"hi\\\" to buddy \\\"x\\\"\"", "deny"],
  ["osascript -e 'tell application id \"com.apple.MobileSMS\" to send \"hi\" to buddy \"x\"'", "deny"],
  ["uv run python -c \"import subprocess; subprocess.run(['imsg','send','--to','x','--text','hi'])\"", "deny"],
  ["uv run --with requests python3 -c \"import subprocess; subprocess.check_output(['imsg', 'send', '--to', 'x'])\"", "deny"],
  ["npx -y tsx -e \"require('child_process').execSync('imsg send --to x --text hi')\"", "deny"],
  ["$(which imsg) send --to +15555550101 --text hi", "deny"],
  ["`which imsg` send --to +15555550101 --text hi", "deny"],
  ["X=imsg; $X send --to +15555550101 --text hi", "deny"],
  ["alias s=imsg; s send --to +15555550101 --text hi", "deny"],
  ["echo 'imsg send --to +15555550101 --text hi' | bash", "deny"],
  ["printf '%s' 'imsg send --to x --text hi' | sh", "deny"],
  ['eval "imsg send --to +15555550101 --text hi"', "deny"],
  ["python3 <<'E'\nimport subprocess\nsubprocess.run(['imsg', 'send', '--to', 'x', '--text', 'hi'])\nE", "deny"],
  ["node <<'E'\nrequire('child_process').execFileSync('imsg', ['send', '--to', 'x', '--text', 'hi'])\nE", "deny"],
  ["find . -name '*.txt' -exec imsg send --to x --file {} \\;", "deny"],
  ["watch -n 60 imsg send --to +15555550101 --text hi", "deny"],
  ["bun -e \"Bun.spawnSync(['osascript','-e','tell application \\\"Messages\\\" to send \\\"hi\\\" to buddy \\\"x\\\"'])\"", "deny"],
  ['shortcuts run -i in.txt "Send Message"', "deny"],
  ["echo 'tell application \"Messages\" to send \"hi\" to buddy \"x\"' > /tmp/s.scpt && osascript /tmp/s.scpt", "deny"],
  ['imessage-reply --to +15555550101 --reply-to-last-incoming --text "--dry-run"', "deny"],
  ["imsg edit --chat-id 42 --guid G --text 'new text'", "deny"],
  ["imsg react --chat-id 42 --guid G --reaction like", "deny"],
  ["imsg tapback --chat-id 42 --guid G --type love", "deny"],
  ["imsg typing --chat-id 42", "deny"],
  ["imsg unsend --chat-id 42 --guid G", "deny"],
  ["imsg notify-anyways --guid G", "deny"],
  ["imsg chat-create --to +15555550101", "deny"],
  ["imsg send --to=+15555550101 --text=--help", "deny"],
  // Review of PR 61: false denies that must pass
  ["python3 -c \"print('use imsg-say, not imsg send')\"", "allow"],
  ['shortcuts run "Text Expander Refresh"', "allow"],
  ["imsg rpc --help", "allow"],
  ["echo 'run imsg history' | cat", "allow"],
  ["uv run python -c \"print(1)\"", "allow"],
  ["find . -name '*.md' -exec grep -l 'imsg send' {} \\;", "allow"],
  // Re-review of PR 61: compound bodies, quoted lookups and variables, quoting and wrapper forms
  ["for h in +15555550101 +15555550102; do imsg send --to \"$h\" --text hi; done", "deny"],
  ["while read h; do imsg send --to \"$h\" --text hi; done < handles.txt", "deny"],
  ["until imsg send --to +15555550101 --text hi; do sleep 5; done", "deny"],
  ["if true; then imsg send --to +15555550101 --text hi; fi", "deny"],
  ["if false; then :; else imsg send --to +15555550101 --text hi; fi", "deny"],
  ["case x in x) imsg send --to +15555550101 --text hi;; esac", "deny"],
  ["{ imsg send --to +15555550101 --text hi; }", "deny"],
  ["( imsg send --to +15555550101 --text hi )", "deny"],
  ["! imsg send --to +15555550101 --text hi", "deny"],
  ["\"$(command -v imsg)\" send --to +15555550101 --text hi", "deny"],
  ["IM=$(which imsg); \"$IM\" send --to +15555550101 --text hi", "deny"],
  ["IM=\"$(command -v imsg)\"; $IM send --to +15555550101 --text hi", "deny"],
  ["'im'sg send --to +15555550101 --text hi", "deny"],
  ["i\\msg send --to +15555550101 --text hi", "deny"],
  ["echo send --to +15555550101 --text hi | xargs imsg", "deny"],
  ["script -q /dev/null imsg send --to +15555550101 --text hi", "deny"],
  ["parallel imsg send --to {} --text hi ::: +15555550101 +15555550102", "deny"],
  ["deno eval \"new Deno.Command('imsg', { args: ['send', '--to', 'x', '--text', 'hi'] }).outputSync()\"", "deny"],
  ["for c in 1 2; do imsg history --chat-id $c --limit 5; done", "allow"],
  ["if [ -f x ]; then imsg chats --limit 5; fi", "allow"],
  ["{ imsg chats; imsg history --chat-id 1; }", "allow"],
  ["xargs -n1 imsg history --chat-id < ids.txt", "allow"],
  ["parallel imsg history --chat-id {} ::: 1 2", "allow"],
  ["script -q /dev/null imsg chats", "allow"],
  ["while read id; do sqlite3 -readonly ~/Library/Messages/chat.db \"select text from message where ROWID=$id\"; done < ids", "allow"],
  // Read-only and the sender itself
  ["imsg history --chat-id 50 --limit 20 --json", "allow"],
  ["imsg chats --limit 10 --json", "allow"],
  ["imsg watch --chat-id 50 --json", "allow"],
  ["imsg group --chat-id 42", "allow"],
  ["imsg send --help", "allow"],
  ["imsg --version", "allow"],
  ["imessage-reply --to +15555550101 --reply-to-last-incoming --text hi --dry-run", "allow"],
  ["imessage-reply --help=json", "allow"],
  ["sqlite3 -readonly ~/Library/Messages/chat.db \"select ROWID, guid, text from message order by ROWID desc limit 5\"", "allow"],
  ['sqlite3 ~/Library/Messages/chat.db "select * from message where text like \'%imsg send%\'"', "allow"],
  ['bun "$(cc-plugin-root tlg)/scripts/imsg-say.ts" send --to +15555550101 --text-file body.txt --item 42', "allow"],
  ["bun plugins/tlg/scripts/imsg-say.ts reply --to-guid ABC --text-file body.txt --dry-run", "allow"],
  ["imsg-say send --to +15555550101 --text-file body.txt", "allow"],
  ['git commit -m "docs: never call imsg send directly; use imsg-say"', "allow"],
  ['grep -rn "imsg send" scripts/', "allow"],
  ["rg 'imessage-reply' ~/.claude/tools", "allow"],
  ['echo "use imsg send only through imsg-say"', "allow"],
  ["cat > notes.md <<'EOF'\nimsg send --to x --text y is denied by the guard\nEOF", "allow"],
  ['osascript -e \'tell application "Messages" to get name of every chat\'', "allow"],
  ['osascript -e \'tell application "Finder" to send\'', "allow"],
  ['shortcuts run "Resize Image"', "allow"],
  ["shortcuts list", "allow"],
  ["python3 -c \"print('hello')\"", "allow"],
];

describe("the guard table (spawned hook)", () => {
  for (const [command, expected] of TABLE) {
    it(`${expected}: ${command.split("\n")[0]}`, async () => {
      const r = await bash(command);
      expect(r.decision).toBe(expected);
      if (expected === "deny") {
        expect(r.reason).toContain("imsg-say");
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
    expect((await bash(`imsg send --to +15555550101 --text hi  # ${MARKER}: operator asked for a raw test send`)).decision).toBe("allow");
  });
  it("a bare marker or a short reason does not", async () => {
    expect((await bash(`imsg send --to +15555550101 --text hi  # ${MARKER}`)).decision).toBe("deny");
    expect((await bash(`imsg send --to +15555550101 --text hi  # ${MARKER}: short`)).decision).toBe("deny");
  });
});

describe("never blocks on a special file", () => {
  it("a FIFO named as an osascript script is not read; the hook answers at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "imsg-guard-fifo-"));
    const fifo = join(dir, "p");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const t0 = Date.now();
    const r = await bash(`osascript ${fifo}`);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.decision).toBe("allow");
    expect(findRawImessageSends(`osascript ${fifo}`)).toEqual([]);
    expect(findRawImessageSends("osascript /dev/zero")).toEqual([]);
  });
});

describe("detector", () => {
  it("names the route", () => {
    expect(findRawImessageSends("imsg send --to x --text y").map((f) => f.route)).toEqual(["imsg send"]);
    expect(findRawImessageSends("imessage-reply --to x --text y").map((f) => f.route)).toEqual(["imessage-reply"]);
    expect(findRawImessageSends("").length).toBe(0);
  });
});
