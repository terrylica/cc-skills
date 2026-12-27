import { describe, expect, it } from "bun:test";
import { locateCommands } from "./shell-command-directory-tracker.ts";
import { lexShellCommands } from "./shell-command-quote-aware-static-lexer.ts";

const FOLDERS = new Set(["/s", "/s/rel", "/b", "/b/sub", "/b c", "/h", "/h/b"]);

/** Where `RUN` runs, from /s: a path, "?" for unknown, "remote". */
function where(command: string): string {
  return locateCommands(command, "/s", (t) => t.includes("RUN"), { home: "/h", isDirectory: (p) => FOLDERS.has(p) })
    .map((at) => (at.kind === "directory" ? at.dir : at.kind === "unknown" ? "?" : "remote"))
    .join(" ");
}

describe("the directory is known", () => {
  it.each([
    ["RUN", "/s"],
    ["cd /b && RUN", "/b"],
    ["cd rel && RUN", "/s/rel"],
    ["cd ~/b && RUN", "/h/b"],
    ['cd "$HOME/b" && RUN', "/h/b"],
    ["cd '/b c' && RUN", "/b c"],
    ["cd /b\\ c && RUN", "/b c"],
    ["cd -- /b && RUN", "/b"],
    ["cd && RUN", "/h"],
    ["cd /b && cd sub && RUN", "/b/sub"],
    ["cd /b; RUN", "/b"],
    ["cd /b\nRUN", "/b"],
    ["cd /b &&\n  RUN 2>&1 | tail -3", "/b"],
    ["cd /b || exit 1; RUN", "/b"],
    ["git fetch && cd /b && RUN", "/b"],
    ["export A=1 && cd /b; RUN", "/b"],
    ["pushd /b && RUN", "/b"],
    ["pushd /b && popd && RUN", "/s"],
    ['cd /b && T="$(gh auth token)" nohup RUN > log 2>&1 &', "/b"],
    ["cd /b && RUN; cd /s && RUN", "/b /s"],
    ["if x; then cd /b && RUN; fi", "/b"],
    ['cd "$D"; cd /b && RUN', "/b"],
    ["echo constructor toString && RUN constructor -C x", "/s"],
  ])("%s → %s", (command, dir) => {
    expect(where(command)).toBe(dir);
  });
});

describe("subshells and background jobs keep their own directory", () => {
  it.each([
    ["(cd /b && RUN)", "/b"],
    ["(cd /b && true); RUN", "/s"],
    ["(cd /b) && RUN", "/s"],
    ["cd /b && (RUN)", "/b"],
    ["x=$(cd /b && pwd) && RUN", "/s"],
    ["x=$(cd /b && RUN)", "/b"],
    ["(cd /b; echo $((1 + 2)); RUN)", "/b"],
    ["cd /b & RUN", "/s"],
  ])("%s → %s", (command, dir) => {
    expect(where(command)).toBe(dir);
  });
});

describe("nested scripts and directory flags", () => {
  it.each([
    ["bash -c 'cd /b && RUN'", "/b"],
    ["cd /b && bash -c 'RUN'", "/b"],
    ['eval "cd /b && RUN"', "/b"],
    ["bash <<E\ncd /b\nRUN\nE", "/b"],
    ["env -C /b RUN", "/b"],
    ["cd /b && env -C sub bash -c RUN", "/b/sub"],
    ["git -C /b RUN", "/b"],
    ["yarn --cwd=/b RUN", "/b"],
    ["bunx --cwd /b RUN", "/b"],
    ["make -C /b RUN", "/b"],
    ["pueue add -w /b -- RUN", "/b"],
    ["pueue add -g x -- 'cd /b && RUN'", "/b"],
    ["ssh host 'cd /b && RUN'", "remote"],
    ["cd /b && ssh host RUN", "remote"],
    ["ssh host bash <<E\nRUN\nE", "remote"],
  ])("%s → %s", (command, dir) => {
    expect(where(command)).toBe(dir);
  });
});

describe("the directory is not guessed", () => {
  it.each([
    'cd "$D" && RUN',
    "cd $(pick) && RUN",
    "cd `pick` && RUN",
    "cd /missing && RUN",
    "cd - && RUN",
    'cd "$D" && cd sub && RUN',
    "cd /b/* && RUN",
    'cd "~/b" && RUN',
    "cd ~bob && RUN",
    "popd && RUN",
    "git fetch && cd /b; RUN",
    "x || cd /b && RUN",
    "if x; then cd /b; fi; RUN",
    "f() { cd /b; }; RUN",
    "case x in x) cd /b;; esac; RUN",
    'eval "cd /b"; RUN',
    "npx --prefix /b RUN",
    "tmux new -d 'cd /b && RUN'",
  ])("%s", (command) => {
    expect(where(command)).toBe("?");
  });
});

describe("lexer placements", () => {
  it("has one placement per command and keeps `$((…))` in one word", () => {
    const { commands, placements } = lexShellCommands("a && (b || c) | d $((1 + 2)) e; f");
    expect(placements).toHaveLength(commands.length);
    const seen = commands.map((words, i) => `${placements[i]!.before} ${words[0]!.value} ${placements[i]!.scopes.length}`);
    expect(seen).toEqual(["; a 0", "; b 1", "|| c 1", "; 1 2", "| d 0", "; f 0"]);
    expect(commands[4]!.map((w) => w.value)).toEqual(["d", "$(…)", "e"]);
  });
});
