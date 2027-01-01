// The commands of the independent review of 2026-12-31 that passed the first version of the sender guard, and their time on
// long input. Made-up names; nothing here is run, only judged.
// GMAIL-SEND-OK: the send calls below are fixture strings that the guard has to refuse; this test runs none of them.
//
// Run: bun test plugins/gmail-commander/hooks/what-got-through.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";
import { check, filesRun } from "./mail-sender-guard.ts";

const { rules } = parseSenderRules("no-sending\nconfirm-drafts\nrule club\nsender-domain club.example\nrecipient-domain club.example\n");
const dir = mkdtempSync(join(tmpdir(), "got-through-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const judged = async (tool: string, input: Record<string, unknown>) => {
  await filesRun("true", dir); // starts the time for one call, as the guard does for each; otherwise one that another test left runs out here
  const r = await check({ tool, input, cwd: dir }, rules);
  return r.deny ? r.reason : "";
};
const bash = (command: string) => judged("Bash", { command });

const S = "gws gmail +send --to x@example.com --subject s --body b";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const FILES: Record<string, string> = {
  plain: `#!/bin/bash\n${S}\n`,
  "s.sh": `${S}\n`,
  "outer.sh": "echo start\nbash s.sh\n",
  "beside.sh": 'here="$(cd "$(dirname "$0")" && pwd)"\nbash "$here/s.sh"\n',
  "beside2.sh": '. "$(dirname "${BASH_SOURCE[0]}")/s.sh"\n',
  "braces.sh": `set -- \${A[@]+"\${A[@]}"}\n[ "$#" -ge 2 ] || die "one account's id"\n${S}\n`,
  "fine.sh": `set -- \${A[@]+"\${A[@]}"}\necho "Runs the mail retention job: info@'s mail, and nothing else"\n`,
  "base.ts": 'const d = guarded("POST", `${GMAIL_BASE}/messages/send`, body);\n',
  "sub.py": 'import subprocess\nsubprocess.run(["gws",\n  "gmail", "+send", "--to", "x@example.com"])\n',
  "sub.ts": 'import { $ } from "bun";\nawait $`gws gmail +send --to x@example.com --subject s --body b`;\n',
  "variable.ts": 'await run([GWS, "gmail", "users", "messages", "send", "--json", j]);\n',
  "osys.py": 'import os\nos.system("echo hi | mail -s s x@example.com")\n',
  "sdk.ts": 'import { gmail } from "@googleapis/gmail";\nconst g = gmail({ version: "v1", auth });\nawait g.users.messages.send({ userId: "me", requestBody: { raw } });\n',
  "fdraft.ts": `await fetch("${API}/drafts", { method: "POST", headers: h, body: JSON.stringify({ message: { raw } }) });\n`,
  "rdraft.py": `import requests\nrequests.post("${API}/drafts", headers=h, json={"message": {"raw": raw}})\n`,
  "call.ts": `const api = (p, m) => fetch("${API}/" + p, { method: m });\nawait api("drafts", "POST");\n`,
  "a.php": '<?php mail("x@example.com", "s", "b");\n',
  "p.json": '{"message":{"raw":"AAAA"}}',
  "curl.cfg": `url = "${API}/messages/send"\ndata = "@p.json"\n`,
  "list.py": `import requests\nrequests.get("${API}/drafts", headers=h)\n`,
  "comment.sh": "# gws gmail +send is refused here\nls\n",
};
for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text, { mode: 0o755 });

