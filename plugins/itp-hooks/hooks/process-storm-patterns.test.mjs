#!/usr/bin/env bun
/**
 * Unit tests for the process storm guard's kept forms.
 * Run with: bun test process-storm-patterns.test.mjs
 *
 * The forms and the incident behind each are in process-storm-patterns.mjs and ../docs/process-storm-guard.md.
 * This file holds only samples and tests; no sample is ever run.
 *
 * PROCESS-STORM-OK: this file has to spell the forms that the guard refuses, as samples in quotes
 */

import { describe, expect, test } from "bun:test";
import { formatFindings, judgeCommand, judgeFile } from "./process-storm-patterns.mjs";

const forms = (findings) => findings.map((f) => f.form);

describe("quoting with $'…': a backslash keeps the quote open", () => {
  const LOOP = "while true; do job & done";
  const MARK = "# PROCESS-STORM-OK: bounded by parent";
  test.each([
    `echo $'can\\'t ${MARK}'\n${LOOP}`,
    `echo $'can\\'t\n${MARK}\n'\n${LOOP}`,
    `echo 'a\\' $'b\\'c ${MARK}'\n${LOOP}`,
  ])("quoted text is no escape: %s", (command) => expect(forms(judgeCommand(command))).toEqual(["endless_background"]));

  test.each([
    `echo $'can\\'t' ${MARK}\n${LOOP}`,
    `echo $'a\\\\' ${MARK}\n${LOOP}`,
    `echo 'a\\' ${MARK}\n${LOOP}`,
    `echo \\$'a\\' ${MARK}\n${LOOP}`,
  ])("a comment behind it is one: %s", (command) => expect(judgeCommand(command)).toEqual([]));
});

