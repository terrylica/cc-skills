/**
 * The fixed list of places where a command can hide, and of places where text only looks like one.
 *
 * `danger` is a made-up program: every sample is only read, never run. A guard that moves to this reader inherits the
 * whole list, so a new hiding place is added here first. Samples of code that starts programs stand in the storm
 * guard's test, the one file that may hold them.
 */

import { describe, expect, test } from "bun:test";
import { READER_SAMPLES } from "../process-storm-patterns.test.mjs";
import { describeRun, whatReallyRuns } from "./what-really-runs.ts";

const read = (command: string) => whatReallyRuns(command, { interest: /^danger$/ });
const dangerIn = (command: string) => read(command).commands.filter((c) => c.program === "danger");
/** Text the reader could not follow and that names the program: there a guard falls back to its old rule. */
const unreadDanger = (command: string) => read(command).unread.filter((u) => u.text.includes("danger"));

const named = (command: string) => dangerIn(command).map(describeRun)[0];

const RUNS: Record<string, string> = {
  ...READER_SAMPLES.runs,
  "on its own": "danger --now",
  "after other commands": "cd /tmp && ls; danger --now",
  "in a pipeline": "cat x | danger --now | head -1",
  "by path": "/usr/local/bin/danger --now",
  "behind assignments and wrappers": "A=1 sudo -u me timeout --foreground 9 nice -n 5 danger --now",
  "in the background": "danger --now > log 2>&1 &",
  "in a subshell": "(cd /x; danger --now)",
  "in a substitution": 'echo "$(danger --now)"',
  "in backticks": "echo `danger --now`",
  "in a process substitution": "diff <(danger --now) y",
  "in a loop body": "for i in 1 2; do danger --now; done",
  "in a condition": "if danger --now; then ls; fi",
  "in a function": "f() { danger --now; }; f",
  "in a function with the keyword": "function f { danger --now; }; f",
  "in a case branch": "case $x in a) danger --now ;; esac",
  "over two lines": "danger \\\n  --now",
  "bash -c": "bash -c 'danger --now'",
  "bash with options, then -c": "bash -euo pipefail -c 'danger --now'",
  "sh -lc behind a wrapper": 'timeout --foreground 5 sh -lc "cd /x && danger --now"',
  "two shells deep": `bash -c "sh -c 'danger --now'"`,
  "ssh": "ssh -o BatchMode=yes host 'cd /x; danger --now'",
  "ssh, unquoted": "ssh host danger --now",
  "ssh that runs a shell": `ssh host "bash -c 'danger --now'"`,
  "eval": "eval 'danger --now'",
  "trap": "trap 'danger --now' EXIT",
  "xargs": "ls | xargs -n1 danger --now",
  "find -exec": "find . -name x -exec danger --now {} +",
  "a job queue": "pueue add -g a -- danger --now",
  "a job queue, as one string": "pueue add -- 'cd /x && danger --now'",
  "a terminal multiplexer": "tmux new-session -d 'danger --now'",
  "an unknown wrapper with --": "vault run scope -- danger --now",
  "an unknown wrapper": "some-runner danger --now",
  "a package runner with a version": "npx -y danger@4 --now",
  "an unknown wrapper around a shell": "some-runner --x bash -c 'danger --now'",
  "a git alias": "git -c alias.x='!danger --now' x",
  "git rebase --exec": "git rebase --exec 'danger --now' main",
  "heredoc into a shell": "bash <<'E'\ndanger --now\nE",
  "heredoc into a shell with options": "bash -euo pipefail <<'E'\ndanger --now\nE",
  "heredoc into bash -s with arguments": "bash -s -- a b <<'E'\ndanger --now\nE",
  "heredoc into a shell over ssh": "ssh host 'bash -s' <<'E'\ndanger --now\nE",
  "heredoc into ssh": "ssh host <<'E'\ndanger --now\nE",
  "heredoc piped into a shell": "cat <<'E' | bash\ndanger --now\nE",
  "a substitution inside a stored heredoc": "cat > a.md <<E\nresult: $(danger --now)\nE",
  "program in a variable": "D=danger; $D --now",
  "program in a variable with a default": '"${D:-danger}" --now',
  "whole command in a variable": "C='danger --now'; $C",
  "command in a variable, through a shell": "C='danger --now'; bash -c \"$C\"",
  "program in a loop variable": "for p in ls danger; do $p --now; done",
  "file written with a heredoc, then run": "cat > /tmp/a.sh <<'E'\ndanger --now\nE\nbash /tmp/a.sh",
  "file in a variable, written, then run": "S=$(mktemp); cat > \"$S\" <<'E'\ndanger --now\nE\nbash \"$S\"",
  "file made runnable, then run": "cat > /tmp/a <<'E'\n#!/bin/sh\ndanger --now\nE\nchmod +x /tmp/a; /tmp/a",
  "file written, renamed, then run": "cat > /tmp/a.txt <<'E'\ndanger --now\nE\nmv /tmp/a.txt /tmp/b.sh; bash /tmp/b.sh",
  "file written, linked to another name, then run": "cat > /tmp/a.txt <<'E'\ndanger --now\nE\nln -s /tmp/a.txt /tmp/b.sh; bash /tmp/b.sh",
  "file written through a link": "ln -s /tmp/b.sh /tmp/a; echo 'danger --now' > /tmp/a; bash /tmp/b.sh",
  "file written by tee, not the last target": "tee /tmp/a.sh /dev/null <<'E'\ndanger --now\nE\nbash /tmp/a.sh",
  "file written by tee behind a pipe": "echo 'danger --now' | sudo tee -a /tmp/x /tmp/a.sh > /dev/null; bash /tmp/a.sh",
  "file with an assignment before the command": "cat > /tmp/a.sh <<'E'\nTOKEN=x danger --now\nE\nbash /tmp/a.sh",
  "a whole command in a variable, given to eval": "C='danger --now'; eval \"$C\"",
  "file written with echo, then sourced": "echo 'danger --now' > /tmp/a; . /tmp/a",
  "file written in one shell, run in another": "bash -c \"echo 'danger --now' > /tmp/a.sh\"; bash /tmp/a.sh",
};

