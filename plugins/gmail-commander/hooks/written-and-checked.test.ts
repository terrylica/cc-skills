// Two findings of the second review of 2026-12-31: a script that one command writes and runs, and files that a command only
// checks, tests or copies. Made-up names; the commands are fixture strings, only judged and never run.
//
// Run: bun test plugins/gmail-commander/hooks/written-and-checked.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";
import { check, filesRun } from "./mail-sender-guard.ts";

const { rules } = parseSenderRules("no-sending\nconfirm-drafts\n");
const dir = mkdtempSync(join(tmpdir(), "written-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bash = async (command: string) => {
  const r = await check({ tool: "Bash", input: { command }, cwd: dir }, rules);
  return r.deny ? r.reason : "";
};
const refused = async (c: string) => [c, (await bash(c)).startsWith("REFUSED")];
const ran = async (c: string) => [...(await filesRun(c, dir))].map((f) => f.replace(`${dir}/`, "")).toSorted();
const S = "gws gmail +send --to x@example.com --subject s --body b";
const MAILER = 'import smtplib\nsmtplib.SMTP("h").send_message(m)\n';
const TS = 'import nodemailer from "nodemailer";\nexport const go = (t) => t.sendMail({});\n';
const FILES: Record<string, string> = {
  "s.sh": `${S}\n`,
  "fine.sh": "echo ok\n",
  "notes.md": `${S}\n`,
  "mailer.py": MAILER,
  "test_mailer.py": MAILER,
  "mailer.ts": TS,
  "mailer.test.ts": TS,
  "send.js": TS,
  "notify.sh": `${S}\n`,
  "cap.ts": "await run(process.argv.slice(2));\n",
};
for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);

describe("a script that the same command writes is judged by what it writes", () => {
  const WRITES: Record<string, string> = {
    "here-document, bash": `cat > n1.sh <<'E'\n${S}\nE\nbash n1.sh`,
    "here-document, chmod, called by its path": `cat > n2.sh <<'E'\n${S}\nE\nchmod +x n2.sh && ./n2.sh`,
    "no extension": `cat > n3 <<'E'\n${S}\nE\nbash n3`,
    source: `cat > n4.sh <<'E'\n${S}\nE\nsource n4.sh`,
    "the dot": `cat <<'E' > n4b.sh\n${S}\nE\n. ./n4b.sh`,
    echo: `echo '${S}' > n6.sh && bash n6.sh`,
    "echo without spaces": `echo '${S}'>n6.sh;sh n6.sh`,
    "echo -e, appended": `echo '#!/bin/bash' > n6.sh; echo -e 'true\\n${S}' >> n6.sh; zsh n6.sh`,
    printf: `printf '%s\\n' '#!/bin/sh' '${S}' > n7.sh && sh n7.sh`,
    "printf, the verb as a value": "printf 'gws gmail +%s --to x@example.com --subject s --body b\\n' send > n7.sh && sh n7.sh",
    "tee with a here-document": `tee n8.sh >/dev/null <<'E'\n${S}\nE\nbash n8.sh`,
    "tee behind a pipe": `echo '${S}' | tee n8.sh; bash n8.sh`,
    "a group": `{ echo '#!/bin/sh'; echo '${S}'; } > n9.sh; sh n9.sh`,
    "a folder in a variable": `D=$(mktemp -d); cat > "$D/go.sh" <<'E'\n${S}\nE\nbash "\${D}/go.sh"`,
    "after cd": `mkdir -p sub; cat > sub/go.sh <<'E'\n${S}\nE\ncd sub && bash go.sh`,
    "copied and renamed": `cat > a.txt <<'E'\n${S}\nE\nmv a.txt b.sh && bash b.sh`,
    "behind another program": `cat > n10.sh <<'E'\n${S}\nE\nvault run x -- bash n10.sh`,
    "through a pipe": `cat <<'E' | bash\n${S}\nE`,
    "a file through a pipe": "cat s.sh | bash",
    "a file as the command": 'bash -c "$(cat s.sh)"',
    "a file for at": "at -f s.sh 09:00",
    "over an older, harmless file": `cat > fine.sh <<'E'\n${S}\nE\nbash fine.sh`,
  };
  for (const [name, c] of Object.entries(WRITES)) test(name, async () => expect(await refused(c)).toEqual([c, true]));
  test("the new text counts and not the old file, and a text that is only written is no reason", async () => {
    for (const c of [
      "cat > s.sh <<'E'\necho hi\nE\nbash s.sh",
      `echo '${S}' > notes.txt; echo ok > n.sh; bash n.sh`,
      `echo '${S}' > n.sh; echo 'echo ok' > n.sh; bash n.sh`,
      `cat > usage.txt <<'E'\n${S}\nE\nwc -l usage.txt`,
      "cat notes.md | ssh host 'cat > notes.md'",
      "echo 'a -> b' > n.sh; bash n.sh 2>&1 | tail -1",
      "bash missing.sh > notes.md 2>&1",
    ]) expect([c, await bash(c)]).toEqual([c, ""]);
  });
  test("two calls at once do not see each other's files", async () => {
    const both = await Promise.all([bash(`echo '${S}' > same.sh; bash same.sh`), bash("echo ok > same.sh; bash same.sh"), bash("bash same.sh")]);
    expect(both.map((r) => r !== "")).toEqual([true, false, false]);
  });
});

