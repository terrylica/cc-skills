// The sender guard: what an agent starts itself. Made-up names only; nothing here is run, only judged.
// GMAIL-SEND-OK: the send calls below are fixture strings that the guard has to refuse; this test runs none of them.
//
// Run: bun test plugins/gmail-commander/hooks/mail-sender-guard.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";
import { check, segmentsOf } from "./mail-sender-guard.ts";

const RULES = "rule club\nsender-domain club.example\nrecipient-domain club.example\nrecipient-address bob@example.org\n";
const { rules } = parseSenderRules(RULES);
const dir = mkdtempSync(join(tmpdir(), "mail-sender-guard-"));
const home = join(dir, "home");
mkdirSync(join(home, ".claude", "tools"), { recursive: true });
writeFileSync(join(home, ".claude", "tools", "mail-sender-rules.txt"), RULES);
const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), name);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bash = async (command: string) => (await check({ tool: "Bash", input: { command }, cwd: dir }, rules)).deny;
const tool = async (name: string, input: Record<string, unknown>) => (await check({ tool: name, input, cwd: dir }, rules)).deny;
const raw = (head: string) => Buffer.from(`${head}\r\nSubject: s\r\n\r\nhello there`).toString("base64url");

// What `$(cc-plugin-root gmail-commander)` means is read from Claude Code's record of installed plugins: here this checkout.
const CONFIG = mkdtempSync(join(tmpdir(), "sender-guard-config-"));
mkdirSync(join(CONFIG, "plugins"));
writeFileSync(join(CONFIG, "plugins/installed_plugins.json"), JSON.stringify({ plugins: { "gmail-commander@cc-skills": [{ installPath: join(import.meta.dir, "..") }] } }));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const DRAFT = 'bun "$(cc-plugin-root gmail-commander)/scripts/gmail-draft.ts" --account a --body b.md';
const CLI = '"$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail"';
const PY = (from: string, to: string) => `import smtplib\nfrom email.mime.text import MIMEText\nm = MIMEText("hi")\nm["From"] = "${from}"\nm["To"] = "${to}"\nsmtplib.SMTP("localhost").send_message(m)\n`;
file("bad.py", PY("me@example.net", "pat@club.example"));
file("good.py", PY("me@club.example", "pat@club.example"));
file("other.py", PY("me@example.net", "x@example.com"));
file("unread.py", 'import smtplib\nm["From"] = sender\nsend("pat@club.example")\n');
file("args.py", 'import smtplib, sys\nmsg["From"] = "me@example.net"\nmsg["To"] = sys.argv[1]\n');
file("mail.txt", "From: me@example.net\nTo: pat@club.example\n\nhi\n");
file("payload.json", JSON.stringify({ message: { raw: raw("From: me@example.net\r\nTo: pat@club.example") } }));
file("send.sh", "#!/bin/bash\ngws gmail +send --to pat@club.example --subject s --body b\n");

