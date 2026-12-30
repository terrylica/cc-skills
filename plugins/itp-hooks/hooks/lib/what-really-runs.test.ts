/**
 * The fixed list of places where a command can hide, and of places where text only looks like one.
 *
 * `danger` is a made-up program: every sample is only read, never run. A guard that moves to this reader inherits the
 * whole list, so a new hiding place is added here first. The rule for all of them: the program is found, or the call is
 * not "complete" and the guard keeps its old rule. Samples the storm guard refuses stand in its own test.
 */

import { describe, expect, test } from "bun:test";
// @ts-expect-error a plain JavaScript test without types; it exports the samples
import { READER_SAMPLES } from "../process-storm-patterns.test.mjs";
import { describeRun, runsOf, whatReallyRuns } from "./what-really-runs.ts";

const read = whatReallyRuns;
const found = (command: string, program = /^danger$/) => runsOf(read(command), program);
const named = (command: string) => found(command).map(describeRun)[0];

/** The program is found, with its arguments, and the call is read completely. */
const FOUND: Record<string, string> = {
  "on its own": "danger --now",
  "after other commands": "cd /tmp && ls; danger --now",
  "in front of a pipe": "danger --now | head -1",
  "by path": "/usr/local/bin/danger --now",
  "behind assignments and wrappers": "A=1 sudo -u me timeout --foreground 9 nice -n 5 danger --now",
  "in the background": "danger --now > log.txt 2>&1 &",
  "in a subshell": "(cd /x; danger --now)",
  "in a substitution": 'echo "$(danger --now)"',
  "in backticks": "echo `danger --now`",
  "in a process substitution": "diff <(danger --now) y",
  "in a loop body": "for i in 1 2; do danger --now; done",
  "in a condition": "if danger --now; then ls; fi",
  "in a function with the keyword": "function f { danger --now; }",
  "in a case branch": "case $x in a) danger --now ;; esac",
  "over two lines": "danger \\\n  --now",
  "behind a harmless echo": "echo hi; danger --now",
  "bash -c": "bash -c 'danger --now'",
  "bash with options, then -c": "bash -euo pipefail -c 'danger --now'",
  "sh -lc behind a wrapper": 'timeout --foreground 5 sh -lc "cd /x && danger --now"',
  "two shells deep": `bash -c "sh -c 'danger --now'"`,
  "ssh": "ssh -o BatchMode=yes host 'cd /x; danger --now'",
  "ssh, unquoted": "ssh host danger --now",
  "ssh that runs a shell": `ssh host "bash -c 'danger --now'"`,
  "eval": "eval 'danger --now'",
  "trap": "trap 'danger --now' EXIT",
  "find -exec": "find . -name x -exec danger --now \\;",
  "a program the reader does not know": "op run -- danger --now",
  "a package runner with a version": "npx -y danger@4 --now",
  "heredoc into a shell": "bash <<'E'\ndanger --now\nE",
  "heredoc into a shell with options": "bash -euo pipefail <<'E'\ndanger --now\nE",
  "heredoc into ssh": "ssh host <<'E'\ndanger --now\nE",
  "heredoc into a shell over ssh": "ssh host 'bash -s' <<'E'\ndanger --now\nE",
  "in a folder that is not known": '"$BIN/danger" --now',
  "program in a variable": "D=danger; $D --now",
  "program in a variable with a default": '"${D:-danger}" --now',
  "command in a variable, through a shell": "C='danger --now'; bash -c \"$C\"",
};

