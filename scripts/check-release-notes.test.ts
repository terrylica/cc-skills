/**
 * The release-notes check inside the release task, run against throwaway repositories.
 * semantic-release and every other phase are stubs that only log their name: no real release runs.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const require = createRequire(import.meta.url);
const base = mkdtempSync(join(tmpdir(), "check-release-notes-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const PROSE = "This sentence is long enough prose to satisfy both length thresholds. ".repeat(8).trim();
const THIN = PROSE;
const RICH = `${PROSE}\n\n- one\n- two\n- three\n- four`;
const PHASES = ["preflight", "presync", "sync", "verify", "chronicle", "postflight"];

let count = 0;
/** A repository holding the real entry points, with `body` pending since v1.0.0. */
function makeRepo(body: string, tag: string | null = "v1.0.0"): string {
  const dir = join(base, `repo-${count++}`);
  for (const path of ["tasks/release/full", "tasks/release/version", "scripts/check-release-notes.ts", "scripts/release-preflight.sh", "scripts/lib/env-knob.sh"]) {
    cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  }
  const hooks = "plugins/itp-hooks/hooks";
  for (const file of ["release-notes-extensiveness-patterns.ts", "lib/plain-shell-commands.ts", "lib/shell-arg-extractor.ts", "lib/shell-command-invocation-walker.ts", "lib/shell-command-quote-aware-static-lexer.ts"]) {
    cpSync(join(ROOT, hooks, file), join(dir, hooks, file));
  }
  const stub = (path: string, name: string) => {
    writeFileSync(path, `#!/usr/bin/env bash\necho ${name} >> "${dir}/.git/steps.log"\n`);
    chmodSync(path, 0o755);
  };
  for (const phase of PHASES) stub(join(dir, "tasks/release", phase), phase);
  mkdirSync(join(dir, "bin"));
  stub(join(dir, "bin/semantic-release"), "semantic-release");
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  };
  git("init", "-q", "--template=");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  if (tag) git("tag", tag);
  git("commit", "-q", "--allow-empty", "-m", "feat: a", "-m", body);
  return dir;
}

function run(dir: string, command: string[], env: Record<string, string> = {}) {
  const { RELEASE_NOTES_OK: _unset, ...inherited } = process.env;
  const p = Bun.spawnSync(command, {
    cwd: dir,
    env: { ...inherited, PATH: `${dir}/bin:${process.env.PATH}`, GH_TOKEN: "not-a-token", ...env },
  });
  const log = join(dir, ".git/steps.log");
  const steps = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  rmSync(log, { force: true });
  return { code: p.exitCode, steps, text: p.stdout.toString() + p.stderr.toString() };
}

const FULL = ["bash", "tasks/release/full"];
const VERSION = ["bash", "tasks/release/version"];
const EVERY_RUN = ["bash", "scripts/release-preflight.sh"]; // semantic-release's verifyConditions

describe("publishing paths stop on thin commit bodies", () => {
  it.each([
    ["release-full", FULL],
    ["release-version", VERSION],
    ["any semantic-release run", EVERY_RUN],
  ])("%s stops before any other step", (_name, command) => {
    const r = run(makeRepo(THIN), command);
    expect(r.code).not.toBe(0);
    expect(r.steps).toEqual([]);
    expect(r.text).toContain("carry 0 bullet items in total (need ≥4)");
    expect(r.text).toContain('RELEASE_NOTES_OK="<≥10-char reason>"');
  });

  it("good commit bodies proceed through every phase", () => {
    const repo = makeRepo(RICH);
    const full = run(repo, FULL);
    expect(full.code).toBe(0);
    expect(full.steps).toEqual(["preflight", "presync", "semantic-release", "sync", "verify", "chronicle", "postflight"]);
    expect(run(repo, EVERY_RUN).code).toBe(0);
  });
});

describe("commits that cannot be measured stop the release", () => {
  it("unreadable git", () => {
    const repo = makeRepo(RICH);
    writeFileSync(join(repo, ".git/HEAD"), `${"1".repeat(40)}\n`); // a commit that does not exist
    const r = run(repo, VERSION);
    expect(r.code).not.toBe(0);
    expect(r.steps).toEqual([]);
    expect(r.text).toContain("git could not read the commits");
  });

  it.each([
    ["no tag", null],
    ["a last tag that is not a release", "archive-2025"],
  ])("%s", (_name, tag) => {
    const r = run(makeRepo(RICH, tag), VERSION);
    expect(r.code).not.toBe(0);
    expect(r.steps).toEqual([]);
    expect(r.text).toContain("not checked");
  });
});

describe("escape and warning", () => {
  it("RELEASE_NOTES_OK with a reason releases, and prints the reason", () => {
    const r = run(makeRepo(THIN), VERSION, { RELEASE_NOTES_OK: "commits already on main lack bullets" });
    expect(r.code).toBe(0);
    expect(r.steps).toEqual(["semantic-release"]);
    expect(r.text).toContain("commits already on main lack bullets");
  });

  it("a short reason does not", () => {
    const r = run(makeRepo(THIN), VERSION, { RELEASE_NOTES_OK: "yes" });
    expect(r.code).not.toBe(0);
    expect(r.steps).toEqual([]);
    expect(r.text).toContain("shorter than 10 characters");
  });

  it("--warn reports and exits 0; semantic-release passes it only on a dry run", () => {
    const r = run(makeRepo(THIN), [...EVERY_RUN, "--warn"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("Warning only");

    const plugins: unknown[] = require("../release.config.cjs").plugins;
    const entry = plugins.find((p): p is [string, { verifyConditionsCmd: string }] => Array.isArray(p) && Boolean(p[1]?.verifyConditionsCmd));
    const render = (dryRun?: boolean) => require("lodash").template(entry![1].verifyConditionsCmd)({ options: { dryRun } }).trim();
    expect(render(true)).toBe("./scripts/release-preflight.sh --warn");
    expect(render(false)).toBe("./scripts/release-preflight.sh");
    expect(render()).toBe("./scripts/release-preflight.sh");
  });

  it("status and preflight only warn", () => {
    for (const task of ["status", "preflight"]) {
      expect(readFileSync(join(ROOT, "tasks/release", task), "utf8")).toMatch(/check-release-notes\.ts"? --warn/);
    }
  });
});
