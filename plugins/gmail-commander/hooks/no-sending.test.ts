// Nothing sends mail, to anybody, and drafts are made by the mail tool alone. Made-up names; nothing here is run, only judged.
// GMAIL-SEND-OK: the send calls below are fixture strings that the guard has to refuse; this test runs none of them.
//
// Run: bun test plugins/gmail-commander/hooks/no-sending.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { YES, cardFor } from "../scripts/gmail-cli/lib/draft-confirmation.ts";
import { parseSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";
import { check } from "./mail-sender-guard.ts";

const { rules } = parseSenderRules("no-sending\nconfirm-drafts\nrule club\nsender-domain club.example\nrecipient-domain club.example\n");
const dir = mkdtempSync(join(tmpdir(), "no-sending-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "send.py"), 'import smtplib\nsmtplib.SMTP("localhost").send_message(build(sys.argv))\n');
writeFileSync(join(dir, "names.py"), 'import re\nPATTERN = re.compile("smtplib|nodemailer")\n');
writeFileSync(join(dir, "draft.ts"), 'const r = await google.gmail("v1").users.drafts.create({ userId: "me" });\n');

const judged = async (tool: string, input: Record<string, unknown>) => {
  const r = await check({ tool, input, cwd: dir }, rules);
  return r.deny ? r.reason : "";
};
const bash = (command: string) => judged("Bash", { command });

describe("sending is refused for everybody", () => {
  for (const c of [
    "gws gmail +send --to x@example.com --subject s --body b",
    "gws gmail +reply --message-id 1 --body b",
    `gws gmail users drafts send --params '{"userId":"me"}' --json '{"id":"r1"}'`,
    "gam user me@club.example sendemail recipient x@example.com subject s message m",
    "gam create user x@club.example password p notify y@example.com",
    "orca google gmail send --to x@example.com --subject s",
    "m365 outlook mail send --to x@example.com --subject s",
    `curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/drafts/send -d '{"id":"r1"}'`,
    "curl smtp://mx.example.net --mail-from me@club.example --mail-rcpt x@example.com -T m.txt",
    `curl https://api.resend.com/emails -d '{"from":"me@club.example","to":"x@example.com"}'`,
    "echo hi | mail -s hello x@example.com",
    "sendmail x@example.com < m.txt",
    `osascript -e 'tell application "Mail" to send theMessage'`,
    "python3 send.py x@example.com",
    `echo 'gws gmail +send --to x@example.com --subject s' | at 09:00`,
    "ssh host 'echo hi | mail -s hello x@example.com'",
    "agent-browser click 'text=Send' --url https://mail.google.com/mail/u/0/",
  ]) test(c.slice(0, 70), async () => expect(await bash(c)).toContain("no agent, tool or script sends mail"));
  for (const [tool, input] of [
    ["mcp__gmail__send_email", { to: "x@example.com" }],
    ["mcp__claude_ai_Gmail__send_draft", { draftId: "r1" }],
    ["google.gmail.send", { to: ["x@example.com"] }],
    ["GMAIL_SEND_EMAIL", { recipient_email: "x@example.com" }],
    ["mcp__playwright__browser_click", { element: "Send button in Gmail", ref: "e5" }],
    ["mcp__playwright__browser_run_code", { code: "async (page) => { await page.goto('https://mail.google.com/'); await page.click('text=Send') }" }],
  ] as Array<[string, Record<string, unknown>]>) test(tool, async () => expect(await judged(tool, input)).toContain("no agent, tool or script sends mail"));
});

describe("a program that could also send", () => {
  const repo = join(dir, "repo");
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...a]);
  const SOURCE = '// GMAIL-SEND-OK: a made-up program that reads and sends\nconst t = nodemailer.createTransport({}); if (send) await t.sendMail(m);\n';
  test("runs for other work when it is committed and unchanged, and never to send", async () => {
    mkdirSync(repo);
    writeFileSync(join(repo, "office.ts"), SOURCE);
    writeFileSync(join(repo, "send-report.ts"), SOURCE);
    expect(await bash("bun repo/office.ts list")).toContain("sends mail");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "x");
    expect(await bash("bun repo/office.ts list")).toBe("");
    for (const c of ["bun repo/office.ts send", "bun repo/office.ts mail --to x@example.com", "bun repo/office.ts --send", "bun repo/send-report.ts"]) expect(await bash(c)).toContain("sends mail");
    writeFileSync(join(repo, "office.ts"), `${SOURCE}// changed\n`);
    expect(await bash("bun repo/office.ts list")).toContain("sends mail");
  });
  test("an old copy of the mail tool is refused", async () => {
    const old = join(dir, "old/scripts");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "gmail-draft.ts"), "");
    expect(await bash("GMAIL_DRAFT_ADHOC_OK=1 bun old/scripts/gmail-draft.ts --from me@example.net --to x@example.com")).toContain("old copy");
  });
});