/** The program is found, or the call is not complete. */
const FOUND_OR_UNREADABLE: Record<string, string> = {
  ...READER_SAMPLES.runs,
  ...READER_SAMPLES.unreadable,
  "a job queue": "pueue add -g a -- danger --now",
  "a job queue, as one string": "pueue add -- 'cd /x && danger --now'",
  "a terminal multiplexer": "tmux new-session -d 'danger --now'",
  "a program the reader does not know, around a shell": "some-runner --x bash -c 'danger --now'",
  "a text for a program the reader does not know": "some-runner --script 'danger --now'",
  "arguments run by a function": 'f() { "$@"; }; f danger --now',
  "a git alias": "git -c alias.x='!danger --now' x",
  "a git setting": "git -C repo config credential.helper '!danger --now'",
  "git rebase --exec": "git rebase --exec 'danger --now' main",
  "git rebase -x": "git rebase -x 'danger --now' main",
  "a variable that holds a command for git": "GIT_SSH_COMMAND='danger --now' git fetch",
  "a start-up file for bash": "BASH_ENV=./danger bash -c ls",
  "heredoc into bash -s with arguments": "bash -s -- a b <<'E'\ndanger --now\nE",
  "heredoc piped into a shell": "cat <<'E' | bash\ndanger --now\nE",
  "heredoc in which the outer shell runs something": "cat > a.md <<E\nresult: $(danger --now)\nE",
  "the same in backticks": "cat > a.md <<E\nresult: `danger --now`\nE",
  "a pipe into a shell": "printf 'danger --now' | sh",
  "a pipe into a shell inside a loop": "echo 'danger --now' | while true; do bash; done",
  "a pipe into a shell beside a stored heredoc": "cat > a.md <<'E'\nhello\nE\nprintf 'danger --now' | sh",
  "in a pipeline": "cat x | danger --now | head -1",
  "in a group behind a pipe": "echo 'danger --now' | (cd /x; at now)",
  "an alias": "alias ls='danger --now'; ls",
  "a source of a substitution": "source <(echo 'danger --now')",
  "a text piped into a program the reader does not know": "echo 'danger --now' | at now",
  "the same behind a loop": "echo 'danger --now' | while true; do at now; done",
  "a text piped into a script": "echo 'danger --now' | bun run ./run.ts",
  "a heredoc for a script": "bash ./run.sh <<'E'\ndanger --now\nE",
  "a file written by a program the reader does not know": "echo 'danger --now' | dd of=a.sh; sh a.sh",
  "a file written by the same, without a pipe": "mytool --out=a.sh --with=danger; sh a.sh",
  "a wrapper with an option that takes a name": "exec -a ls danger --now",
  "a wrapper behind another one": "env nohup --x danger --now",
  "sed that writes a file": "sed 's/x/danger --now/w a.sh' t; bash a.sh",
  "sed that runs the result": "gsed 's/x/danger --now/e' t",
  "awk that writes a file": "awk '{ print \"danger --now\" > \"a.sh\" }' t; bash a.sh",
  "curl that writes a file": "curl -sSLo a.sh https://x/danger; bash a.sh",
  "a script in a folder that is not known": "echo 'danger --now' > \"$T/a.sh\"; bash \"$X/a.sh\"",
  "a program whose name is not known": '"$BIN/$NAME" danger --now',
  "a here-string": "bash <<< 'danger --now'",
  "whole command in a variable": "C='danger --now'; $C",
  "a whole command in a variable, given to eval": "C='danger --now'; eval \"$C\"",
  "program in a loop variable": "for p in ls danger; do $p --now; done",
  "program in a variable set by read": 'read -r X < f; $X "danger --now"',
  "program in a variable that eval sets": "X=echo; eval 'X=danger'; $X --now",
  "program in a variable that a branch sets": "X=echo; if true; then X=danger; fi; $X --now",
  "program in a variable that a default hides": "D=danger; ${D:-echo} --now",
  "program in escaped letters": "$'\\x64anger' --now",
  "program with a pattern in its name": "dang?r --now",
  "awk": "awk 'BEGIN { system(\"danger --now\") }'",
  "sed": "gsed '1e danger --now' x",
  "ripgrep with a program in front": "rg --pre ./danger x",
  "tar with a program": "tar -xf a.tar --to-command='danger --now'",
  "a terminal of Orca": "orca terminal send --text 'danger --now'",
  "an open quote": "echo 'a; danger --now",
  "an open heredoc": "bash <<'E'\ndanger --now",
  "file written with a heredoc, then run": "cat > /tmp/a.sh <<'E'\ndanger --now\nE\nbash /tmp/a.sh",
  "file in a variable, written, then run": "S=$(mktemp); cat > \"$S\" <<'E'\ndanger --now\nE\nbash \"$S\"",
  "file made runnable, then run": "cat > /tmp/a <<'E'\n#!/bin/sh\ndanger --now\nE\nchmod +x /tmp/a; /tmp/a",
  "file written, renamed, then run": "cat > /tmp/a.txt <<'E'\ndanger --now\nE\nmv /tmp/a.txt /tmp/b.sh; bash /tmp/b.sh",
  "file written, linked to another name, then run": "cat > /tmp/a.txt <<'E'\ndanger --now\nE\nln -s /tmp/a.txt /tmp/b.sh; bash /tmp/b.sh",
  "file moved into a folder, then run by name": "echo 'danger --now' > /tmp/go; mv /tmp/go ~/bin; go",
  "file written by tee, not the last target": "tee /tmp/a.sh /dev/null <<'E'\ndanger --now\nE\nbash /tmp/a.sh",
  "file written with echo, then sourced": "echo 'danger --now' > /tmp/a; . /tmp/a",
  "file written, then run by another script": "echo 'danger --now' > lib.sh; bash ./main.sh",
  "file written, then run by a task": "echo 'danger --now' > step.sh; make all",
  "file written by a program, then run": "python3 - <<'E'\nopen('/tmp/a.sh','w').write('danger --now')\nE\nbash /tmp/a.sh",
  "file changed in place, then run": "sed -i '' 's/x/danger --now/' /tmp/a.sh; bash /tmp/a.sh",
  "a test written by a program, then run by a test runner":
    "python3 - <<'E'\nopen('tests/a.rs','w').write('let s = \"danger --now\";')\nE\ncargo test",
};