const REFUSED: Record<string, string> = {
  "the draft tool, default sender": `${DRAFT} --from 'Me <me@example.net>' --to 'Pat <Pat@Club.example>'`,
  "the draft tool, Cc": `${DRAFT} --from me@example.net --to x@example.com --cc=pat@club.example`,
  "the draft tool, no sender": `${DRAFT} --to pat@club.example`,
  "the draft tool, sender in a variable nobody set": `${DRAFT} --from "$ME" --to pat@club.example`,
  "gmail draft": `${CLI} draft --to pat@club.example --from me@example.net --subject s --body b`,
  "gmail draft-update": `${CLI} draft-update r1 --to bob+x@example.org --subject s --body b`,
  "gws +send, and no sender helps": "gws gmail +send --to pat@club.example --from me@club.example --subject s --body b",
  "gws to a variable set before": "TO=pat@club.example; gws gmail +send --to $TO --subject s --body b",
  "gws to a variable nobody set": 'gws gmail +send --to "$TO" --subject s --body b',
  "gws +reply, recipients unseen": "gws gmail +reply --message-id 18ab --body b",
  "gws raw": `gws gmail users drafts create --params '{"userId":"me"}' --json '{"message":{"raw":"${raw("To: pat@club.example")}"}}'`,
  "gws raw, unseen": `gws gmail users messages send --params '{"userId":"me"}' --json "$(cat m.json)"`,
  "gws in a pipe and a substitution": "echo x | ID=$(gws gmail +send --to pat@club.example --subject s --body b)",
  "gws calendar": "gws calendar +insert --summary s --start a --end b --attendee pat@club.example",
  "gws drive": `gws drive permissions create --params '{"fileId":"f"}' --json '{"role":"reader","type":"user","emailAddress":"pat@club.example"}'`,
  gam: "gam user me@example.net sendemail recipient pat@club.example subject s message m",
  "gam, no sender": "gam sendemail pat@club.example subject s message m",
  "gam calendar": "gam user me@example.net add event primary attendee pat@club.example summary s",
  "gam share with a mail": "gam user me@example.net add drivefileacl f user pat@club.example role reader sendemail",
  curl: `curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/drafts -d '{"message":{"raw":"${raw("From: me@example.net\r\nTo: pat@club.example")}"}}'`,
  "curl from a file": "curl -sS https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send -d @payload.json",
  "curl, a draft by its id": `curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/drafts/send -d '{"id":"r1"}'`,
  "curl smtp": "curl smtp://mx.example.net --mail-from me@example.net --mail-rcpt pat@club.example -T mail.txt",
  "curl to a mail service": `curl https://api.resend.com/emails -d '{"from":"me@example.net","to":"pat@club.example"}'`,
  "curl to Google's connection": `curl https://gmailmcp.googleapis.com/mcp/v1 -d '{"method":"tools/call","params":{"name":"create_draft","arguments":{"to":["pat@club.example"]}}}'`,
  sendmail: "sendmail -t <<EOF\nFrom: me@example.net\nTo: pat@club.example\n\nhi\nEOF",
  "sendmail from a pipe": "cat mail.txt | /usr/sbin/sendmail -t",
  mail: "echo hi | mail -s hello pat@club.example",
  "osascript Mail": `osascript -e 'tell application "Mail" to make new outgoing message with properties {subject:"s"}' -e 'make new to recipient with properties {address:"pat@club.example"}'`,
  "osascript Outlook": `osascript <<'EOF'\ntell application "Microsoft Outlook"\nset m to make new outgoing message\nmake new recipient at m with properties {email address:{address:"pat@club.example"}}\nend tell\nEOF`,
  "osascript Calendar": `osascript -e 'tell application "Calendar" to make new attendee with properties {email:"pat@club.example"}'`,
  mailto: "open 'mailto:pat@club.example?subject=hi'",
  "mailto, encoded": "open 'mailto:x%40example.com?cc=pat%40club.example'",
  "a Gmail compose link": "open 'https://mail.google.com/mail/?view=cm&fs=1&to=pat@club.example'",
  "an Outlook compose link": "orca goto 'https://outlook.office.com/mail/deeplink/compose?to=pat%40club.example'",
  "orca google": "orca google gmail send --to pat@club.example --subject s --body b",
  "orca google calendar": "orca google calendar create --title t --attendees pat@club.example",
  m365: "m365 outlook mail send --to pat@club.example --subject s --bodyContents b",
  "python, a script": "python3 bad.py",
  "python, the sender is read at run time": "uv run python unread.py",
  "python, the recipient is an argument": "python3 args.py pat@club.example",
  "python inline": `python3 -c '${PY("me@example.net", "pat@club.example")}'`,
  "a script written and run at once": `cat > made.py <<'EOF'\n${PY("me@example.net", "pat@club.example")}EOF\npython3 made.py`,
  "a shell script": "bash send.sh",
  "a shell in a shell": `bash -c "gws gmail +send --to pat@club.example --subject s --body b"`,
  "another computer": "ssh host 'gws gmail +send --to pat@club.example --subject s --body b'",
  "a floating terminal": "orca-float run --title t -- gws gmail +send --to pat@club.example --subject s --body b",
  "after a cd and with wrappers": "cd /tmp && env A=b timeout 20 gws gmail +send --to pat@club.example --subject s --body b",
  "a program that is looked up": "$(which gws) gmail +send --to pat@club.example --subject s --body b",
  "behind the flags of a runner": "uv run --with requests python bad.py",
  "a browser script": `node -e "await page.goto('https://mail.google.com/mail/u/0/'); await page.fill('[name=to]', 'pat@club.example')"`,
};
const ALLOWED: Record<string, string> = {
  "the draft tool, allowed sender": `${DRAFT} --from 'Me <me@club.example>' --to 'Pat <pat@club.example>'`,
  "the draft tool, others": `${DRAFT} --from me@example.net --to x@example.com`,
  "gmail draft, allowed sender": `${CLI} draft --to pat@club.example --from me@club.example --subject s --body b`,
  "gmail draft, a covered name only in the text": `${CLI} draft --to x@example.com --from me@example.net --subject s --body 'ask pat@club.example'`,
  "gmail search": `${CLI} search "from:pat@club.example"`,
  "gmail drafts": `${CLI} drafts --json`,
  "gws, others": "gws gmail +send --to x@example.com --subject s --body b",
  "gws reads": `gws gmail users messages list --params '{"userId":"me","q":"from:pat@club.example"}'`,
  "gws help": "gws gmail +send --help",
  "gws labels": `gws gmail users messages modify --params '{"userId":"me","id":"1"}' --json '{"addLabelIds":["X"]}'`,
  "gws calendar of an allowed address": "gws calendar +insert --calendar me@club.example --summary s --start a --end b --attendee pat@club.example",
  "gws drive without a notice": `gws drive permissions create --params '{"fileId":"f","sendNotificationEmail":false}' --json '{"emailAddress":"pat@club.example"}'`,
  "gam, allowed sender": "gam user me@club.example sendemail recipient pat@club.example subject s message m",
  "gam reads": "gam info user pat@club.example",
  "gam changes a group": "gam update group team@club.example add member pat@club.example",
  "gam share without a mail": "gam user me@example.net add drivefileacl f user pat@club.example role reader",
  "curl reads": "curl 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from:pat@club.example'",
  "curl smtp, allowed sender": "curl smtp://mx.club.example --mail-from me@club.example --mail-rcpt pat@club.example -T note.txt",
  "sendmail, allowed sender": "sendmail -t <<EOF\nFrom: Me <me@club.example>\nTo: pat@club.example\n\nhi\nEOF",
  "mail, others": "echo hi | mail -s hello x@example.com",
  "osascript, allowed sender": `osascript -e 'tell application "Mail" to make new outgoing message with properties {sender:"Me <me@club.example>"}' -e 'make new to recipient with properties {address:"pat@club.example"}'`,
  "osascript, no mail": `osascript -e 'display dialog "pat@club.example"'`,
  "mailto, others": "open 'mailto:x@example.com'",
  "a Gmail search page": "open 'https://mail.google.com/mail/u/0/#search/from%3Apat%40club.example'",
  "python, allowed sender": "python3 good.py",
  "python, others": "python3 other.py",
  "text in a commit": `git commit -m "sendmail to pat@club.example from me@example.net; gws gmail +send --to pat@club.example"`,
  "text in an issue": `gh issue create --title t --body "mailto:pat@club.example smtplib"`,
  "a search": "rg 'gws gmail .send --to pat@club.example' .",
  "a note": "cat > note.md <<'EOF'\ngws gmail +send --to pat@club.example\nEOF",
  "an echo": "echo 'mailto:pat@club.example'",
  "ssh to a host of theirs": "ssh admin@host.club.example uptime",
  "git of theirs": "git clone git@code.club.example:a/b.git && bun test",
};
describe("commands", () => {
  for (const [name, c] of Object.entries(REFUSED)) test(`refuses: ${name}`, async () => expect(await bash(c)).toBe(true));
  for (const [name, c] of Object.entries(ALLOWED)) test(`allows: ${name}`, async () => expect(await bash(c)).toBe(false));
});

