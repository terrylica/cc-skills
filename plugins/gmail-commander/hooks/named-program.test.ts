// A send-program line and the same program in other worktrees of its repository. Made-up repositories without a network;
// the programs are fixtures that the guards judge, and none of them is run.
// GMAIL-SEND-OK: the programs below are fixture strings; this test only judges them.
//
// Run: bun test plugins/gmail-commander/hooks/named-program.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parseSenderRules } from "../scripts/gmail-cli/lib/sender-rules.ts";
import { standingOf } from "./lib/named-program.ts";
import { check } from "./mail-sender-guard.ts";

setDefaultTimeout(60_000); // it starts git many times, and this computer can be busy

const root = realpathSync(mkdtempSync(join(tmpdir(), "named-program-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const main = join(root, "main");
const PROGRAM = "scripts/office.ts";
const version = (n: string) => `// ${n}\nawait fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", body });\n`;
const git = (folder: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};
const put = (folder: string, text: string, path = PROGRAM) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
};
const commit = (folder: string, n: string, path = PROGRAM) => {
  put(folder, version(n), path);
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", n);
};
/** What was pushed, as this computer knows it. */
const pushed = () => git(main, "update-ref", "refs/remotes/origin/main", "main");
const tree = (name: string, at: string) => {
  const folder = join(root, name);
  git(main, "worktree", "add", "-q", "-b", name, folder, at);
  return folder;
};
const lines = (more = "") => parseSenderRules(`no-sending\nsend-program ${join(main, PROGRAM)}${more}\n`).rules;
const may = (folder: string, path = PROGRAM) => standingOf(lines().programs, join(folder, path)).named;
const judged = async (command: string, cwd: string, rules = lines()) => {
  const r = await check({ tool: "Bash", input: { command }, cwd }, rules);
  return r.deny ? r.reason : "";
};

beforeAll(() => {
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  commit(main, "first");
  git(main, "branch", "old");
  // Merged with a merge commit: "draft" stood only in the branch, "second" on main.
  git(main, "checkout", "-q", "-b", "feature");
  commit(main, "draft");
  git(main, "branch", "was-draft");
  commit(main, "second");
  git(main, "checkout", "-q", "main");
  git(main, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  commit(main, "third");
  pushed();
});

describe("the same program in another worktree", () => {
  test("a version that stood on origin/main runs, the newest and an older one, from any folder", async () => {
    const now = tree("now", "main");
    const old = tree("before", "old");
    const merged = tree("merged", "feature");
    expect([may(main), may(now), may(old), may(merged)]).toEqual([true, true, true, true]);
    for (const c of [`bun ${PROGRAM} list`, `cd scripts && bun office.ts list`, `bun ${join(old, PROGRAM)}`, `uv run --with x bun ${PROGRAM}`]) expect([c, await judged(c, old)]).toEqual([c, ""]);
  });
  test("every other content is refused, committed or not, and the reason says what to do", async () => {
    const own = tree("own", "main");
    put(own, version("mine"));
    expect(may(own)).toBe(false);
    git(own, "commit", "-qam", "mine");
    expect(may(own)).toBe(false);
    const said = await judged(`bun ${PROGRAM}`, own);
    for (const part of ["agents do not send mail", "none of its versions on origin/main", "git fetch origin", "with its test file", "owner's decision", "Do not run the copy of another checkout"]) expect(said).toContain(part);
    // It stood in a commit of a merged branch, and never on main.
    expect(may(tree("half", "was-draft"))).toBe(false);
  });
  test("a merge that this computer does not know yet counts after the fetch", () => {
    git(main, "checkout", "-q", "-b", "next");
    commit(main, "fourth");
    git(main, "checkout", "-q", "main");
    const next = tree("next-tree", "next");
    expect(may(next)).toBe(false);
    git(main, "merge", "-q", "--ff-only", "next");
    expect(may(next)).toBe(false);
    pushed();
    expect(may(next)).toBe(true);
  });
  test("what the same command writes or edits there is judged, not what stood there", async () => {
    const edit = tree("edit", "main");
    expect(await judged(`bun ${PROGRAM}`, edit)).toBe("");
    for (const c of [`sed -i '' 's/a/b/' ${PROGRAM} && bun ${PROGRAM}`, `perl -pi -e 's/a/b/' ${PROGRAM}; bun ${PROGRAM}`, `cat >> ${PROGRAM} <<'E'\nmore\nE\nbun ${PROGRAM}`]) expect([c, (await judged(c, edit)).includes("none of its versions")]).toEqual([c, true]);
  });
  test("another path, a copy, another repository and a folder outside are not covered", async () => {
    const place = tree("place", "main");
    put(place, version("third"), "tools/office.ts");
    const clone = join(root, "clone");
    Bun.spawnSync(["git", "clone", "-q", main, clone]);
    put(join(root, "loose"), version("third"));
    expect([may(place, "tools/office.ts"), may(clone), may(join(root, "loose"))]).toEqual([false, false, false]);
    expect(await judged(`cp ${PROGRAM} /tmp/office.ts && bun /tmp/office.ts`, place)).toContain("agents do not send mail");
  });
  test("with a hash in the line the hash decides, in every worktree", async () => {
    const sha = (n: string) => ` sha256:${new Bun.CryptoHasher("sha256").update(version(n)).digest("hex")}`;
    const hashed = tree("hashed", "old");
    expect([await judged(`bun ${PROGRAM}`, hashed, lines(sha("first"))), (await judged(`bun ${PROGRAM}`, hashed, lines(sha("third")))).includes("hash of another content")]).toEqual(["", true]);
    put(hashed, version("not merged"));
    expect(await judged(`bun ${PROGRAM}`, hashed, lines(sha("not merged")))).toBe("");
  });
  test("variables of git from outside name no other repository, and no origin/main means no", () => {
    const before = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, "nowhere");
    try {
      expect(may(join(root, "now"))).toBe(true);
    } finally {
      if (before === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = before;
    }
    git(main, "update-ref", "-d", "refs/remotes/origin/main");
    expect([may(main), may(join(root, "now"))]).toEqual([true, false]);
    pushed();
  });
  test("the two older guards follow, and say the same", () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".claude/tools"), { recursive: true });
    writeFileSync(join(home, ".claude/tools/mail-sender-rules.txt"), `no-sending\nsend-program ${join(main, PROGRAM)}\n`);
    const send = (folder: string) => {
      const r = Bun.spawnSync(["bun", join(import.meta.dir, "gmail-send-guard.ts")], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command: `bun ${PROGRAM}` }, cwd: folder })) });
      return r.stdout.toString();
    };
    expect(send(join(root, "now"))).not.toContain('"deny"');
    expect(send(join(root, "own"))).toContain("none of its versions on origin/main");
    for (const [folder, code] of [["now", 0], ["own", 1]] as const) {
      const r = Bun.spawnSync(["bun", join(import.meta.dir, "lib/named-program.ts"), join(root, folder, PROGRAM)], { env: { HOME: home, PATH: process.env.PATH ?? "" } });
      expect([folder, r.exitCode, r.stdout.toString().includes("none of its versions")]).toEqual([folder, code, code === 1]);
    }
  });
});