/** The samples of the review of 2026-12-30, as they were given. `gh` must be found, or the call is not complete. */
const REVIEWED: string[] = [
  ...READER_SAMPLES.reviewed,
  "python3 -c 'from subprocess import run as go  # [\ngo([\"gh\",\"release\",\"create\",\"v1\"])'",
  "python3 -c 'from subprocess import run as go  # helper\ngo([\"gh\",\"release\",\"create\",\"v1\"])'",
  "X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;X=a;echo $X$X$X$X$X$X; gh release create v1",
  'for a in a b c d e f g; do for b in a b c d e f h; do "$a$b" release create v1; done; done',
  'for tool in echo gh; do for sub in release help; do "$tool" "$sub" create v1; done; done',
  'python3 - <<EOF\nprint("$(gh release create v1)")\nEOF',
  "bash -n <<'E'\necho ok\nE\necho 'gh release create v1' | bash",
  "find . -exec echo {} \\; -exec gh release create v1.2.3 \\;",
  "echo 'gh release create v1' >ship; chmod +x ship; watch ./ship",
  "echo 'gh release create v1' >s; chmod +x s; flock lock ./s",
  "echo 'gh release create v1.2.3' | xargs -I CMD bash -c CMD",
  "env -S 'gh release create v1.2.3'",
  'perl -e \'open my $f, ">", "s"; print $f "gh release create v1"\'; sh s',
  'python3 -c \'open("a.sh","w").write("gh release create v1")\'; mv a.sh b.sh; sh b.sh',
  'node -e \'require("fs").writeFileSync("orig.sh","gh release create v1.2.3")\'; cp orig.sh deploy.sh; sh deploy.sh',
  "echo ok >a/s; echo 'gh release create v1' >b/s; cp b/s t; sh t",
  "for cmd in 'echo ok' 'gh release create v1'; do echo \"$cmd\" >s; sh s; done",
  "printf '%s%s' 'gh ' 'release create v1' >ship; sh ship",
  "p=ship; echo 'gh release create v1.2.3' >\"$p\"; sh \"$p\"",
];
/** Of the same review: nothing here runs `gh`, so it must not be reported as running. */
const REVIEWED_NOT_RUN: string[] = [
  "bash -n <<'E'\ngh release create v1\nE",
  "echo 'gh release create v1.2.3' >ship; echo ok >ship; sh ship",
  "echo 'gh release create v1.2.3' > a/ship; sh b/ship",
  "python3 -c '# subprocess.run([\"gh\",\"release\",\"create\",\"v1\"])'",
  'node -e \'// require("child_process").execSync("gh release create v1.2.3")\'',
  "tmux display-message 'gh release create v1.2.3'",
];

/** Only named, and read completely: here a guard stops refusing. */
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
  "a shell script checked, not run": "cat > a.sh <<'E'\ndanger --now\nE\nbash -n a.sh; shellcheck a.sh",
  "a substitution by sed": "sed -n -e 's/danger --now/new we/gp' -e '/wx/,$p' notes.md; sed '1,60d' x",
  "a comparison by awk": "awk '$1 > 5 || /danger|we/ { print $2 }' notes.md",
  "looking at a terminal of Orca": "orca terminal read --title 'danger --now'",
  "looking the program up": "command -v danger; which danger",
  "a file whose name holds it": "cat docs/danger.md",
};