/** Cannot be followed for certain: the reader says so and hands back the text, so a guard decides as it did before. */
const UNREADABLE: Record<string, string> = {
  ...READER_SAMPLES.unreadable,
  "an open quote": "echo 'a; danger --now",
  "an open heredoc": "bash <<'E'\ndanger --now",
  "a pipe into a shell": "printf 'danger --now' | sh",
  "a pipe into a shell beside a stored heredoc": "cat > a.md <<'E'\nhello\nE\nprintf 'danger --now' | sh",
  "a here-string": "bash <<< 'danger --now'",
  "lines that xargs hands to a shell": "echo 'danger --now' | xargs -I{} sh -c '{}'",
  "a program in an unknown variable": 'read -r X < f; $X "danger --now"',
  "arguments run by a function": 'f() { "$@"; }; f danger --now',
  "a text for a program this reader does not know": "some-runner --script 'danger --now'",
  "a nested substitution inside a stored heredoc": "cat > a.md <<E\n$(danger $(date))\nE",
  "a file written by a program, then run": "python3 - <<'E'\nopen('/tmp/a.sh','w').write('danger --now')\nE\nbash /tmp/a.sh",
  "a test written by a program, then run by a test runner":
    "python3 - <<'E'\nopen('tests/a.rs','w').write('let s = \"danger --now\";')\nE\ncargo test",
  "a file written by a command the reader does not follow, then run": "sed 's/x/danger --now/' t > /tmp/a.sh; bash /tmp/a.sh",
  "a file changed in place, then run": "sed -i '' 's/x/danger --now/' /tmp/a.sh; bash /tmp/a.sh",
};

const ONLY_TEXT: Record<string, string> = {
  "a commit message": "git commit -m 'never run danger --now'",
  "a commit message from a heredoc": "git commit -m \"$(cat <<'E'\nnever run danger --now\nE\n)\"",
  "a pull request body": 'gh pr create --title x --body "never run danger --now"',
  "a message to an agent": "orca orchestration send --body 'I ran danger --now'",
  "the same, program in a variable with a default": 'O="${ORCA_CLI_COMMAND:-orca}"; "$O" orchestration send --body \'I ran danger --now\'',
  "a search pattern": "grep -rn 'danger --now' docs; rg danger docs",
  "an echo": 'echo "then danger --now"',
  "a comment": "ls # danger --now",
  "a stored heredoc": "cat > notes.md <<'E'\ndanger --now\nE",
  "a stored heredoc, then other work": "cat > notes.md <<'E'\ndanger --now\nE\ngh pr comment 1 --body-file notes.md; bash ./other.sh",
  "a heredoc for gh": "gh pr comment 1 --body-file - <<'E'\ndanger --now\nE",
  "a string in python": "python3 - <<'E'\nsamples = ['danger --now']\nprint(samples)\nE",
  "a document edited by python, then tests": "python3 - <<'E'\np='README.md'; s=open(p).read(); open(p,'w').write(s + 'danger --now')\nE\nbun test",
  "a sample in a test file, then tests": "cat > tests/a.test.ts <<'E'\nexpect(read('danger --now')).toBe(1)\nE\nbun test",
  "a shell script checked, not run": "cat > a.sh <<'E'\ndanger --now\nE\nbash -n a.sh; shellcheck a.sh",
  "looking the program up": "command -v danger; which danger",
  "a file whose name holds it": "cat docs/danger.md",
};