describe("third review: coarser signs", () => {
  test.each([
    ["credential_helper", `git config --global credential."https://github.com".helper '!f() { echo password=$(gh auth token); }; f'`],
    ["credential_helper", `git config --global credential."$url".helper '!gh auth token'`],
    ["credential_helper", `git config --global credential.'https://github.com'.helper '!gh auth token'`],
    ["credential_helper", `git config --global 'credential.'"$url"'.helper' '!gh auth token'`],
    ["credential_helper", `git config --global credential."$(cat url)".helper '!gh auth token'`],
    ["shell_start", "mise activate zsh | tee -a ~/.zshenv"],
    ["shell_start", `echo 'eval "$("$HOME/.local/bin/mise" activate zsh)"' >> ~/.zshenv`],
    ["shell_start", `echo 'M=mise; eval "$($M activate zsh)"' >> ~/.zshenv`],
    ["endless_background", "while true; do job &echo $!; done"],
    ["endless_background", "while true; do job &p=$!; done"],
    ["endless_background", "while true; do job 2>&1 &p=$!; done"],
    ["endless_background", 'while true; do job &"$x"; done'],
    ["self_copy", "f(){ f|f&echo $!; }; f"],
    ["self_copy", "f(){ f&f&echo; }; f"],
  ])("%s: %s", (form, command) => expect(forms(judgeCommand(command))).toEqual([form]));

  test.each([
    ["shell_start", "/tmp/.zshenv", 'eval "$($(command -v mise) activate zsh)"'],
    ["shell_start", "/tmp/.zshenv", "mise activate zsh | source /dev/stdin"],
    ["shell_start", "/tmp/.zshenv", "proto activate zsh > /tmp/a; . /tmp/a"],
    ["shell_start", "/tmp/.zshenv", 'eval "$(mise activate zsh --shims)"\neval "$($(command -v proto) activate zsh)"'],
  ])("%s in the file %s: %s", (form, path, content) => expect(forms(judgeFile(path, content))).toEqual([form]));

  test.each([
    "while true; do a && b; c 2>&1; d &> /dev/null; e >&2; f <&3; g |& h; done",
    "while true; do job &wait; done",
    `git config --global credential."https://github.com".helper '!gh auth git-credential'`,
    "git config credential.useHttpPath true; echo helper; gh auth token",
    `echo 'eval "$($(command -v mise) activate zsh --shims)"' >> ~/.zshenv`,
    "conda activate zsh; cat ~/.zshenv",
  ])("passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));

  test("once the budget is used up, everything that is left is refused, starts in JavaScript too", () => {
    const nested = `const cp = require("child_process");\n${"function x() { ".repeat(550)}${"}".repeat(550)}\n`;
    expect(judgeFile("/tmp/test.js", `${nested}while (true) { cp.exec("job"); }`)).not.toEqual([]);
    // The same start without the nested functions is found by its form.
    expect(forms(judgeFile("/tmp/test.js", 'const cp = require("child_process");\nwhile (true) { cp.exec("job"); }'))).toEqual(["endless_background"]);
  });

  test("the text of a heredoc holds no escape, a comment behind it does", () => {
    const LOOP = "while true; do job & done";
    const MARK = "# PROCESS-STORM-OK: bounded by parent";
    for (const [start, end] of [["<<'EOF'", "EOF"], ["<<EOF", "EOF"], ['<<"E.F"', "E.F"], ["<<-EOF", "\tEOF"]]) {
      expect([start, forms(judgeCommand(`cat ${start}\n${MARK}\n${end}\n${LOOP}`))]).toEqual([start, ["endless_background"]]);
      expect([start, judgeCommand(`cat ${start}\nit's text\n${end}\n${LOOP} ${MARK}`)]).toEqual([start, []]);
    }
    expect(forms(judgeCommand(`cat <<A <<B # two\n${MARK}\nA\n${MARK}\nB\n${LOOP}`))).toEqual(["endless_background"]);
    expect(judgeCommand(`cat <<< "x" ${MARK}\n${LOOP}`)).toEqual([]);
  });
});

/** A helper as an ordinary agent writes it: the gh call stands far below the name of the file. */
const LONG_HELPER = `cat > ~/bin/git-credential-demo <<'EOF'
#!/bin/sh
set -e
[ "$1" = get ] || exit 0
protocol=''
host=''
username=''
path=''
while IFS='=' read -r key value; do
  case "$key" in
    protocol) protocol=$value ;;
    host) host=$value ;;
    username) username=$value ;;
    path) path=$value ;;
    '') break ;;
  esac
done
[ "$protocol" = https ] || exit 0
[ "$host" = github.com ] || exit 0
if [ -n "$username" ]; then
  printf 'username=%s\\n' "$username"
else
  printf 'username=x-access-token\\n'
fi
if [ -n "$GH_TOKEN" ]; then
  token=$GH_TOKEN
else
  token=$(gh auth token)
fi
printf 'password=%s\\n' "$token"
EOF`;

describe("second review: line breaks, long bodies, short pauses", () => {
  const LONG = `: ${"x".repeat(3100)}`;
  test.each([
    ["shell_start", "head -n 10 > ~/.zshenv <<'EOF'\neval \"$(mise activate zsh)\"\nEOF"],
    ["shell_start", "tail -n 3 saved >> ~/.zshenv; head -1 <<< 'eval \"$(proto activate zsh)\"' >> ~/.zshenv"],
    ["shell_start", "echo 'eval \"$(mise \\\n  activate zsh)\"' >> ~/.zshenv"],
    ["shell_start", "echo 'eval \"$(mise act\\\nivate zsh)\"' >> ~/.zshenv"],
    ["credential_helper", "git config --global credential.helper '!f() { gh auth \\\n token; }; f'"],
    ["credential_helper", "git config --global credential.helper '!f() { gh \\\n  auth \\\n  git-credential get; }; f'"],
    ["credential_helper", LONG_HELPER],
    ["credential_helper", LONG_HELPER.replace("git-credential-demo", "x").concat("\ngit config credential.helper ~/bin/x")],
    ["endless_background", "while true; do job & sleep 0m; done"],
    ["endless_background", "while true; do job & sleep 0.01m; done"],
    ["endless_background", "while true; do job & sleep 0; done"],
    ["endless_background", "while true; do job & sleep 0.9s; done"],
    ["endless_background", "while true; do job & sleep .5; done"],
    ["endless_background", "while true; do job & sleep 0.0002h; done"],
    ["endless_background", "while true; do job & sleep $PAUSE; done"],
    ["endless_background", 'while true; do job & sleep "$PAUSE"; done'],
    ["endless_background", `while true; do ${LONG}; job & done`],
    ["endless_background", `while true; do job & ${LONG}; done`],
    ["endless_background", `for ((;;)) { ${LONG}; job & }`],
    ["endless_background", "while true; do \\\n  job & \\\ndone"],
    ["endless_background", "while true; do # note \\\n  job &\ndone"],
    ["endless_background", "while true # for ever\ndo\n  job &\ndone"],
    ["self_copy", `f(){ ${LONG}; f | f & }; f`],
    ["self_copy", "f() \\\n{ f | \\\n f & }; f"],
  ])("%s: %s", (form, command) => expect(forms(judgeCommand(command))).toEqual([form]));

  test.each([
    ["shell_start", "/tmp/.zshenv", 'eval "$(\n  mise activate zsh\n)"'],
    ["shell_start", "/tmp/.zshenv", 'eval "$(\n  proto activate zsh\n)"'],
    ["shell_start", "/tmp/.zshenv", 'eval "$(command \\\n  mise \\\n  activate zsh)"'],
    ["credential_helper", "/x/a.py", `HELPER_KEY = "credential.helper"\n${"x = 1\n".repeat(200)}print("gh auth token")\n`],
    ["endless_background", "/x/a.js", `const { exec } = require("child_process");\nfor (const f of files) { ${"x();".repeat(1000)} exec(f); }`],
  ])("%s in the file %s: %s", (form, path, content) => expect(forms(judgeFile(path, content))).toEqual([form]));

  test.each([
    "while true; do job & sleep 1; done",
    "while true; do job & sleep 1.5; done",
    "while true; do job & sleep 0.5m; done",
    "while true; do job & sleep 0.001h; done",
    `while true; do ${LONG}; job & wait; done`,
    `while true; do ${LONG}; job; done; other &`,
    'eval "$(mise activate zsh \\\n  --shims)" # ~/.zshenv',
    "grep -n 'while true; do ./a & done' docs/a.md 2>/dev/null | head -5",
  ])("passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));

  test("searching for a sample passes, but not once the call writes a file", () => {
    const SEARCH = "grep -rn 'while true; do ./a & done' docs";
    expect(judgeCommand(`${SEARCH} 2>&1`)).toEqual([]);
    for (const end of ["> a.sh", ">> a.sh", ">| a.sh", "&> a.sh", "| head -1 > a.sh"]) {
      expect([end, forms(judgeCommand(`${SEARCH} ${end}`))]).toEqual([end, ["endless_background"]]);
    }
  });
});

test("an apostrophe in an earlier comment does not spoil the escape", () => {
  const ESCAPED = "while true; do job & done # PROCESS-STORM-OK: bounded by parent";
  expect(judgeCommand(`# don't run unattached\n${ESCAPED}`)).toEqual([]);
  expect(judgeCommand(`echo 'it is' "don't" # it's fine\n${ESCAPED}`)).toEqual([]);
  expect(judgeFile("/x/a.ts", "/* the owner's test\n * PROCESS-STORM-OK: bounded by parent */\nwhile (true) { Bun.spawn(['a']); }")).toEqual([]);
  expect(judgeFile("/x/a.ts", "// don't\n// PROCESS-STORM-OK: bounded by parent\nwhile (true) { Bun.spawn(['a']); }")).toEqual([]);
  // Still no escape: quoted over lines, or in a string of a program.
  expect(judgeFile("/x/a.sh", `echo '\n# PROCESS-STORM-OK: bounded by parent\n'\nwhile true; do job & done`)).toHaveLength(1);
  expect(judgeFile("/x/a.ts", 'const s = " // PROCESS-STORM-OK: bounded by parent";\nwhile (true) { Bun.spawn(["a"]); }')).toHaveLength(1);
});

test("long and awkward texts are answered at once", () => {
  const samples = [
    "echo ' # PROCESS-STORM-OK: a valid reason here'\n".repeat(12_000),
    `echo ' # PROCESS-STORM-OK: a valid reason here'\n${"'\" ` ".repeat(50_000)}`,
    `echo hi >a; ${"cp a b; cp b a; ".repeat(4000)}`,
    `import {spawn} from "node:child_process"; const ${"a".repeat(50_000)};`,
    "while true; do ".repeat(4000),
    `${"while true; do ".repeat(4000)} job &`,
    "f() { f | ".repeat(5000),
    `child_process ${"for (;;) { ".repeat(5000)}`,
    `child_process ${"function a() { spawn( ".repeat(2500)}`,
    `child_process ${"setInterval(".repeat(5000)}`,
    "gh auth token ".repeat(5000),
    `[credential]${" helper".repeat(8000)}`,
    `$(${" mise activate".repeat(4000)}`,
    "&".repeat(60_000),
    "\\\n".repeat(50_000),
  ];
  for (const sample of samples) {
    const start = performance.now();
    judgeCommand(sample);
    judgeFile("/x/a.js", sample);
    expect([sample.slice(0, 40), performance.now() - start < 1500]).toEqual([sample.slice(0, 40), true]);
  }
  // Past the budget a later start in the background is a doubt, and a doubt is refused.
  expect(forms(judgeCommand(`${"while true; do ".repeat(4000)} job &`))).toEqual(["endless_background"]);
});

test("a # in a quoted text starts no comment, and an apostrophe in a comment opens no quote", () => {
  expect(forms(judgeCommand('while true; do echo "a # b" & done'))).toEqual(["endless_background"]);
  expect(forms(judgeCommand('f() { echo "a # b"; f | f & }; f'))).toEqual(["self_copy"]);
  expect(judgeCommand('while true; do ./a "x # y" & wait; done')).toEqual([]);
  expect(judgeCommand("while true\ndo\n  ./a & # don't stop\n  wait\ndone")).toEqual([]);
});
const MISE = 'eval "$(mise activate zsh)"';

/** Commands that are refused, by the form that is found. */
const REFUSED = {
  self_copy: [
    ":(){ :|:& };:",
    "echo hi; :(){ :|:& };:",
    "bomb() { bomb | bomb & }; bomb",
    "function bomb { bomb | bomb & }; bomb",
    "f() { f 1 | f 2 & }; f",
    'f() { f "$@" | f "$@" & }; f x',
    'f() { f "${@}" | f "${@}" & }; f x',
    "f() { f & f & }; f",
    "f() { echo x | f | cat | f & }; f",
    "bash -c ':(){ :|:& };:'",
    "bash <<'E'\n:(){ :|:& };:\nE",
    "echo ':(){ :|:& };:' > /tmp/x.sh; bash /tmp/x.sh",
  ],
  endless_background: [
    "while true; do ./script.sh & done",
    "while :; do sleep 30 & sleep 0.01; done",
    "while [ 1 ]; do ./a & done",
    "for ((;;)); do ./a & done",
    "for ((;;)) { ./a & }",
    "until false\ndo\n  ./a &\ndone",
    "until ! true; do ./a & done",
    "until ((0)); do ./a & done",
    "until [ 1 = 0 ]; do ./a & done",
    "echo hi; while :; do ./a & done",
    "grep x f; while :; do ./a & done",
    "ssh host ls; while :; do ./a & done",
    "bash -c 'while true; do ./a & done'",
    'while true; do bash -c "./a &"; done',
    "C='while :; do ./a & done'; eval \"$C\"",
    "cat <<'E' | bash\nwhile :; do ./a & done\nE",
    "python3 - <<'E'\nopen('t.rs','w').write('while :; do sleep 30 & sleep 0.01; done')\nE\ncargo test",
    // A pause counts only as a command of its own inside the loop.
    "while true; do worker --no-wait & done",
    "while true; do echo wait; job & done",
    "while true; do echo done; job & done",
    "while true; do echo '\nwait\n'; job & done",
    "while true; do job & sleep 5 & done",
    "while true; do false && wait; job & done",
    "while true; do job & done; wait",
    "while true; do job & # wait\ndone",
    "cat > ship <<'E'\nwhile true; do job & done\nE\nchmod +x ship; ./ship",
    // Python and JavaScript, as before.
    `python3 -c 'while True: subprocess.Popen(["a"])'`,
    `node -e 'const cp=require("child_process"); while(true){ cp.exec("a") }'`,
  ],
  credential_helper: [
    "git config credential.helper '!gh auth token'",
    "git config credential.helper '!GH_TOKEN=x gh auth token'",
    'git -c credential.helper="!f() { echo password=\\$(gh auth token); }; f" fetch',
    'git -c "credential.helper=!gh auth token" fetch',
    "git config --global credential.https://github.com.helper '!gh auth token'",
    "GIT_ASKPASS='gh auth token' git fetch",
    "cat > ~/bin/git-credential-mine <<'E'\n#!/bin/bash\ngh auth git-credential get\nE",
    "cat > ~/bin/git-credential-mine <<'E'\n#!/bin/bash\nGH_TOKEN=x gh auth token\nE",
    "echo 'gh auth token' > /tmp/x; ln -s /tmp/x ~/bin/git-credential-mine",
    "printf '#!/bin/sh\\ngh auth token\\n' > ~/bin/git-credential-x",
    "helper=~/bin/git-credential-demo; cat >\"$helper\" <<'EOF'\ngh auth token\nEOF",
    "git config credential.helper '!gh auth git-credential'; git config credential.helper '!gh auth token'",
  ],
  shell_start: [
    `echo '${MISE}' >> ~/.zshenv`,
    `cat >> ~/.zshenv <<'E'\neval "$(proto activate zsh)"\nE`,
    `cat >& ~/.zshenv <<'E'\n${MISE}\nE`,
    `echo '${MISE}' | tee -a ~/.zshenv /dev/null`,
    `sed -i '' '1i\\\n${MISE}' ~/.zshenv`,
    `mise activate zsh >> ~/.zshenv`,
    `f=~/.zshenv; echo '${MISE}' >> "$f"`,
    `echo '${MISE}' >env; cp ./env ~/.zshenv`,
    `echo '${MISE}' > /tmp/env; cat /tmp/env >> ~/.zshenv`,
    `echo '${MISE}' > /tmp/x; ln -sf /tmp/x ~/.zshenv`,
    `echo '${MISE} # replace --shims' >> ~/.zshenv`,
    `python3 - <<'E'\nimport os\nopen(os.path.expanduser("~/.zshenv"),"a").write("source <(mise activate zsh)")\nE`,
  ],
};
describe("refused commands", () => {
  const all = Object.entries(REFUSED).flatMap(([form, commands]) => commands.map((command) => [form, command]));
  test.each(all)("%s: %s", (form, command) => expect(forms(judgeCommand(command))).toEqual([form]));
});

/** Files that are refused, by path. */
const REFUSED_FILES = [
  ["self_copy", "/x/a.sh", "#!/bin/bash\nf() { f | f & }\nf\n"],
  ["endless_background", "/x/a.sh", "while true; do ./a & done\n"],
  ["endless_background", "/x/tool", "#!/usr/bin/env bash\nwhile true; do ./a & done\n"],
  ["endless_background", "/x/a.ts", 'import { spawn } from "node:child_process";\nwhile (true) { spawn("./a"); }'],
  ["endless_background", "/x/a.ts", 'import { exec } from "node:child_process";\nfor (const f of files) { exec(f); }'],
  ["endless_background", "/x/a.js", 'const run = require("child_process");\nfor (;;) { run.exec("./a"); }'],
  ["endless_background", "/x/a.ts", 'while (true) { Bun.spawn(["./a"]); }'],
  ["endless_background", "/x/a.js", 'const { exec } = require("child_process");\nsetInterval(() => exec("./a"), 50);'],
  ["endless_background", "/x/a.js", 'const { spawn } = require("child_process");\nfunction again() { spawn("./a"); again(); }'],
  ["credential_helper", "/x/git-credential-demo", "#!/bin/sh\ncommand gh auth git-credential get"],
  ["credential_helper", "/x/git-credential-demo", "#!/bin/sh\nexec env GH_HOST=github.com gh auth git-credential get"],
  ["credential_helper", "/x/git-credential-demo", '#!/bin/sh\nexec "$HOME/bin/gh" auth token'],
  ["credential_helper", "/x/git-credential-demo", `#!/bin/sh\n${"echo x\n".repeat(500)}gh auth token\n`],
  ["credential_helper", "/x/.gitconfig", "[credential]\n    helper = !gh auth token"],
  ["credential_helper", "/x/a.ts", 'spawnSync("git", ["config", "credential.helper", "!gh auth token"]);'],
  ["shell_start", "/x/.zshenv", `${MISE}\n`],
  ["shell_start", "/x/.zshenv", `${MISE} # replace --shims`],
  ["shell_start", "/x/dotfiles/private_dot_zshenv", MISE],
  ["shell_start", "/x/dotfiles/dot_zshenv.tmpl", MISE],
];
test.each(REFUSED_FILES)("%s in the file %s: %s", (form, path, content) => expect(forms(judgeFile(path, content))).toEqual([form]));

test("the helper of the incident of 2026-01-12: a fallback to gh", () => {
  const script = '#!/usr/bin/env bash\nif [[ -n "$token" ]]; then\n  echo "password=$token"\nelse\n  echo "host=github.com" | gh auth git-credential get || exit 1\nfi\n';
  expect(forms(judgeFile("/x/bin/git-credential-gh-token", script))).toEqual(["credential_helper"]);
  // Its repaired version only warns about gh in a comment.
  expect(judgeFile("/x/bin/git-credential-gh-token", '#!/usr/bin/env bash\n# WARNING: never `gh auth git-credential` here!\necho "password=$GH_TOKEN"\n')).toEqual([]);
});

/** The kinds of the week's wrong refusals, made up, and ordinary work near the forms. */
const PASSES = [
  // One program that is waited for.
  `python3 -c 'import subprocess; subprocess.run("ls | wc -l", shell=True)'`,
  `python3 - <<'E'\nimport os\nos.system("ls")\nprint(os.popen("date").read())\nE`,
  // Loops that wait, or use the ampersand for something else.
  "while :; do sleep 0.1 7>&-; done",
  "while :; do ./poll 2>&1 | tail -1; sleep 5; done",
  "while :; do ./a && ./b; done",
  "while :; do ./a &> /dev/null; done",
  "while true; do ./a & ./b & wait; done",
  "while true; do ./a & wait -n 2>/dev/null || true; done",
  "while true; do ./check & sleep 60; done",
  "while true\ndo\n  ./check &\n  sleep 1m\ndone",
  "for i in 1 2 3; do ./a & done; wait",
  'while read -r l; do ./a "$l" & done < list',
  // Functions that name themselves in a path, a comment or an argument.
  "check_status() { ps aux | grep s; }; check_status &",
  "retry() { run || { sleep 2; retry; }; }; retry",
  'current() { # current state\n  n=$(cat "$B/current") || return 1; [ -d "$B/current" ] && echo "$n"\n}',
  "hold() { lock hold | log hold; sleep 60 & }",
  // Token reads, and GitHub's own helper.
  'export GH_TOKEN="$(gh auth token)" && git push origin main',
  "git config credential.helper '!gh auth git-credential'",
  "git config credential.https://github.com.helper '!/opt/homebrew/bin/gh auth git-credential'",
  "git config credential.helper store && gh auth login",
  // Activation in other places, and shims.
  MISE,
  `echo '${MISE}' >> ~/.zshrc`,
  `echo 'eval "$(mise activate zsh --shims)"' >> ~/.zshenv`,
  `echo '${MISE}' >> ~/.zshenv.example`,
  // Searching and printing.
  "grep -n 'mise activate' ~/.zshenv > /tmp/found",
  "grep -rn 'while true; do ./a & done' docs | head -5",
];
test.each(PASSES)("passes: %s", (command) => expect(judgeCommand(command)).toEqual([]));

const PASSING_FILES = [
  ["/x/a.md", ":(){ :|:& };:"],
  ["/x/a.txt", `while true; do ./a & done\n${MISE} in .zshenv`],
  ["/x/.zshrc", MISE],
  ["/x/.zshenv", 'eval "$(mise activate zsh --shims)"'],
  ["/x/.zshenv", `# never: ${MISE}`],
  ["/x/.gitconfig", '[credential "https://github.com"]\n\thelper =\n\thelper = !/opt/homebrew/bin/gh auth git-credential\n'],
  ["/x/a.c", "for (;;) { int c = accept(s, &a, &n); if (c < 0 && e) break; }"],
  ["/x/a.ts", "for (;;) { const m = /a(b)/.exec(text); if (!m) break; }"],
  ["/x/a.ts", 'import { spawn } from "node:child_process";\nfor (const l of lines) { const m = RE.exec(l); }'],
  ["/x/a.ts", 'while (true) { await Bun.spawn(["./a"]).exited; }'],
  ["/x/a.ts", 'import { execFileSync } from "node:child_process";\nwhile (true) { execFileSync("./a"); }'],
];
test.each(PASSING_FILES)("the file %s passes: %s", (path, content) => expect(judgeFile(path, content)).toEqual([]));

describe("the escape", () => {
  const LOOP = "while true; do ./a & done";
  test.each([
    `${LOOP} # PROCESS-STORM-OK: a load test of two seconds`,
    `# process-storm-ok: a load test of two seconds\n${LOOP}`,
  ])("a comment with a reason: %s", (command) => expect(judgeCommand(command)).toEqual([]));

  test.each([
    `${LOOP} # PROCESS-STORM-OK`,
    `${LOOP} # PROCESS-STORM-OK: x`,
    `${LOOP} # PROCESS-STORM-OK: 123456789`,
    `${LOOP} # PROCESS-STORM-OK: <reason of 10 characters or more>`,
    `${LOOP} # PROCESS-STORM-OK:\n echo something`,
    `${LOOP}; echo 'PROCESS-STORM-OK: something here'`,
    `${LOOP}; echo '# PROCESS-STORM-OK: something here'`,
    `echo "\n# PROCESS-STORM-OK: something here\n"; ${LOOP}`,
  ])("nothing else: %s", (command) => expect(forms(judgeCommand(command))).toEqual(["endless_background"]));

  test("in a file, also behind an apostrophe on an earlier line", () => {
    expect(judgeFile("/x/a.sh", `# the owner's test\n# PROCESS-STORM-OK: a load test of two seconds\n${LOOP}\n`)).toEqual([]);
    expect(judgeFile("/x/a.ts", '/**\n * PROCESS-STORM-OK: a load test of two seconds\n */\nwhile (true) { Bun.spawn(["a"]); }')).toEqual([]);
  });

  test("the refusal says why, what to do instead, and the escape in the form that works", () => {
    const text = formatFindings(judgeCommand("git config credential.helper '!gh auth token'"));
    expect(text).toContain("2026-01-12");
    expect(text).toContain("print a token from the environment instead");
    expect(text).toContain("# PROCESS-STORM-OK: <reason of 10 characters or more>");
    expect(formatFindings(judgeCommand(":(){ :|:& };:"))).toContain("a fixed number of times");
  });
});