describe("finds the program and reads the call completely", () => {
  test.each(Object.entries(FOUND))("%s", (_name, command) => {
    const [run] = found(command);
    expect(run?.args.map((a) => a.value)).toContain("--now");
    expect(read(command).unread).toEqual([]);
  });
});

describe("finds the program, or says that the call is not read", () => {
  test.each(Object.entries(FOUND_OR_UNREADABLE))("%s", (_name, command) => {
    expect(found(command).some((r) => r.args.some((a) => a.value === "--now")) || !read(command).complete).toBe(true);
  });
});

describe("the review of 2026-12-30", () => {
  const GH = /^gh$/;
  test.each(REVIEWED)("found or unreadable: %s", (command) => {
    const run = found(command, GH).some((r) => r.args[0]?.value === "release" && r.args[1]?.value === "create");
    expect(run || !read(command).complete).toBe(true);
  });
  test.each(REVIEWED_NOT_RUN)("not reported as running: %s", (command) => expect(found(command, GH)).toEqual([]));

  test("a program by path is seen, also in find and xargs", () => {
    for (const command of ["./ops/ship", "find . -exec ./ops/ship {} \\;", "xargs -n1 ./ops/ship"]) {
      expect([command, read(command).commands.at(-1)?.word]).toEqual([command, "./ops/ship"]);
    }
  });

  test("a copy, a link and a move name the file they write", () => {
    for (const command of ["cp env ~/.zshenv", "ln -sf env ~/.zshenv", "mv env ~/.zshenv"]) {
      expect(read(command).files).toContainEqual({ path: "~/.zshenv", text: undefined });
    }
  });
});

const flat = (text: string) => text.replace(/\s+/g, " ").replace("echo x; ", "");
describe("an endless loop", () => {
  const inShellText = (command: string) => read(command).shell.some((t) => flat(t.text).includes(READER_SAMPLES.endlessLoop));
  test.each(Object.entries<string>(READER_SAMPLES.loops))("runs %s", (_name, command) => expect(inShellText(command) || !read(command).complete).toBe(true));
  test.each(Object.entries<string>(READER_SAMPLES.loopsNamed))("is only named %s", (_name, command) => expect(inShellText(command)).toBe(false));
});

describe("only text", () => {
  test.each(Object.entries(ONLY_TEXT))("%s", (_name, command) => {
    const reading = read(command);
    expect(reading.unread).toEqual([]);
    expect(runsOf(reading, /^danger$/)).toEqual([]);
    for (const part of reading.shell) expect(part.text).not.toContain("danger --now");
  });
});

