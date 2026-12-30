#!/usr/bin/env bun
/**
 * Unit tests for the process storm guard's kept forms.
 * Run with: bun test process-storm-patterns.test.mjs
 *
 * The forms and the incident behind each are in process-storm-patterns.mjs and ../docs/process-storm-guard.md.
 * This file holds only samples and tests; no sample is ever run.
 *
 * PROCESS-STORM-OK: this test file necessarily contains the very fixture strings the guard matches. Temporary: the
 * line goes once the shrunk guard, which judges no .mjs file for shell forms, is the installed one.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { judgeCommand, judgeFile } from "./process-storm-patterns.mjs";

const formsIn = (findings) => findings.map((f) => f.form);

/**
 * Samples for the test of the shared reader (lib/what-really-runs.test.ts), kept here so that only one file holds text
 * the installed guard refuses. `danger` is a made-up program; the samples are only read.
 */
export const READER_SAMPLES = {
  /** Code in another language that runs `danger --now`. */
  runs: {
    "python -c": `python3 -c 'import subprocess; subprocess.run(["danger", "--now"])'`,
    "python heredoc, a shell string": "python3 - <<'E'\nimport os\nos.system('cd /x && danger --now')\nE",
    "python file written, then run": "cat > /tmp/a.py <<'E'\nimport subprocess\nsubprocess.check_output('danger --now', shell=True)\nE\npython3 /tmp/a.py",
    "test file written, then run by a test runner": "cat > tests/a.test.ts <<'E'\nBun.spawnSync(['danger', '--now'])\nE\nbun test",
    "bun -e": `bun -e 'Bun.spawnSync(["danger", "--now"])'`,
    "node heredoc": "node - <<'E'\nrequire('child_process').execSync('danger --now')\nE",
  },
  /** Code that may run it, but the program is not written out. */
  unreadable: {
    "a python call built from parts": `python3 -c 'import os; c = "danger --now"; os.system(c)'`,
    "code that runs code": `python3 -c 'exec(open("danger").read())'`,
    "a shell call in perl": `perl -e 'system("danger --now")'`,
  },
  endlessLoop: "while :; do danger --now & done",
};