describe("runs", () => {
  test.each(Object.entries(RUNS))("%s", (_name, command) => {
    expect(dangerIn(command).length).toBeGreaterThan(0);
  });

  test("with its arguments", () => {
    for (const [name, command] of Object.entries(RUNS)) {
      const args = dangerIn(command).flatMap((c) => c.args.map((a) => a.value));
      expect([name, args.includes("--now")]).toEqual([name, true]);
    }
  });
});

describe("cannot be read with certainty: says so, with the text", () => {
  test.each(Object.entries(UNREADABLE))("%s", (_name, command) => {
    expect(unreadDanger(command).length).toBeGreaterThan(0);
  });
});

describe("only text", () => {
  test.each(Object.entries(ONLY_TEXT))("%s", (_name, command) => {
    expect(dangerIn(command)).toEqual([]);
    expect(unreadDanger(command)).toEqual([]);
    for (const part of read(command).shell) expect(part.text).not.toContain("danger --now");
  });
});

describe("an endless loop", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ").replace("echo x; ", "");
  const found = (command: string) => [...read(command).shell, ...read(command).unread].some((t) => flat(t.text).includes(READER_SAMPLES.endlessLoop));
  test.each(Object.entries<string>(READER_SAMPLES.loops))("runs %s", (_name, command) => expect(found(command)).toBe(true));
  test.each(Object.entries<string>(READER_SAMPLES.loopsNamed))("is only named %s", (_name, command) => expect(found(command)).toBe(false));
});

describe("the files a call writes", () => {
  const files = (command: string) => read(command).files.map((f) => [f.path, f.text, f.complete]);

  test.each<[string, string, unknown[][]]>([
    ["with a heredoc", "cat > ~/.zshenv <<'E'\na line\nE", [["~/.zshenv", "a line", true]]],
    ["with echo", "echo 'a line' >> ~/.zshenv", [["~/.zshenv", "a line", true]]],
    ["with printf", "printf '%s\\n' 'a line' > a", [["a", "a line", true]]],
    ["with tee, every target", "tee a /dev/null b <<'E'\na line\nE", [["a", "a line", true], ["b", "a line", true]]],
    ["under one name, then linked to another", "echo 'a line' > /tmp/x; ln -sf /tmp/x ~/.zshenv", [["/tmp/x", "a line", true], ["~/.zshenv", "a line", true]]],
    ["under one name, then moved", "echo 'a line' > /tmp/x; mv /tmp/x ~/.zshenv", [["/tmp/x", "a line", true], ["~/.zshenv", "a line", true]]],
    ["in two parts", "echo one > a; echo two >> a", [["a", "one\ntwo", true]]],
    ["to a name that only begins like another", "echo 'a line' > ~/.zshenv.example", [["~/.zshenv.example", "a line", true]]],
    ["inside a shell", "bash -c \"echo 'a line' > a\"", [["a", "a line", true]]],
    ["with a variable in the path", "D=/x; echo 'a line' > \"$D/a\"", [["/x/a", "a line", true]]],
    ["not into a device", "echo 'a line' > /dev/null 2>&1; ls 2> /dev/null", []],
    ["not an error log", "ls 2> errors.log", []],
  ])("%s", (_name, command, expected) => expect(files(command)).toEqual(expected as never));

  test("a text it cannot know is marked, with the call as its text", () => {
    const [file] = read("sed 's/a/b/' x > ~/.zshenv").files;
    expect([file?.path, file?.complete]).toEqual(["~/.zshenv", false]);
    expect(file?.text).toContain("s/a/b/");
    expect(read("sed -i '' 's/a/b/' ~/.zshenv").files.map((f) => [f.path, f.complete])).toContainEqual(["~/.zshenv", false]);
  });
});