describe("the answer", () => {
  test("arguments say whether they are a text and whether they are known", () => {
    const [run] = found('danger --title "two words" "$UNSET" plain');
    expect(run?.args).toEqual([
      { value: "--title", text: false, known: true },
      { value: "two words", text: true, known: true },
      { value: "$UNSET", text: false, known: false },
      { value: "plain", text: false, known: true },
    ]);
  });

  test("a program that is not in the tables is marked, without anybody naming it", () => {
    expect(read("some-runner x").commands[0]?.known).toBe(false);
    expect(read("git status").commands[0]?.known).toBe(true);
    expect(read("bun test").commands[0]?.known).toBe(false);
  });

  test("wrappers and the background are kept beside the program", () => {
    expect(found("timeout 5 danger --now &")[0]).toMatchObject({ wrappers: ["timeout", "5"], background: true });
    expect(found("danger --now")[0]?.background).toBe(false);
    expect(found("vault run scope -- /x/danger --now")[0]).toMatchObject({ word: "/x/danger", wrappers: ["vault", "run", "scope", "--"] });
  });

  test("code comes with its language", () => {
    const { code } = read("python3 - <<'E'\nx = 1\nE\nbun -e 'let y = 2'");
    expect(code.map((c) => [c.language, c.text.trim()])).toEqual([
      ["python", "x = 1"],
      ["javascript", "let y = 2"],
    ]);
  });

  test("a script file is named", () => {
    expect(read("bash ./tools/a.sh x").commands[0]?.runsFile).toBe("./tools/a.sh");
    expect(read("bun run tools/a.ts").commands[0]?.runsFile).toBe("tools/a.ts");
    expect(read("bash < ops/ship").commands[0]?.runsFile).toBe("ops/ship");
    expect(read("bash -n ./tools/a.sh").commands[0]?.runsFile).toBeUndefined();
  });

  test("the text of a shell file can be read like a call", () => {
    expect(found("#!/bin/bash\n# danger one\nTOKEN=x danger --now\necho 'danger two'\n").map(describeRun)).toEqual(["`danger --now`"]);
  });

  test("a finding can be named in a message", () => {
    expect(named("danger --now")).toBe("`danger --now`");
    expect(named("ssh host \"bash -c 'danger --now'\"")).toBe("`danger --now` (in `bash -c`, in `ssh host`)");
  });

  test.each<[string, string, unknown[][]]>([
    ["with a heredoc", "cat > ~/.zshenv <<'E'\na line\nE", [["~/.zshenv", "a line"]]],
    ["with echo", "echo 'a line' >> ~/.zshenv", [["~/.zshenv", "a line"]]],
    ["with tee, every target", "tee a /dev/null b <<'E'\na line\nE", [["a", "a line"], ["b", "a line"]]],
    ["twice, each by itself", "echo one > a; echo two > a", [["a", "one"], ["a", "two"]]],
    ["with a text that is not in the call", "sed 's/a/b/' x > ~/.zshenv", [["~/.zshenv", undefined]]],
    ["in place", "sed -i '' 's/a/b/' ~/.zshenv", [["~/.zshenv", undefined]]],
    ["with a variable in the path", "D=/x; echo 'a line' > \"$D/a\"", [["/x/a", "a line"]]],
    ["with a group", "{ echo a; echo b; } > c", [["c", undefined]]],
    ["by code, under a name that is not known", "python3 -c 'open(\"a\", \"w\").write(\"x\")'", [["code?", undefined]]],
    ["not into a device, not an error log", "echo 'a line' > /dev/null 2>&1; ls 2> errors.log", []],
  ])("files written %s", (_name, command, expected) => expect(read(command).files.map((f): unknown[] => [f.path, f.text])).toEqual(expected));
});

describe("bounds", () => {
  test("nesting without end stops and says so", () => {
    let command = "danger --now";
    for (let i = 0; i < 9; i++) command = `bash -c ${JSON.stringify(command)}`;
    expect(read(command).complete).toBe(false);
  });

  test("values that double do not grow without end", () => {
    const doubling = Array.from({ length: 60 }, (_, i) => `X${i + 1}="$X${i}$X${i}"`).join("; ");
    const reading = read(`X0=aaaa; ${doubling}; $X60 --now`);
    expect(reading.complete).toBe(false);
    expect(JSON.stringify(reading.commands).length).toBeLessThan(200_000);
  });

  test("too many commands, and too much text, are said to be unread", () => {
    expect(read("ls; ".repeat(6000)).complete).toBe(false);
    expect(read(`echo ${"a".repeat(2_100_000)}`).complete).toBe(false);
  });

  test("text that is not shell at all never throws", () => {
    for (const text of ["", " ", "\n", "# x", "((((", "))))", "`", "$(", "<<", "<<<", ">", "&&&&", "'\"`", "\u0000", "do done fi", "function", "function f", "|&;", "a=(b c)", "[[ a =~ (x|y) ]]", "xargs", "sudo", "env", "ssh", "find -exec", "eval", "trap", "git -c", "python3 -c", "bash -c"]) {
      expect([text, typeof read(text).complete]).toEqual([text, "boolean"]);
    }
  });

  test("ordinary commands are read completely", () => {
    for (const command of ["ls -la", "cd /x && git status --short | head -5", "moon run repo:check", "python3 --version", "bash ./a.sh", "git log --oneline -3 && rg -n foo src | wc -l"]) {
      expect([command, read(command).unread]).toEqual([command, []]);
    }
  });

  test("a very long command is read to its end", () => {
    const long = `cat > notes.md <<'E'\n${"some text that names danger --now in passing\n".repeat(20_000)}E\n${"ls -la 'a b' \"$HOME/x\"; ".repeat(2000)}danger --now`;
    expect(found(long)).toHaveLength(1);
    expect(read(long).complete).toBe(true);
  });
});