describe("tools", () => {
  const no: Array<[string, Record<string, unknown>]> = [
    ["mcp__claude_ai_Gmail__create_draft", { to: ["pat@club.example"], subject: "s", body: "b" }],
    ["mcp__claude_ai_Gmail__create_draft", { to: ["pat@club.example"], from: "me@club.example", body: "b" }],
    ["mcp__gmail__create_draft", { to: ["x@example.com"], bcc: ["Pat <PAT@club.example>"] }],
    ["mcp__gmail__create_draft", { to: ["x@example.com"], replyToMessageId: "18ab", body: "b" }],
    ["mcp__gmail__send_draft", { draftId: "r1" }],
    ["mcp_gmail_send_email", { to: "pat@club.example" }],
    ["google.gmail.send", { to: ["pat@club.example"] }],
    ["mcp__orca__google_gmail_draft", { to: ["pat@club.example"] }],
    ["GMAIL_SEND_EMAIL", { recipient_email: "pat@club.example" }],
    ["mcp__composio__MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "pat@club.example" } }] }],
    ["mcp__outlook__sendMail", { toRecipients: [{ emailAddress: { address: "x@example.com" } }], ccRecipients: [{ emailAddress: { address: "pat@club.example" } }] }],
    ["mcp__calendar__create_event", { summary: "s", attendees: [{ email: "pat@club.example" }] }],
    ["mcp__google_drive__share_file", { fileId: "f", email: "pat@club.example" }],
    ["mcp__playwright__browser_navigate", { url: "https://mail.google.com/mail/?view=cm&to=pat%40club.example" }],
    ["mcp__playwright__browser_run_code", { code: "async (page) => { await page.goto('https://mail.google.com/'); await page.fill('#to', 'pat@club.example') }" }],
    ["mcp__node_repl__js", { code: 'const t = nodemailer.createTransport({}); await t.sendMail({ from: "me@example.net", to: "pat@club.example" })' }],
    ["run_shell_command", { command: "gws gmail +send --to pat@club.example --subject s --body b" }],
    ["exec_command", { cmd: "gws gmail +send --to pat@club.example --subject s --body b", workdir: "/tmp" }],
    ["shell", { command: ["bash", "-lc", "gws gmail +send --to pat@club.example --subject s --body b"] }],
    ["Write", { file_path: "a.py", content: PY("me@example.net", "pat@club.example") }],
    ["apply_patch", { command: `*** Begin Patch\n*** Add File: a.py\n${PY("me@example.net", "pat@club.example").replace(/^/gm, "+")}\n*** End Patch` }],
  ];
  const yes: Array<[string, Record<string, unknown>]> = [
    ["mcp__claude_ai_Gmail__create_draft", { to: ["x@example.com"], body: "b" }],
    ["mcp__claude_ai_Gmail__search_threads", { query: "from:pat@club.example" }],
    ["mcp__claude_ai_Gmail__create_label", { name: "pat@club.example" }],
    ["mcp__calendar__create_event", { summary: "ask pat@club.example", attendees: [{ email: "x@example.com" }] }],
    ["mcp__calendar__list_events", { q: "pat@club.example" }],
    ["mcp__playwright__browser_navigate", { url: "https://www.club.example/?who=pat@club.example" }],
    ["mcp__telegram__send_message", { text: "write to pat@club.example" }],
    ["Read", { file_path: "gmail/pat@club.example" }],
    ["Write", { file_path: "a.py", content: PY("me@club.example", "pat@club.example") }],
    ["Write", { file_path: "a.py", content: 'import smtplib\nm["From"] = sender\nsend("pat@club.example")' }],
    ["Write", { file_path: "note.md", content: PY("me@example.net", "pat@club.example") }],
  ];
  for (const [name, input] of no) test(`refuses ${name} ${JSON.stringify(input).slice(0, 60)}`, async () => expect(await tool(name, input)).toBe(true));
  for (const [name, input] of yes) test(`allows ${name} ${JSON.stringify(input).slice(0, 60)}`, async () => expect(await tool(name, input)).toBe(false));
});

test("a recipient behind the word from is never taken for the sender", async () => {
  expect(await bash(`python3 -c 'import smtplib; from email import message; to="pat@club.example"'`)).toBe(true);
  expect(await bash(`python3 -c 'import smtplib; frm=x; from y import z; "pat@club.example"'`)).toBe(true);
});

test("a large file is judged well within the time of a hook", async () => {
  for (const piece of ["calendar/v3/calendars ", "from: ", "gmail.googleapis.com drafts ", 'From: "', "graph.microsoft.com ", "a@", "x".repeat(1000)]) {
    const text = piece.repeat(Math.floor(1_500_000 / piece.length));
    const began = performance.now();
    await tool("mcp__node_repl__js", { code: `${text} pat@club.example` });
    expect(performance.now() - began).toBeLessThan(3000);
  }
});

test("the shell is read as a shell reads it", () => {
  const words = (c: string) => segmentsOf(c).map((s) => s.words.map((w) => w.text));
  expect(words(`a 'b c' "d \\"e\\"" f\\ g # h\ni; j&&k|l`)).toEqual([["a", "b c", 'd "e"', "f g"], ["i"], ["j"], ["k"], ["l"]]);
  expect(words("a $(b c) `d`")).toEqual([["a", "$(b c)", "`d`"], ["b", "c"], ["d"]]);
  const [cat, next] = segmentsOf("cat <<'EOF' > x\nline; one\nEOF\nnext");
  expect([cat!.input.trim(), next!.words[0]!.text]).toEqual(["line; one", "next"]);
  const two = segmentsOf("cat <<A\nA\nnext 1\nlast");
  expect(two.map((s) => s.words[0]!.text)).toEqual(["cat", "next", "last"]);
});

// ── as each program starts it ──

describe("every program", () => {
  const COMMAND = (from: string) => `gmail draft --to pat@club.example --from ${from} --subject s --body b`;
  const SAYS: Record<string, { call: (c: string) => unknown; refused: (r: { code: number; stdout: string; stderr: string }) => boolean }> = {
    claude: { call: (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir }), refused: (r) => r.code === 2 && r.stderr.includes("BLOCKED (mail-sender-guard)") && r.stdout === "" },
    codex: { call: (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir, turn_id: "1" }), refused: (r) => r.code === 2 && r.stderr.includes("BLOCKED") },
    gemini: { call: (command) => ({ hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command }, cwd: dir }), refused: (r) => r.code === 2 && r.stderr.includes("BLOCKED") && r.stdout === "" },
    zcode: { call: (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir }), refused: (r) => r.code === 2 && r.stderr.includes("BLOCKED") },
    copilot: { call: (command) => ({ toolName: "bash", toolArgs: JSON.stringify({ command }), cwd: dir }), refused: (r) => r.code === 0 && JSON.parse(r.stdout).permissionDecision === "deny" },
    hermes: { call: (command) => ({ hook_event_name: "pre_tool_call", tool_name: "terminal", tool_input: { command }, cwd: dir }), refused: (r) => r.code === 0 && JSON.parse(r.stdout).decision === "block" },
    plain: { call: (command) => ({ tool_name: "bash", tool_input: { command }, cwd: dir }), refused: (r) => r.code === 2 && r.stderr.includes("BLOCKED") },
  };
  const start = async (program: string, text: string, where = home, ...more: string[]) => {
    const p = Bun.spawn(["bun", join(import.meta.dir, "mail-sender-guard.ts"), "--program", program, ...more], { env: { PATH: process.env.PATH ?? "", HOME: where }, stdin: new Blob([text]), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  };
  for (const [program, { call, refused }] of Object.entries(SAYS)) {
    test(`${program}: one refused, one allowed`, async () => {
      expect(refused(await start(program, JSON.stringify(call(COMMAND("me@example.net")))))).toBe(true);
      expect(await start(program, JSON.stringify(call(COMMAND("me@club.example"))))).toEqual({ code: 0, stdout: "", stderr: "" });
    });
  }
  test("no rules file: no rule, and with --require no mail at all", async () => {
    const text = JSON.stringify(SAYS.claude!.call(COMMAND("me@club.example")));
    expect((await start("claude", text, join(dir, "nobody"))).code).toBe(0);
    expect((await start("claude", text, join(dir, "nobody"), "--require")).code).toBe(2);
    const other = JSON.stringify(SAYS.claude!.call("ls -la; git push; bun test"));
    expect((await start("claude", other, join(dir, "nobody"), "--require")).code).toBe(0);
  });
  test("a broken rules file refuses mail to anybody, and nothing else", async () => {
    const broken = join(dir, "broken");
    mkdirSync(join(broken, ".claude", "tools"), { recursive: true });
    writeFileSync(join(broken, ".claude", "tools", "mail-sender-rules.txt"), "nonsense\n");
    const at = (c: string) => start("claude", JSON.stringify(SAYS.claude!.call(c)), broken);
    for (const c of ["gmail draft --to x@example.com --from me@example.net --subject s --body b", "open mailto:x@example.com", "python3 other.py"]) expect((await at(c)).code).toBe(2);
    for (const c of ["ls", "git commit -m mail", "gmail search x", "echo x@example.com"]) expect((await at(c)).code).toBe(0);
  });
  test("a call that is no JSON stops only when it looks like mail", async () => {
    expect((await start("claude", "{ sendmail pat@club.example")).code).toBe(2);
    expect((await start("claude", "{ bun x")).code).toBe(0);
  });
});