describe("the five answers", () => {
  test("asking for help is marked, a flag that takes the word as its value is not", () => {
    const help = (command: string) => dangerIn(command).map((c) => c.help);
    expect(help("danger make --help")).toEqual([true]);
    expect(help("danger make -h")).toEqual([true]);
    expect(help("danger make 'about --help'")).toEqual([false]);
    expect(help("danger make --title --help")).toEqual([false]);
    expect(help("danger -h host make")).toEqual([false]);
  });

  test("the text of a shell file can be read like a call", () => {
    expect(dangerIn("#!/bin/bash\n# danger one\nTOKEN=x danger --now\necho 'danger two'\n").map(describeRun)).toEqual(["`danger --now`"]);
  });

  test("arguments say whether they are a text and whether they are known", () => {
    const [run] = dangerIn('danger --title "two words" "$UNSET" plain');
    expect(run?.args).toEqual([
      { value: "--title", text: false, known: true },
      { value: "two words", text: true, known: true },
      { value: "$UNSET", text: false, known: false },
      { value: "plain", text: false, known: true },
    ]);
  });

  test("wrappers and the background are kept beside the program", () => {
    const [run] = dangerIn("timeout 5 danger --now &");
    expect(run?.wrappers).toEqual(["timeout", "5"]);
    expect(run?.background).toBe(true);
    expect(dangerIn("danger --now")[0]?.background).toBe(false);
  });

  test("the shell text keeps loops and drops stored text", () => {
    const { shell } = read(`${READER_SAMPLES.endlessLoop}; git commit -m 'a & b'`);
    expect(shell).toHaveLength(1);
    expect(shell[0]?.text).toContain(READER_SAMPLES.endlessLoop);
    expect(shell[0]?.text).not.toContain("a & b");
  });

  test("code comes with its language", () => {
    const { code } = read("python3 - <<'E'\nx = 1\nE\nbun -e 'let y = 2'");
    expect(code.map((c) => [c.language, c.text.trim()])).toEqual([
      ["python", "x = 1"],
      ["javascript", "let y = 2"],
    ]);
  });

  test("a script file that is run is named, also when its text is not in the call", () => {
    expect(read("bash ./tools/a.sh x").commands[0]?.runsFile).toBe("./tools/a.sh");
    expect(read("bun run tools/a.ts").commands[0]?.runsFile).toBe("tools/a.ts");
    expect(read("bash -n ./tools/a.sh").commands[0]?.runsFile).toBeUndefined();
  });

  test("a finding can be named in a message", () => {
    expect(named("danger --now")).toBe("`danger --now`");
    expect(named("ssh host \"bash -c 'danger --now'\"")).toBe("`danger --now` (in `bash -c`, in `ssh host`)");
    expect(named("cat > /tmp/a.sh <<'E'\ndanger --now\nE\nbash /tmp/a.sh")).toBe("`danger --now` (in the file `a.sh`, which this call writes and runs)");
  });
});

describe("bounds", () => {
  test("nesting without end stops and says so", () => {
    let command = "danger --now";
    for (let i = 0; i < 9; i++) command = `bash -c ${JSON.stringify(command)}`;
    expect(unreadDanger(command).length).toBeGreaterThan(0);
  });

  test("a file that runs itself does not loop", () => {
    expect(dangerIn("cat > /tmp/a.sh <<'E'\ndanger --now\nbash /tmp/a.sh\nE\nbash /tmp/a.sh").length).toBeGreaterThan(0);
  });

  test("more values than it follows are reported", () => {
    const names = Array.from({ length: 60 }, (_, i) => `p${i}`).join(" ");
    expect(unreadDanger(`for p in ${names} danger; do $p --now; done`).length).toBeGreaterThan(0);
  });

  test("ordinary commands are read completely", () => {
    for (const command of ["ls -la", "cd /x && git status --short | head -5", "moon run repo:check", "python3 --version", "bash ./a.sh"]) {
      expect([command, read(command).unread]).toEqual([command, []]);
    }
  });

  test("nothing in, nothing out", () => {
    for (const command of ["", "   ", "\n", "# only a comment"]) expect(read(command).commands).toEqual([]);
  });

  test("a very long command is read to its end", () => {
    const long = `cat > notes.md <<'E'\n${"some text that names danger --now in passing\n".repeat(20_000)}E\n${"ls -la 'a b' \"$HOME/x\"; ".repeat(2000)}danger --now`;
    expect(dangerIn(long)).toHaveLength(1);
    expect(unreadDanger(long)).toEqual([]);
  });
});
