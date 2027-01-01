// Nothing sends mail, to anybody, and drafts are made by the mail tool alone. Made-up names; nothing here is run, only judged.
// GMAIL-SEND-OK: the send calls below are fixture strings that the guard has to refuse; this test runs none of them.
//
// Run: bun test plugins/gmail-commander/hooks/no-sending.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { YES, cardFor, type Fields } from "../scripts/gmail-cli/lib/draft-confirmation.ts";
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
  ]) test(c.slice(0, 70), async () => expect(await bash(c)).toContain("agents do not send mail"));
  for (const [tool, input] of [
    ["mcp__gmail__send_email", { to: "x@example.com" }],
    ["mcp__claude_ai_Gmail__send_draft", { draftId: "r1" }],
    ["google.gmail.send", { to: ["x@example.com"] }],
    ["GMAIL_SEND_EMAIL", { recipient_email: "x@example.com" }],
    ["mcp__playwright__browser_click", { element: "Send button in Gmail", ref: "e5" }],
    ["mcp__playwright__browser_run_code", { code: "async (page) => { await page.goto('https://mail.google.com/'); await page.click('text=Send') }" }],
  ] as Array<[string, Record<string, unknown>]>) test(tool, async () => expect(await judged(tool, input)).toContain("agents do not send mail"));
});

describe("a program that could also send", () => {
  const repo = join(dir, "repo");
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...a]);
  const SOURCE = '// GMAIL-SEND-OK: a made-up program that reads and sends\nconst t = nodemailer.createTransport({}); if (send) await t.sendMail(m);\n';
  test("does not run because it is committed, only when the owner names it", async () => {
    mkdirSync(repo);
    const path = join(repo, "office.ts");
    writeFileSync(path, SOURCE);
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "x");
    for (const c of ["bun repo/office.ts list", "bun repo/office.ts send", "./repo/office.ts"]) expect(await bash(c)).toContain("sends mail");
    const sha = new Bun.CryptoHasher("sha256").update(SOURCE).digest("hex");
    const named = async (line: string, c = "bun repo/office.ts list") => {
      const r = await check({ tool: "Bash", input: { command: c }, cwd: dir }, parseSenderRules(`no-sending\nconfirm-drafts\n${line}\n`).rules);
      return r.deny ? "refused" : "goes";
    };
    expect([await named(`send-program ${path}`), await named(`send-program ${path} sha256:${sha}`), await named(`send-program ${join(repo, "other.ts")}`)]).toEqual(["goes", "goes", "refused"]);
    writeFileSync(path, `${SOURCE}// changed\n`);
    expect([await named(`send-program ${path}`), await named(`send-program ${path} sha256:${sha}`)]).toEqual(["goes", "refused"]);
    expect(await named(`send-program ${path}`, "bun repo/office.ts && mail -s hello x@example.com")).toBe("refused");
  });
  test("a line that names a folder, a pattern or a short path is a fault", () => {
    for (const bad of ["send-program", "send-program office.ts", "send-program /a/*.ts", "send-program /a/", "send-program /a/../b.ts", "send-program /a/b.ts sha256:12"]) expect(parseSenderRules(`no-sending\n${bad}\n`).faults).toHaveLength(1);
    expect(parseSenderRules("no-sending\n").rules.programs).toEqual([]);
  });
  test("an old copy of the mail tool is refused", async () => {
    const old = join(dir, "old/scripts");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "gmail-draft.ts"), "");
    const args = "--from me@example.net --to x@example.com";
    for (const c of [`GMAIL_DRAFT_ADHOC_OK=1 bun old/scripts/gmail-draft.ts ${args}`, `cd old/scripts && bun gmail-draft.ts ${args}`, `pushd old/scripts; bun ./gmail-draft.ts ${args}`, `bun --cwd old/scripts gmail-draft.ts ${args}`]) expect(await bash(c)).toContain("old copy");
    const installed = async (at: string) => {
      const config = mkdtempSync(join(dir, "config-"));
      mkdirSync(join(config, "plugins"));
      writeFileSync(join(config, "plugins/installed_plugins.json"), JSON.stringify({ plugins: { "gmail-commander@cc-skills": [{ installPath: at }] } }));
      const before = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = config;
      const said = [await bash(`bun "$(cc-plugin-root gmail-commander)/scripts/gmail-draft.ts" ${args}`), await bash(`R="$(cc-plugin-root gmail-commander)"; bun "$R/scripts/gmail-draft.ts" ${args}`)];
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
      return said;
    };
    for (const said of await installed(join(dir, "old"))) expect(said).toContain("old copy");
    expect(await installed(join(import.meta.dir, ".."))).toEqual(["", ""]);
    expect(await bash(`bun "$WHERE/gmail-draft.ts" ${args}`)).toContain("cannot be read here which copy");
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
  const card = cardFor({ from: { name: "", address: "me@example.net" }, to: ["x@example.com"], cc: [], bcc: [], replyTo: [], subject: "s", files: [], text: "0".repeat(16), kind: "new", people: [], outside: [], choices: [] } satisfies Fields);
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