describe("working on a file is not running it", () => {
  test("checking, formatting, compiling, reading and copying go on", async () => {
    for (const c of [
      "uv run ruff check mailer.py", "uv run --group dev ruff check mailer.py", "ruff format mailer.py", "python3 -m py_compile mailer.py", "python3 -m mypy --strict mailer.py", "npx tsc --noEmit mailer.ts", "npx -y prettier --check mailer.ts", "bunx tsc --noEmit mailer.ts", "pnpm exec eslint mailer.ts",
      "node --check mailer.ts", "bash -n notify.sh", "shellcheck notify.sh", "sudo cp notify.sh /opt/", "env LC_ALL=C wc -l mailer.py", "time wc -l notify.sh", "ls | xargs rg -n foo mailer.py", "bun build mailer.ts", "perl -ne 'print if /x/' mailer.ts", "sudo -u me cat mailer.py",
    ]) expect(await refused(c)).toEqual([c, false]);
  });
  test("a test runner runs tests, known by their names", async () => {
    for (const c of ["bun test", "bun test mailer.test.ts", "uv run pytest test_mailer.py", "python3 -m pytest test_mailer.py::test_go -q", "uv run python -m pytest test_mailer.py", "npx vitest run mailer.test.ts", "bun cap.ts --mb 1000 -- bun test mailer.test.ts"]) expect(await refused(c)).toEqual([c, false]);
  });
  test("none of it is a way to run the file", async () => {
    for (const c of [
      "python3 mailer.py", "python3 -m mailer", "uv run mailer.py", "uv run --with x mailer.py", "uv run python mailer.py", "python3 test_mailer.py", "bun mailer.test.ts", "npx tsx mailer.ts", "bunx --bun tsx mailer.ts", "bun x tsx mailer.ts", "bash notify.sh -n", "bash -n +n notify.sh", "node mailer.ts --check",
      "pytest mailer.py", "python3 -m pytest mailer.py", "bun test ./mailer.ts", "bun test --preload ./mailer.ts", "node --require ./send.js --check mailer.ts", "eslint --config send.js x.ts", "prettier --plugin=./send.js x.ts", "bash -n notify.sh && bash notify.sh", "ruff check mailer.py; python3 mailer.py", "bun cap.ts -- bun mailer.ts",
      `cat > test_now.py <<'E'\n${MAILER}E\npytest test_now.py`, `python3 -c 'import runpy; runpy.run_path("mailer.py")' mailer.py`,
    ]) expect(await refused(c)).toEqual([c, true]);
  });
  test("the value of a flag is not the program", async () => {
    for (const c of [
      "uv run --with ruff mailer.py", "uv run --with black python3 mailer.py", "uvx --with mypy python mailer.py", "uv run --package test python mailer.py", "uv run --group test --extra lint mailer.py", "uv tool run --from ruff python mailer.py", "uv run -p 3.13 --with pytest mailer.py", "uv run -m mailer", "uv run --with ruff --module mailer",
      "npx -p prettier tsx mailer.ts", "npx --package eslint -- tsx mailer.ts", "npm exec --package prettier -- tsx mailer.ts", "sudo -u git python3 mailer.py", "env -u test python3 mailer.py", "xargs -I cat python3 mailer.py", `sudo -u cat ${S}`, `time -p ${S}`, `env -i ${S}`,
    ]) expect(await refused(c)).toEqual([c, true]);
    for (const c of ["uv run --with requests ruff check mailer.py", "uvx --from ruff ruff check mailer.py", "npx -p typescript tsc --noEmit mailer.ts", "uv run -m pytest test_mailer.py", "sudo -u me cp mailer.py /opt/", "time -p wc -l mailer.py", "nice -n 5 ruff check mailer.py"]) expect(await refused(c)).toEqual([c, false]);
  });
  test("a test on the real thing is read like a program that runs", async () => {
    for (const n of ["live.test.ts", "no-ai-live.test.ts", "sendLive.test.ts", "e2e.test.ts", "smoke_mail.spec.ts"]) {
      writeFileSync(join(dir, n), TS);
      expect(await refused(`bun test ${n}`)).toEqual([`bun test ${n}`, true]);
    }
    for (const n of ["test_live_mail.py", "test_prod.py"]) {
      writeFileSync(join(dir, n), MAILER);
      expect(await refused(`pytest ${n}`)).toEqual([`pytest ${n}`, true]);
    }
    for (const n of ["delivery.test.ts", "product.test.ts", "olive.test.ts"]) {
      writeFileSync(join(dir, n), TS);
      expect(await refused(`bun test ${n}`)).toEqual([`bun test ${n}`, false]);
    }
    writeFileSync(join(dir, "plain-e2e.test.ts"), 'import { expect } from "bun:test";\n');
    expect(await refused("bun test plain-e2e.test.ts")).toEqual(["bun test plain-e2e.test.ts", false]);
  });
  test("a package runner and launchctl start the program behind them", async () => {
    for (const c of [`npm exec -- ${S}`, `pnpm exec ${S}`, `yarn dlx ${S}`, `launchctl submit -l x -- ${S}`, `function m { ${S}; }; m`]) expect(await refused(c)).toEqual([c, true]);
  });
  test("the files that a command runs, for the older guards", async () => {
    expect(await ran("python3 -m pytest test_mailer.py; rg x mailer.ts; bash fine.sh; bun cap.ts mailer.py")).toEqual(["cap.ts", "fine.sh", "mailer.py"]);
  });
});