describe("a draft is made by the mail tool alone", () => {
  for (const c of ["gws gmail +send --draft --to x@example.com --subject s --body b", "gws gmail users drafts create --json '{}'", "bun draft.ts", `osascript -e 'tell application "Mail" to make new outgoing message'`, "orca google gmail draft --to x@example.com"]) {
    test(c, async () => expect(await bash(c)).toContain("only this plugin's mail tool"));
  }
  test("MCP", async () => expect(await judged("mcp__claude_ai_Gmail__create_draft", { to: ["x@example.com"] })).toContain("only this plugin's mail tool"));
  test("the tool itself goes on, and judges", async () => {
    expect(await bash("gmail draft --to x@example.com --from me@example.net --subject s --body b")).toBe("");
    expect(await bash("gmail draft --to pat@club.example --from me@example.net --subject s --body b")).toBe("");
  });
});

describe("a confirmation comes from the owner alone", () => {
  const card = cardFor({ from: { name: "", address: "me@example.net" }, to: ["x@example.com"], cc: [], bcc: [], replyTo: [], subject: "s" });
  test("a card with its answer filled in is refused, an open one goes", async () => {
    expect(await judged("AskUserQuestion", { ...card, answers: { [card.questions[0]!.question]: YES } })).toContain("comes with its answer");
    expect(await judged("AskUserQuestion", card)).toBe("");
  });
  test("the plain ways to write a record are refused", async () => {
    for (const c of ["cp x.json ~/.claude/tools/mail-confirmations/a.json", "tee ~/.claude/tools/mail-confirmations/a.json <<< '{}'", "echo '{}' | bun hooks/draft-confirmation-card.ts", "python3 -c 'open(\"/x/mail-confirmations/a.json\",\"w\")'"]) expect(await bash(c)).toContain("never by an agent");
    expect(await judged("Write", { file_path: "/x/.claude/tools/mail-confirmations/a.json", content: "{}" })).toContain("never by an agent");
    expect(await bash("echo '{}' > ~/.claude/tools/mail-confirmations/a.json")).toContain("never by an agent");
  });
});

describe("other work goes on", () => {
  for (const c of ["gws gmail users drafts list", "gws gmail users messages import --json '{}'", "gmail search 'send'", "python3 names.py", "rg 'send_message' .", "git commit -m 'gws gmail +send'", "orca bot item set 1 --note 'Send the gmail draft, press Send'", "bunx tsc --noEmit draft.ts", "open 'mailto:x@example.com'", "ls ~/.claude/tools/mail-confirmations", "gam info user x@example.com", "bun test hooks/draft-confirmation-card.ts"]) {
    test(c, async () => expect(await bash(c)).toBe(""));
  }
  test("tools", async () => {
    expect(await judged("mcp__telegram__send_message", { text: "I will send the gmail draft" })).toBe("");
    expect(await judged("mcp__playwright__browser_click", { element: "Search", ref: "e1" })).toBe("");
    expect(await judged("Write", { file_path: "a.py", content: "import smtplib\ns.send_message(m)" })).toBe("");
  });
});