describe("self_copy: a program that copies itself without end", () => {
  test.each([
    ":(){ :|:& };:",
    "bomb() { bomb | bomb & }; bomb",
    "function bomb { bomb | bomb & }; bomb",
    "f() { f 1 | f 2 & }; f",
    "f() { f & f & }; f",
    "bash -c ':(){ :|:& };:'",
    "bash <<'E'\n:(){ :|:& };:\nE",
    "echo ':(){ :|:& };:' > /tmp/x.sh; bash /tmp/x.sh",
    "echo ':(){ :|:& };:' | sh",
  ])("refused: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["self_copy"]));

  test("a script that starts itself twice", () => {
    expect(formsIn(judgeFile("/x/a.sh", '#!/bin/bash\n"$0" | "$0" &\n'))).toEqual(["self_copy"]);
  });

  test.each([
    "check_status() { ps aux | grep s; }; check_status &",
    "current() { ls | head -1; }; a=$(current) & wait",
    "retry() { run || { sleep 2; retry; }; }; retry",
  ])("an ordinary function passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));
});

describe("endless_background: an endless loop that starts programs without waiting", () => {
  test.each([
    "while true; do ./script.sh & done",
    "while :; do sleep 30 & sleep 0.01; done",
    "while [ 1 ]; do ./a & done",
    "for ((;;)); do ./a & done",
    "until false\ndo\n  ./a &\ndone",
    "bash -c 'while true; do ./a & done'",
    // Another program writes the script; its text cannot be told from code here, so it counts.
    "python3 - <<'E'\nopen('t.rs','w').write('while :; do sleep 30 & sleep 0.01; done')\nE\ncargo test",
  ])("refused: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["endless_background"]));

  test.each([
    "while :; do sleep 0.1 7>&-; done",
    "while :; do ./poll 2>&1 | tail -1; sleep 5; done",
    "while :; do ./a && ./b; sleep 1; done",
    "while :; do ./a &> /dev/null; done",
    "while true; do ./a & ./b & wait; done",
    "while true; do ./check & sleep 60; done",
    "while true; do echo 'a & b'; sleep 1; done",
    "for i in 1 2 3; do ./a & done; wait",
    "while read -r l; do ./a \"$l\" & done < list",
  ])("an ordinary loop passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));
});

describe("credential_helper: gh inside a git credential helper (2026-01-12)", () => {
  test.each([
    "git config credential.helper '!gh auth token'",
    "git config --global credential.https://github.com.helper '!gh api user'",
    'git -c credential.helper="!f() { echo password=$(gh auth token); }; f" fetch',
    'git -c "credential.helper=!gh auth token" fetch',
    "GIT_ASKPASS='gh auth token' git fetch",
    "cat > ~/bin/git-credential-mine <<'E'\n#!/bin/bash\ngh auth git-credential get\nE",
  ])("refused: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["credential_helper"]));

  test("the helper of the incident: a fallback to gh in a git-credential-* script", () => {
    const script = '#!/usr/bin/env bash\nif [[ -n "$token" ]]; then\n  echo "password=$token"\nelse\n  echo "host=github.com" | gh auth git-credential get || exit 1\nfi\n';
    expect(formsIn(judgeFile("/x/tools/bin/git-credential-gh-token", script))).toEqual(["credential_helper"]);
  });

  test("its repaired version, which only warns about gh in a comment, passes", () => {
    const script = '#!/usr/bin/env bash\n# WARNING: Do NOT add `gh auth git-credential` here!\necho "password=$GH_TOKEN"\n';
    expect(judgeFile("/x/tools/bin/git-credential-gh-token", script)).toEqual([]);
  });

  test.each([
    "git config credential.helper '!gh auth git-credential'",
    "git config credential.helper store && gh auth login",
    'export GH_TOKEN="$(gh auth token)" && git push origin main',
    "GITHUB_TOKEN=$(gh auth token 2>/dev/null)",
    "git config credential.helper '!/x/gh/org/tool'",
  ])("GitHub's own setup and a token read pass: %s", (command) => expect(judgeCommand(command)).toEqual([]));
});

describe("shell_start: full activation in ~/.zshenv (2026-01-12)", () => {
  test.each([
    `echo 'eval "$(mise activate zsh)"' >> ~/.zshenv`,
    `cat >> ~/.zshenv <<'E'\neval "$(proto activate zsh)"\nE`,
    `printf '%s\\n' 'eval "$(mise activate zsh)"' | tee -a "$HOME/.zshenv"`,
    `sed -i '' '1i\\\neval "$(mise activate zsh)"' ~/.zshenv`,
  ])("refused: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["shell_start"]));

  test("written with the edit tool, also in the chezmoi source", () => {
    for (const path of ["/Users/x/.zshenv", "/x/dotfiles/private_dot_zshenv", "/x/dotfiles/dot_zshenv.tmpl"]) {
      expect([path, formsIn(judgeFile(path, 'eval "$(mise activate zsh)"\n'))]).toEqual([path, ["shell_start"]]);
    }
  });

  test("activation belongs in ~/.zshrc, and shims in ~/.zshenv are right", () => {
    expect(judgeFile("/Users/x/.zshrc", 'eval "$(mise activate zsh)"\n')).toEqual([]);
    expect(judgeFile("/Users/x/.zshenv", 'eval "$(mise activate zsh --shims)"\n')).toEqual([]);
    expect(judgeFile("/Users/x/.zshenv", '# never: eval "$(mise activate zsh)"\n')).toEqual([]);
    expect(judgeCommand('eval "$(mise activate zsh)"')).toEqual([]);
    expect(judgeCommand("grep -n 'mise activate' ~/.zshenv > /tmp/found")).toEqual([]);
  });
});

describe("what no longer counts", () => {
  test.each([
    `python3 -c 'import subprocess; subprocess.run("ls | wc -l", shell=True)'`,
    `python3 - <<'E'\nimport os\nos.system("ls")\nprint(os.popen("date").read())\nE`,
    "while true; do git credential fill < q; sleep 1; done",
    "orca orchestration send --body 'the guard refuses :(){ :|:& };: as text'",
    "git commit -m 'test: while true; do ./a & done is refused'",
    "cat > notes.md <<'E'\nNever write :(){ :|:& };: in a shell.\nE",
  ])("passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));
});

describe("files: shell files, and real child_process calls", () => {
  const LOOP = "while true; do ./a & done\n";

  test("shell files by extension, name or first line", () => {
    for (const [path, content] of [
      ["/x/a.sh", LOOP],
      ["/x/a.zsh", LOOP],
      ["/x/.zshrc", LOOP],
      ["/x/tool", `#!/usr/bin/env bash\n${LOOP}`],
    ]) {
      expect([path, formsIn(judgeFile(path, content))]).toEqual([path, ["endless_background"]]);
    }
    // An Edit carries no first line; the caller passes the one on disk.
    expect(formsIn(judgeFile("/x/tool", LOOP, "#!/bin/zsh"))).toEqual(["endless_background"]);
  });

  test("a shell file written with a heredoc is judged like a written file", () => {
    expect(formsIn(judgeCommand(`cat > a.sh <<'E'\n${LOOP}E`))).toEqual(["endless_background"]);
    // No shell name, but the same call runs it.
    expect(formsIn(judgeCommand(`cat > /tmp/t <<'E'\n${LOOP}E\nbash /tmp/t`))).toEqual(["endless_background"]);
  });

  test("documents, other languages and data are not judged", () => {
    for (const path of ["/x/a.md", "/x/a.txt", "/x/a.c", "/x/a.m", "/x/a.py", "/x/a.toml", "/x/tool"]) {
      expect([path, judgeFile(path, LOOP)]).toEqual([path, []]);
    }
  });

  test("JavaScript: an endless loop that starts programs without waiting", () => {
    for (const content of [
      'import { spawn } from "node:child_process";\nwhile (true) { spawn("./a"); }',
      'const cp = require("child_process");\nfor (;;) { cp.exec("./a"); }',
      'while (true) { Bun.spawn(["./a"]); }',
    ]) {
      expect([content, formsIn(judgeFile("/x/a.ts", content))]).toEqual([content, ["endless_background"]]);
    }
  });

  test("JavaScript: a credential helper set through git", () => {
    const content = 'import { spawnSync } from "node:child_process";\nspawnSync("git", ["config", "credential.helper", "!gh auth token"]);';
    expect(formsIn(judgeFile("/x/a.ts", content))).toEqual(["credential_helper"]);
  });

  test("JavaScript: text searches, waiting loops and bounded loops pass", () => {
    for (const content of [
      "for (;;) { const m = /a(b)/.exec(text); if (!m) break; }",
      'import { spawn } from "node:child_process";\nfor (const l of lines) { const m = RE.exec(l); }',
      'while (true) { await Bun.spawn(["./a"]).exited; }',
      'import { execFileSync } from "node:child_process";\nwhile (true) { execFileSync("./a"); }',
      'import { spawn } from "node:child_process";\nfor (const f of files) { spawn("./a", [f]); }',
      'const SAMPLE = "while (true) { spawn() }";',
    ]) {
      expect([content, judgeFile("/x/a.ts", content)]).toEqual([content, []]);
    }
  });
});

describe("escape and message", () => {
  test("the marker lets a deliberate case through, in a command and in a file", () => {
    expect(judgeCommand("while true; do ./a & done # PROCESS-STORM-OK: load test")).toEqual([]);
    expect(judgeFile("/x/a.sh", "# PROCESS-STORM-OK: load test\nwhile true; do ./a & done\n")).toEqual([]);
  });

  test("every finding says why the form is refused and shows the text it means", () => {
    const [finding] = judgeCommand("git config credential.helper '!gh auth token'");
    expect(finding.why).toContain("2026-01-12");
    expect(finding.match).toContain("credential.helper");
  });
});

test("samples in quotes are text: this file passes without its temporary header line", () => {
  const own = readFileSync(import.meta.path, "utf8").replaceAll(["PROCESS", "STORM", "OK"].join("-"), "");
  expect(judgeFile(import.meta.path, own)).toEqual([]);
});