describe("a send or a raw draft is found behind", () => {
  const WAYS: Record<string, string[]> = {
    "a program that the guard does not know": [
      `vault run scope -- ${S}`, `op run -- ${S}`, `doppler run -- ${S}`, `doppler run --command '${S}'`, `setsid ${S}`, `arch -arm64 ${S}`, `timeout -s KILL 20 ${S}`, `nice -n 5 ${S}`, `unknown-wrapper --flag ${S}`,
      "parallel gws gmail +send --to {} --subject s --body b ::: x@example.com", "parallel 'gws gmail +send --to {} --body b' ::: x@example.com", `find . -name a -exec ${S} \\;`, `orca terminal create --command '${S}'`, "vault run x -- ./plain", "vault run x -- bash plain",
    ],
    "a file with any name": ["source s.sh", ". ./s.sh", "bash plain", "./plain", `${dir}/plain`, "bash outer.sh", "python3 < osys.py", "bash beside.sh", "./beside2.sh", "bash braces.sh", "echo ${x:-$(bash s.sh)}"],
    "a script that starts a mail program": ["python3 sub.py", "bun sub.ts", "bun variable.ts", "python3 osys.py", "bun sdk.ts", "php a.php", `php -r 'mail("x@example.com","s","b");'`],
    "a request in a script": ["bun fdraft.ts", "python3 rdraft.py", "bun call.ts", "bun base.ts"],
    "flags of curl that are written together": [`curl -sXPOST ${API}/drafts/send`, `curl -sd @p.json ${API}/messages/send`, `curl -sSd @p.json ${API}/drafts`, `curl -d${"@"}p.json ${API}/messages/send`, `curl -sX POST ${API}/drafts`, "curl -K curl.cfg", `wget --method=POST --body-file=p.json ${API}/messages/send`],
    "a last word --help": ["gws gmail +send --to x@example.com --subject s --body --help"],
  };
  for (const [way, commands] of Object.entries(WAYS)) {
    test(way, async () => {
      for (const c of commands) expect([c, /agents do not send mail|only this plugin's mail tool/.test(await bash(c))]).toEqual([c, true]);
    });
  }
  test("a tool whose name does not say mail", async () => {
    for (const [tool, input] of [
      ["mcp__gmail__modify_draft", { id: "r1", to: "x@example.com" }],
      ["mcp__gmail__update_draft", { id: "r1" }],
      ["mcp__google__manage_gmail", { action: "send", to: "x@example.com" }],
      ["mcp__google__manage_gmail", { operation: "createDraft", to: "x@example.com" }],
      ["mcp__gws__messages_send", { raw: "x" }],
      ["mcp__other__send_message", { to: "x@example.com", body: "b" }],
      ["Monitor", { command: S }],
    ] as Array<[string, Record<string, unknown>]>) expect([tool, (await judged(tool, input)).slice(0, 7)]).toEqual([tool, "REFUSED"]);
  });
});

describe("other work goes on", () => {
  test("commands", async () => {
    for (const c of [
      "orca orchestration send --to y --subject 'mail' --body 'gmail send to x@example.com'", "vault run x -- gws gmail users messages list", "vault run x -- ls", "gws --help", "gws gmail +send --help", "python3 list.py", "bash comment.sh", "bash fine.sh", "find . -name mail -print",
      "brew info msmtp", "git log -- sendmail mail", `curl -s ${API}/drafts`, `curl -so out.json ${API}/messages`, "curl -sd a=b https://example.com/api", "unknown-tool --subject mail --to x@example.com", "which gws gam mail", `node -e 'fetch("https://api.resend.com/domains")'`,
    ]) expect([c, await bash(c)]).toEqual([c, ""]);
  });
  test("tools that only read, or send elsewhere", async () => {
    for (const [tool, input] of [
      ["mcp__google__manage_gmail", { action: "search", query: "x" }],
      ["mcp__gmail__get_draft", { id: "r1" }],
      ["mcp__gmail__delete_draft", { id: "r1" }],
      ["mcp__telegram__messages_send", { chat: "1", text: "mail x@example.com" }],
    ] as Array<[string, Record<string, unknown>]>) expect([tool, await judged(tool, input)]).toEqual([tool, ""]);
  });
});

describe("long input", () => {
  // The first version took 8.5 seconds for 200 KB of base64, and the agent programs wait ten.
  for (const piece of ["QUJD", "from: ", '"a", ', "mailto:", "gws gmail ", "gam ", "drafts ", ".post(", "a@", "$(x) ", "x = 1\n", "cat <<E\nx\nE\n"]) {
    test(`200 KB of ${JSON.stringify(piece)}`, async () => {
      const long = piece.repeat(Math.ceil((200 * 1024) / piece.length));
      const begun = performance.now();
      await judged("Write", { file_path: "a.ts", content: `import nodemailer from "nodemailer"\n${long}` });
      await judged("mcp__x__run", { code: `nodemailer mail.google.com googleapis.com/gmail ${long}` });
      await bash(`foo ${long}`);
      await bash(`python3 - <<'X'\nimport nodemailer # googleapis.com/gmail\n${long}\nX`);
      expect(performance.now() - begun).toBeLessThan(4000);
    });
  }
  test("what cannot be read to its end is refused when it looks like mail, and goes on otherwise", () => {
    writeFileSync(join(dir, "r.txt"), "no-sending\n");
    const start = (command: string) => Bun.spawnSync(["bun", join(import.meta.dir, "mail-sender-guard.ts")], { env: { HOME: dir, PATH: process.env.PATH ?? "", GMAIL_SENDER_RULES_FILE: join(dir, "r.txt") }, stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir })) }).exitCode;
    expect([start(`${"$(".repeat(500)} gws gmail +send --to x`), start(`${"$(".repeat(500)} ls`)]).toEqual([2, 0]);
  });
});
