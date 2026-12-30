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

/** The same text twice: once it is only printed, sent or stored, once it runs. */
const TWICE = [
  "echo 'while :; do ./a & done'; echo 'while :; do ./a & done' | sh",
  "echo 'while :; do ./a & done' | sh; echo 'while :; do ./a & done'",
  "git commit -m 'while :; do ./a & done'; bash -c 'while :; do ./a & done'",
  "cat > a.md <<'E'\nwhile :; do ./a & done\nE\ncat <<'E' | bash\nwhile :; do ./a & done\nE",
  "cat > a.md <<'E'\nwhile :; do ./a & done\nE\nbash <<'E'\nwhile :; do ./a & done\nE",
  "orca orchestration send --body \"$(while :; do ./a & done)\"",
];
test.each(TWICE)("a running copy counts: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["endless_background"]));

/** Other ways to write the start-up file. */
const WRITES_START_FILE = [
  `python3 - <<'E'\nimport os\nopen(os.path.expanduser("~/.zshenv"),"a").write("source <(mise activate zsh)")\nE`,
  `cat >& ~/.zshenv <<'E'\neval "$(mise activate zsh)"\nE`,
  `echo 'eval "$(mise activate zsh)"' > /tmp/x; mv /tmp/x ~/.zshenv`,
];
test.each(WRITES_START_FILE)("shell_start: %s", (command) => expect(formsIn(judgeCommand(command))).toEqual(["shell_start"]));

/** Cases from the review of 2026-12-30, by the form that is found. */
const REVIEWED = {
  self_copy: [
    'f() { f "$@" | f "$@" & }; f x',
    'f() { f "${@}" | f "${@}" & }; f x',
    "echo hi; :(){ :|:& };:",
  ],
  endless_background: [
    "until ! true; do ./a & done",
    "until ((0)); do ./a & done",
    "until [ 1 = 0 ]; do ./a & done",
    "echo hi; while :; do ./a & done",
    "grep x f; while :; do ./a & done",
    "ssh host ls; while :; do ./a & done",
    "while :; do echo x; ./a & done",
    "C='while :; do ./a & done'; eval \"$C\"",
    "cat <<'E' | bash\nwhile :; do ./a & done\nE",
    "cat > /tmp/t <<'E'\n#!/bin/bash\nwhile :; do ./a & done\nE\nchmod +x /tmp/t && /tmp/t",
  ],
  credential_helper: [
    "git config credential.helper '!GH_TOKEN=x gh auth token'",
    "cat > ~/bin/git-credential-mine <<'E'\n#!/bin/bash\nGH_TOKEN=x gh auth token\nE",
    "echo 'gh auth token' > /tmp/x; ln -s /tmp/x ~/bin/git-credential-mine",
    "tee ~/bin/git-credential-mine /dev/null <<'E'\ngh auth token\nE",
  ],
  shell_start: [
    `echo 'eval "$(mise activate zsh)"' > /tmp/x; ln -sf /tmp/x ~/.zshenv`,
    `echo 'eval "$(mise activate zsh)"' | tee -a ~/.zshenv /dev/null`,
  ],
};
/** Cases from the same review that only name a form. */
const ONLY_NAMED = [
  "echo 'while :; do ./a & done'; bash ./other.sh",
  "cat > README.md <<'E'\nwhile :; do ./a & done\nE\nbash ./other.sh",
  `echo 'eval "$(mise activate zsh)"' >> ~/.zshenv.example`,
  `printf '%s\\n' '# never: eval "$(mise activate zsh)"' >> ~/.zshenv`,
  "cat > ~/bin/git-credential-mine <<'E'\n# never call gh auth token here\necho 'gh auth token is wrong here'\nE",
  "cat > a.sh <<'E'\n# while :; do ./a & done\necho 'while :; do ./a & done'\nE",
  "gh --help; git config --help credential.helper",
];
/** Without a reason behind it the escape does nothing. */
const ESCAPES = [
  ["while :; do ./a & done # PROCESS-STORM-OK", 1],
  ["while :; do ./a & done # PROCESS-STORM-OK: x", 1],
  ["while :; do ./a & done # PROCESS-STORM-OK: a load test of two seconds", 0],
];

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
    'git -c credential.helper="!f() { echo password=\\$(gh auth token); }; f" fetch',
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

describe("cases from the review", () => {
  const all = Object.entries(REVIEWED).flatMap(([form, commands]) => commands.map((command) => [form, command]));
  test.each(all)("%s: %s", (form, command) => expect(formsIn(judgeCommand(command))).toEqual([form]));
  test.each(ONLY_NAMED)("only named: %s", (command) => expect(judgeCommand(command)).toEqual([]));
  test.each(ESCAPES)("the escape needs a reason: %s", (command, count) => expect(judgeCommand(command)).toHaveLength(count));

  test("a shell file that a form only appears in as text passes, also through the edit tool", () => {
    const [text] = ONLY_NAMED.slice(-2);
    expect(judgeFile("/x/a.sh", text.split("\n").slice(1, 3).join("\n"))).toEqual([]);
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
  const SHELL_LOOP = "while true; do ./a & done\n";

  test("shell files by extension, name or first line", () => {
    for (const [path, content] of [
      ["/x/a.sh", SHELL_LOOP],
      ["/x/a.zsh", SHELL_LOOP],
      ["/x/.zshrc", SHELL_LOOP],
      ["/x/tool", `#!/usr/bin/env bash\n${SHELL_LOOP}`],
    ]) {
      expect([path, formsIn(judgeFile(path, content))]).toEqual([path, ["endless_background"]]);
    }
    // An Edit carries no first line; the caller passes the one on disk.
    expect(formsIn(judgeFile("/x/tool", SHELL_LOOP, "#!/bin/zsh"))).toEqual(["endless_background"]);
  });

  test("a shell file written with a heredoc is judged like a written file", () => {
    expect(formsIn(judgeCommand(`cat > a.sh <<'E'\n${SHELL_LOOP}E`))).toEqual(["endless_background"]);
    // No shell name, but the same call runs it.
    expect(formsIn(judgeCommand(`cat > /tmp/t <<'E'\n${SHELL_LOOP}E\nbash /tmp/t`))).toEqual(["endless_background"]);
  });

  test("documents, other languages and data are not judged", () => {
    for (const path of ["/x/a.md", "/x/a.txt", "/x/a.c", "/x/a.m", "/x/a.py", "/x/a.toml", "/x/tool"]) {
      expect([path, judgeFile(path, SHELL_LOOP)]).toEqual([path, []]);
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
    expect(judgeCommand("while true; do ./a & done # PROCESS-STORM-OK: a load test of two seconds")).toEqual([]);
    expect(judgeFile("/x/a.sh", "# PROCESS-STORM-OK: a load test of two seconds\nwhile true; do ./a & done\n")).toEqual([]);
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
