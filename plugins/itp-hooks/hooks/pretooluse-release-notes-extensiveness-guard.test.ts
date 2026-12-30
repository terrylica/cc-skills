/**
 * Tests for pretooluse-release-notes-extensiveness-guard.ts
 *
 * Run with: bun test plugins/itp-hooks/hooks/pretooluse-release-notes-extensiveness-guard.test.ts
 *
 * Two layers:
 *   1. Pure unit tests against the classifier / measurers (fast, no subprocess).
 *   2. Subprocess tests through the real hook (stdin/JSON/deny wiring, fast-path,
 *      escape hatch, semantic-release commit inspection against a temp repo).
 */

import { afterAll, describe, expect, it } from "bun:test";
import { execSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  classifyReleaseCommand,
  measureNotesExtensiveness,
  countBullets,
  analyzeCommitBodies,
  buildCommitDenyMessage,
  inspectReleasableCommitBodies,
  parseGitLogRecords,
  type CommitRecord,
  type GitRunner,
} from "./release-notes-extensiveness-patterns.ts";

const HOOK_PATH = join(import.meta.dir, "pretooluse-release-notes-extensiveness-guard.ts");

// A genuinely extensive body: one ≥3-sentence narrative paragraph + ≥4 bullets.
const RICH_NOTES = `This release corrects the Garman-Klass volatility coefficient, which previously
double-counted the log-range term and inflated realized volatility on wide-range
bars. The fix restores parity with the reference implementation and re-tightens
the entropy skip threshold that had silently drifted over the last several
versions. Operators running the export pipeline should re-baseline their
volatility dashboards, since historical values will shift slightly downward.

- Fix Garman-Klass coefficient (#454)
- Unify entropy constants (#455)
- Name the entropy skip threshold explicitly (#456)
- Re-baseline exported volatility columns (#457)`;

interface HookResult {
  parsed: {
    hookSpecificOutput?: {
      permissionDecision: "allow" | "deny";
      permissionDecisionReason?: string;
      additionalContext?: string;
    };
  } | null;
}

function runHook(command: string, toolName = "Bash", cwd?: string): HookResult {
  const input = JSON.stringify({ tool_name: toolName, tool_input: { command }, cwd });
  let stdout = "";
  try {
    stdout = execSync(`bun ${HOOK_PATH}`, { encoding: "utf-8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (err: any) {
    stdout = err.stdout?.toString().trim() || "";
  }
  try {
    return { parsed: stdout ? JSON.parse(stdout) : null };
  } catch {
    return { parsed: null };
  }
}

const decision = (r: HookResult) => r.parsed?.hookSpecificOutput?.permissionDecision;

// ============================================================================
// Layer 1a: command classification
// ============================================================================

describe("classifyReleaseCommand", () => {
  it("detects gh release create with inline --notes", () => {
    const v = classifyReleaseCommand(`gh release create v1.2.3 --notes "fix stuff"`);
    expect(v.isRelease).toBe(true);
    expect(v.kind).toBe("gh-release-notes");
    expect(v.notesText).toBe("fix stuff");
  });

  it("detects gh release edit with --notes-file", () => {
    const v = classifyReleaseCommand(`gh release edit v1.2.3 --notes-file NOTES.md`);
    expect(v.kind).toBe("gh-release-notes");
    expect(v.notesFile).toBe("NOTES.md");
  });

  it("flags gh release with no notes at all as absent", () => {
    const v = classifyReleaseCommand(`gh release create v1.2.3`);
    expect(v.notesAbsent).toBe(true);
  });

  it("treats --generate-notes only as absent", () => {
    const v = classifyReleaseCommand(`gh release create v1.2.3 --generate-notes`);
    expect(v.notesAbsent).toBe(true);
  });

  it("treats command-substitution notes as unmeasurable", () => {
    const v = classifyReleaseCommand(`gh release create v1.2.3 --notes "$(cat NOTES.md)"`);
    expect(v.notesUnmeasurable).toBe(true);
  });

  it("detects annotated semver git tag message", () => {
    const v = classifyReleaseCommand(`git tag -a v2.0.0 -m "release"`);
    expect(v.kind).toBe("git-tag-message");
    expect(v.notesText).toBe("release");
  });

  it("ignores lightweight (non-annotated) tags", () => {
    expect(classifyReleaseCommand(`git tag v2.0.0`).isRelease).toBe(false);
  });

  it("ignores non-semver annotated tags", () => {
    expect(classifyReleaseCommand(`git tag -a nightly -m "x"`).isRelease).toBe(false);
  });

  it("detects semantic-release and its task-runner wrappers", () => {
    expect(classifyReleaseCommand(`npx semantic-release`).kind).toBe("semantic-release");
    // This marketplace's own entry point.
    expect(classifyReleaseCommand(`moon run repo:release-full`).kind).toBe("semantic-release");
    expect(classifyReleaseCommand(`moon run repo:release`).kind).toBe("semantic-release");
    // Direct task-file execution — the runner-agnostic form every wrapper
    // ultimately reduces to, and the one a consumer repo is most likely to use.
    expect(classifyReleaseCommand(`bash tasks/release/full`).kind).toBe("semantic-release");
  });

  it("ignores unrelated git/gh commands", () => {
    expect(classifyReleaseCommand(`git status`).isRelease).toBe(false);
    expect(classifyReleaseCommand(`gh pr list`).isRelease).toBe(false);
  });
});

// ============================================================================
// Layer 1b: notes-text extensiveness
// ============================================================================

describe("measureNotesExtensiveness", () => {
  it("passes a narrative paragraph + bullets", () => {
    const m = measureNotesExtensiveness(RICH_NOTES);
    expect(m.ok).toBe(true);
    expect(m.hasNarrative).toBe(true);
    expect(m.hasPointForm).toBe(true);
  });

  it("blocks a terse one-liner", () => {
    const m = measureNotesExtensiveness("fix stuff");
    expect(m.ok).toBe(false);
  });

  it("blocks bullets-only (no narrative)", () => {
    const m = measureNotesExtensiveness("* fix a\n* fix b\n* fix c\n* fix d");
    expect(m.hasPointForm).toBe(true);
    expect(m.hasNarrative).toBe(false);
    expect(m.ok).toBe(false);
  });

  it("blocks narrative-only (no point form)", () => {
    const m = measureNotesExtensiveness(RICH_NOTES.split("\n\n")[0]);
    expect(m.hasNarrative).toBe(true);
    expect(m.hasPointForm).toBe(false);
    expect(m.ok).toBe(false);
  });
});

// ============================================================================
// Layer 1c: commit-body inspection
// ============================================================================

describe("analyzeCommitBodies", () => {
  const richBody =
    "The pool lock was held across the client yield, so a slow consumer could " +
    "starve every other ClickHouse caller for the whole duration of its query. " +
    "Release the lock before yielding the client and re-acquire it only for the " +
    "reclaim path, which is short and non-blocking. Adds a regression test that " +
    "reproduces the starvation under concurrent access and asserts fair hand-off " +
    "between competing callers, plus telemetry that surfaces lock-wait time so a " +
    "future regression is caught in monitoring rather than by a stalled export.";

  it("passes when a releasable commit has a rich body with bullets", () => {
    const records: CommitRecord[] = [
      { hash: "aaaaaaaa", subject: "fix(python): release pool lock", body: withBullets(richBody, 4) },
    ];
    expect(analyzeCommitBodies(records).ok).toBe(true);
  });

  it("blocks thin releasable commits and lists them", () => {
    const records: CommitRecord[] = [
      { hash: "bbbbbbbb", subject: "fix(core): correct coefficient", body: "" },
      { hash: "cccccccc", subject: "feat(export): labels companions", body: "small" },
    ];
    const r = analyzeCommitBodies(records);
    expect(r.ok).toBe(false);
    expect(r.thinCommits.map((c) => c.hash)).toContain("bbbbbbbb");
  });

  it("allows when there are no releasable commits (chore-only)", () => {
    const records: CommitRecord[] = [
      { hash: "dddddddd", subject: "chore: bump deps", body: "" },
      { hash: "eeeeeeee", subject: "docs: fix typo", body: "" },
    ];
    expect(analyzeCommitBodies(records).ok).toBe(true);
  });

  it("treats a BREAKING CHANGE footer as releasable", () => {
    const records: CommitRecord[] = [
      { hash: "ffffffff", subject: "refactor: rework api", body: "BREAKING CHANGE: removed x" },
    ];
    expect(analyzeCommitBodies(records).releasableCount).toBe(1);
  });

  it("round-trips through parseGitLogRecords", () => {
    const raw = `h1\x1ffix: a\x1fbody one\x1eh2\x1ffeat: b\x1fbody two\x1e`;
    const recs = parseGitLogRecords(raw);
    expect(recs).toHaveLength(2);
    expect(recs[1].subject).toBe("feat: b");
  });
});

/** `text` followed by a blank line and `n` bullets. */
function withBullets(text: string, n: number): string {
  return `${text}\n\n${Array.from({ length: n }, (_, i) => `- change number ${i + 1}`).join("\n")}`;
}

const LONG_PROSE = "This sentence is long enough prose to satisfy both length thresholds. ".repeat(8).trim();

function commit(subject: string, body: string): CommitRecord {
  return { hash: "abcdef0123456789", subject, body };
}

describe("analyzeCommitBodies requires point form", () => {
  it.each([
    [0, false],
    [3, false],
    [4, true],
  ])("one long body with %i bullets → ok=%p", (n, ok) => {
    const r = analyzeCommitBodies([commit("feat: a", n ? withBullets(LONG_PROSE, n) : LONG_PROSE)]);
    expect(r.ok).toBe(ok);
    expect(r.bulletCount).toBe(n);
  });

  it("counts in total: 4 bullets spread over several commits pass", () => {
    const r = analyzeCommitBodies([
      commit("feat: a", withBullets(LONG_PROSE, 1)),
      commit("fix(x): b", withBullets("Short.", 2)),
      commit("perf: c", withBullets("Short.", 1)),
    ]);
    expect(r.ok).toBe(true);
    expect(r.bulletCount).toBe(4);
  });

  it("does not count bullets in non-releasable commits", () => {
    const r = analyzeCommitBodies([
      commit("feat: a", withBullets(LONG_PROSE, 3)),
      commit("docs: b", withBullets(LONG_PROSE, 6)),
      commit("chore: c", withBullets(LONG_PROSE, 6)),
    ]);
    expect(r.ok).toBe(false);
    expect(r.bulletCount).toBe(3);
  });

  it("counts a wrapped bullet once", () => {
    const wrapped = (n: number) =>
      Array.from({ length: n }, (_, i) => `- change ${i} wraps at the usual column and\n  carries on over a second line`).join("\n");
    expect(analyzeCommitBodies([commit("feat: a", `${LONG_PROSE}\n\n${wrapped(3)}`)]).ok).toBe(false);
    expect(analyzeCommitBodies([commit("feat: a", `${LONG_PROSE}\n\n${wrapped(4)}`)]).ok).toBe(true);
  });

  it("bullets do not excuse thin bodies: the length thresholds still apply", () => {
    const r = analyzeCommitBodies([commit("feat: a", withBullets("Short.", 4))]);
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toContain("chars");
  });

  it("both paths count the same bullets", () => {
    const text = `${LONG_PROSE}\n\n- a\n* b\n+ c\n1. d\n2) e\n   wrapped\n-not a bullet`;
    expect(countBullets(text)).toBe(5);
    expect(measureNotesExtensiveness(text).bulletCount).toBe(5);
    expect(analyzeCommitBodies([commit("fix: a", text)]).bulletCount).toBe(5);
  });

  it("the denial states found and needed, and never advises rewriting published commits", () => {
    const msg = buildCommitDenyMessage(
      "moon run repo:release-full",
      analyzeCommitBodies([commit("feat: a", withBullets(LONG_PROSE, 3))]),
    );
    expect(msg).toContain("carry 3 bullet items in total (need ≥4)");
    expect(msg).toContain("do NOT amend, rebase or force-push");
    expect(msg).not.toContain("Thin commits");
  });
});

const FAILING_GIT: GitRunner = () => ({ ok: false, stdout: "" });

describe("inspectReleasableCommitBodies (injected runner)", () => {
  it("fails open when git errors", () => {
    expect(inspectReleasableCommitBodies("/nowhere", FAILING_GIT).ok).toBe(true);
  });
});

// ============================================================================
// Layer 2: subprocess through the real hook
// ============================================================================

describe("hook wiring", () => {
  it("denies a terse gh release", () => {
    const r = runHook(`gh release create v1.2.3 --notes "fix stuff"`);
    expect(decision(r)).toBe("deny");
    expect(r.parsed!.hookSpecificOutput?.permissionDecisionReason).toContain("[RELEASE-NOTES-GUARD]");
  });

  it("denies a notes-absent gh release", () => {
    expect(decision(runHook(`gh release create v1.2.3`))).toBe("deny");
  });

  it("allows a rich gh release", () => {
    const r = runHook(`gh release create v1.2.3 --notes "${RICH_NOTES}"`);
    expect(decision(r)).toBe("allow");
  });

  it("allows via the RELEASE-NOTES-OK escape hatch", () => {
    const r = runHook(`gh release create v1.2.3 --notes "x"  # RELEASE-NOTES-OK: pure dependency bump only`);
    expect(decision(r)).toBe("allow");
  });

  describe("semantic-release against a real repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "release-notes-guard-"));
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    git("init", "-q", "--template=");
    git("commit", "-q", "--allow-empty", "-m", "chore: base");
    git("tag", "v1.0.0");
    afterAll(() => rmSync(repo, { recursive: true, force: true }));

    it("follows the commits since the last tag, and the escape still works", () => {
      const release = "moon run repo:release-full";
      expect(decision(runHook(release, "Bash", repo))).toBe("allow"); // nothing releasable
      git("commit", "-q", "--allow-empty", "-m", "feat: a", "-m", LONG_PROSE);
      const denied = runHook(release, "Bash", repo);
      expect(decision(denied)).toBe("deny");
      expect(denied.parsed!.hookSpecificOutput?.permissionDecisionReason).toContain("carry 0 bullet items in total (need ≥4)");
      expect(decision(runHook(`${release}  # RELEASE-NOTES-OK: commits already on main lack bullets`, "Bash", repo))).toBe("allow");
      git("commit", "-q", "--allow-empty", "-m", "fix: b", "-m", withBullets("Follow-up.", 4));
      expect(decision(runHook(release, "Bash", repo))).toBe("allow");
    }, 30_000);
  });

  it("allows unrelated commands (fast-path)", () => {
    expect(decision(runHook(`git status`))).toBe("allow");
    expect(decision(runHook(`ls -la`))).toBe("allow");
  });

  it("allows unmeasurable command-substitution notes (fail-open)", () => {
    expect(decision(runHook(`gh release create v1.2.3 --notes "$(cat NOTES.md)"`))).toBe("allow");
  });

  it("allows non-Bash tools", () => {
    expect(decision(runHook(`gh release create v1.2.3`, "Read"))).toBe("allow");
  });
});

/** Real hook runs from a repository whose pending commit has 0 bullets, so any measurement denies. */
describe("only a release run is judged, and only in the session's own repository", () => {
  const thin = mkdtempSync(join(tmpdir(), "release-notes-runs-"));
  afterAll(() => rmSync(thin, { recursive: true, force: true }));
  for (const args of [["init", "-q", "--template="], ["commit", "-q", "--allow-empty", "-m", "chore: base"], ["tag", "v1.0.0"], ["commit", "-q", "--allow-empty", "-m", "feat: a", "-m", LONG_PROSE]]) {
    const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: thin });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  }
  const FULL = "moon run repo:release-full";
  /** "deny", "allow" (silent), or "notice" (allowed with a message for the agent). */
  const outcome = (command: string): string => {
    const r = runHook(command, "Bash", thin);
    const context = r.parsed?.hookSpecificOutput?.additionalContext;
    return context ? `${context.includes("NOT CHECKED") ? "not checked" : "warning"}` : `${decision(r)}`;
  };

  it.each([
    FULL,
    `GH_TOKEN="$(gh auth token)" nohup ${FULL} > log 2>&1 &`,
    `bash -c '${FULL}'`,
    "bash tasks/release/full",
    "./tasks/release/version",
    "npx semantic-release --no-ci",
    "bunx semantic-release@latest",
    "npm exec -- semantic-release",
    "node_modules/.bin/semantic-release",
    `op run -- ${FULL}`,
    `${FULL}; cd /`,
  ])("measured: %s", (command) => expect(outcome(command)).toBe("deny"));

  it.each([
    `cd /elsewhere && ${FULL}`,
    `cd "$R"; ${FULL}`,
    `(cd /elsewhere && ${FULL})`,
    `pushd /elsewhere && ${FULL}`,
    `bash -c 'cd /elsewhere && ${FULL}'`,
    "env -C /elsewhere semantic-release",
    "yarn --cwd /elsewhere semantic-release",
    "bunx --cwd=/elsewhere semantic-release",
    `pueue add -w /elsewhere -- ${FULL}`,
    "bash /elsewhere/tasks/release/full",
    `ssh host 'cd repo && ${FULL}'`,
    `ssh host 'bash -s' <<'E'\ncd repo\n${FULL}\nE`,
    `cat > /tmp/r.sh <<'E'\ncd /elsewhere && ${FULL}\nE\nbash /tmp/r.sh`,
  ])("allowed, NOT CHECKED: %s", (command) => expect(outcome(command)).toBe("not checked"));

  it.each([
    "cat tasks/release/full",
    "grep -rn semantic-release tasks/release",
    "git commit -m 'fix: explain semantic-release notes'",
    `gh pr create --title x --body 'then ${FULL}'`,
    `orca orchestration send --body 'run ${FULL}'`,
    `cat > notes.md <<'E'\n${FULL}\ngh release create v1.2.3\nE`,
    "npm install semantic-release",
    "semantic-release --version",
    "ls # tasks/release",
  ])("a mention is not a run: %s", (command) => expect(outcome(command)).toBe("allow"));

  it.each(["moon run repo:release-dry", "moon run repo:release-status", "npx semantic-release --dry-run"])(
    "nothing is published, so it only warns: %s",
    (command) => expect(outcome(command)).toBe("warning"),
  );

  it("takes the escape the release task reads, with a real reason", () => {
    expect(outcome(`RELEASE_NOTES_OK="commits already on main lack bullets" ${FULL}`)).toBe("allow");
    expect(outcome(`export RELEASE_NOTES_OK='commits already on main lack bullets'; ${FULL}`)).toBe("allow");
    expect(outcome(`RELEASE_NOTES_OK=yes ${FULL}`)).toBe("deny");
  });

  // Measured 2026-12-30: all refusals of the week before came from text. In a plain call it no longer counts.
  it.each([
    `orca orchestration ask --question 'may I run gh release create v1.2.3 now?'`,
    `git commit -m 'docs: when to use gh release create'`,
    `cat > plan.md <<'E'\nThen gh release create v1.2.3.\nE`,
    `for c in 'echo a' 'gh release create v1'; do printf '%s' "$c"; done`,
    `grep -rn 'git tag -a v1.2.3 -m x' docs`,
    `git tag -l v1.2.3; git commit -m 'cut with git tag -a v1.2.3 -m x'`,
    `gh release view v1.2.3; echo "then gh release edit v1.2.3"`,
    `git -C . status; cat > plan.md <<'E'\ngh release create v1.2.3\nE`,
  ])("a named gh release or tag is not a run: %s", (command) => expect(outcome(command)).toBe("allow"));

  it.each([
    "bash -c 'gh release create v1.2.3'",
    "ssh host 'gh release create v1.2.3'",
    "ssh host 'bash -s' <<'E'\ngh release create v1.2.3\nE",
    "bash <<'E'\ngh release create v1.2.3\nE",
    "eval 'gh release create v1.2.3'",
    "GH_TOKEN=x timeout --foreground 60 /opt/homebrew/bin/gh release create v1.2.3",
    "for r in a b; do gh release create v1.2.3 -R o/$r; done",
    "cat > /tmp/r.sh <<'E'\ngh release create v1.2.3\nE\nbash /tmp/r.sh",
    "cat > /tmp/r.sh <<'E'\ngh release create v1.2.3\nE\n. /tmp/r.sh",
    "git -C /x -c user.name=a tag -a v1.2.3 -m 'cut'",
    "echo 'gh release create notes'; gh release create v1.2.3 --notes 'thin'",
    "gh release create v1.2.3 'unclosed",
    "cmd='gh release create v1.2.3'; $cmd",
    `cmd='gh release create v1.2.3'; eval "$cmd"`,
    `cmd='gh release create v1.2.3'; bash -c "$cmd"`,
    "op run -- gh release create v1",
    "orca terminal send --text 'gh release create v1.2.3' --enter",
    "cat <<'EOF' | bash\ngh release create v1.2.3\nEOF",
    "cat >ship.sh <<'EOF'\n#!/bin/bash\ngh release create v1.2.3\nEOF\nchmod +x ship.sh && ./ship.sh",
    "cat >ship.sh <<'EOF'\n#!/bin/bash\ngh release create v1.2.3\nEOF\nbash -eu ship.sh",
    "cat > ship.sh <<'E'\ngh release create v1.2.3\nE\nsh <ship.sh",
    "cat >ship <<'EOF'\ngit tag -a v1.2.3 -m tiny\nEOF\nchmod +x ship; ./ship",
    "cat >ship <<'EOF'\ngh release create v1.2.3\nEOF\nchmod +x ship; PATH=.:$PATH ship",
    // Another language may run its text, whatever the function is called, so the text counts, also as a mere sample.
    `python3 -c 'import helper; helper.run("gh release create v1.2.3")'`,
    `python3 - <<'E'\nsamples = ["gh release create v1.2.3"]\nE`,
  ])("still refused where it runs, or where the call is not plain: %s", (command) => expect(outcome(command)).toBe("deny"));

  it("shows the release at fault, not the first one or the first line", () => {
    const shown = (command: string): string => /BLOCKED: (.*)/.exec(runHook(command, "Bash", thin).parsed?.hookSpecificOutput?.permissionDecisionReason ?? "")?.[1] ?? "";
    expect(shown(`gh release create v1.2.3 --notes '${GOOD}'; gh release create v1.2.4 --notes thin`)).toContain("v1.2.4");
    expect(shown("cd /x\nbash -c 'gh release create v1.2.5'")).toContain("v1.2.5");
  });

  it("answers a very long call at once", () => {
    const start = performance.now();
    expect(outcome(`${"gh release create v1; ".repeat(2400)}"`)).toBe("deny");
    expect(performance.now() - start).toBeLessThan(5000); // starting the hook on a busy computer included
  });

  const GOOD = withBullets(LONG_PROSE, 4).replaceAll("'", "").replaceAll('"', "");
  it.each([
    ["the second of two releases", `gh release create v1.2.3 --notes '${GOOD}'; gh release create v1.2.4 --notes thin`],
    ["a tag behind a good release", `gh release create v1.2.3 --notes '${GOOD}' && git tag -a v1.2.3 -m cut`],
    ["a release behind one whose notes are in a file", `gh release create v1.2.3 -F /nowhere/n.md; gh release create v1.2.4`],
    ["a release behind notes that cannot be measured", `gh release create v1.2.3 --notes "$(cat n.md)"; gh release create v1.2.4`],
  ])("each release is judged by itself: %s", (_name, command) => expect(outcome(command)).toBe("deny"));

  it.each([
    ["one good release", `gh release create v1.2.3 --notes '${GOOD}'`],
    ["asking for help", "gh release create --help; git tag --help"],
    ["asking for help, short", "gh release create -h"],
    ["notes from the tag", "gh release create v1.2.3 --notes-from-tag"],
  ])("passes: %s", (_name, command) => expect(outcome(command)).toBe("allow"));

  it("does not wait on a notes file that is no ordinary file, and measures only the start of a huge one", () => {
    const pipe = join(thin, "pipe");
    if (Bun.spawnSync(["mkfifo", pipe]).exitCode !== 0) throw new Error("mkfifo failed");
    expect(outcome(`gh release create v1.2.3 -F ${pipe}`)).toBe("allow");
    writeFileSync(join(thin, "huge.md"), "x".repeat(2_000_000));
    expect(outcome(`gh release create v1.2.3 -F ${join(thin, "huge.md")}`)).toBe("deny");
    writeFileSync(join(thin, "thin.md"), "thin");
    expect(outcome("gh release create v1.2.3 -F thin.md")).toBe("deny");
  });

  it("gh release and version tags keep their blocks", () => {
    for (const command of [`gh release create v1.2.3 --notes "about semantic-release"`, "gh release create v1.2.3", `cd /elsewhere && git tag -a v1.2.3 -m "semantic-release cut"`, `RELEASE_NOTES_OK="long enough reason" gh release create v1.2.3`]) {
      expect([command, outcome(command)]).toEqual([command, "deny"]);
    }
  });
});

/**
 * A long low-sentence block must not mask a real narrative elsewhere.
 *
 * The measurer used to keep only the LONGEST paragraph and judge that one. v27.0.1's
 * notes carry a 4-sentence narrative AND an 11-row aligned redaction table; the table
 * accumulates as a single 583-char "paragraph" whose lone sentence terminator is the full
 * stop in "DR. EXAMPLE". Being longest, it became the paragraph under test and correct notes
 * were refused.
 *
 * This matters more than a missed catch. A guard that blocks good notes trains authors to
 * reach for the escape hatch, and the escape hatch then waves through the real misses too.
 */
describe("narrative detection is per-paragraph, not longest-paragraph", () => {
  const NARRATIVE =
    "This release completes a partial scrub shipped earlier. An audit swept every tracked " +
    "file across five dimensions and verified each hit against both failure modes. " +
    "Twenty-six identifiers survived verification. All of them are redacted here now.";

  const ALIGNED_TABLE = [
    "  project-alpha-listing       -> vehicle-appraisal",
    "  acct-000000                  -> example-account",
    "  client-system                -> example-client",
    "  careers-microsite            -> example-job-board",
    "  DR. EXAMPLE                  -> OWNER",
    "  Alice, Bob                   -> {{CONTACT}}",
  ].join("\n");

  const BULLETS = ["* one", "* two", "* three", "* four"].join("\n");

  it("accepts notes whose longest block is an aligned table", () => {
    const notes = `${NARRATIVE}\n\n${ALIGNED_TABLE}\n\n${BULLETS}\n`;
    expect(ALIGNED_TABLE.length).toBeGreaterThan(NARRATIVE.length);
    expect(measureNotesExtensiveness(notes).hasNarrative).toBe(true);
  });

  it("order does not matter — the table first is still fine", () => {
    expect(
      measureNotesExtensiveness(`${ALIGNED_TABLE}\n\n${NARRATIVE}\n\n${BULLETS}\n`).hasNarrative,
    ).toBe(true);
  });

  it("still REJECTS notes that genuinely have no narrative", () => {
    // The fix must not turn the gate off. A table plus bullets and no prose still fails.
    const measured = measureNotesExtensiveness(`${ALIGNED_TABLE}\n\n${BULLETS}\n`);
    expect(measured.hasNarrative).toBe(false);
    expect(measured.ok).toBe(false);
  });

  it("reports the near-miss prose rather than the longest block", () => {
    // The old message said "583 chars / 1 sentences", pointing at a table and telling the
    // author nothing about the prose they needed to lengthen.
    const shortProse = "Too short. Still short. Yet short.";
    const measured = measureNotesExtensiveness(`${shortProse}\n\n${ALIGNED_TABLE}\n\n${BULLETS}\n`);
    expect(measured.hasNarrative).toBe(false);
    expect(measured.narrativeChars).toBeLessThan(ALIGNED_TABLE.length);
  });
});

/**
 * The case that only the per-paragraph check catches.
 *
 * Preferring the most-sentences run fixes the aligned-table masking above, but it is not
 * sufficient on its own: a SHORT high-sentence paragraph can outrank a LONG qualifying one
 * and fail the char threshold on the qualifying paragraph's behalf. Only asking "did any
 * paragraph meet both bars" is correct. Without this test the per-paragraph check could be
 * reverted with the suite still green — verified by mutation.
 */
describe("a short punchy paragraph does not veto a long qualifying one", () => {
  // Five sentences, comfortably under the 240-char narrative floor.
  const SHORT_PUNCHY = "One. Two. Three. Four. Five.";

  // Three sentences, comfortably over it.
  const LONG_QUALIFYING =
    "This release reworks how the publishing pipeline assembles its notes, because the " +
    "previous path silently dropped most of the body before it ever reached the page. " +
    "The parser, the template and the reflow each contributed a distinct failure. " +
    "None of them showed up until rendered output was compared against the commit.";

  const BULLETS = ["* one", "* two", "* three", "* four"].join("\n");

  it("accepts when the qualifying paragraph is not the one with most sentences", () => {
    expect(SHORT_PUNCHY.length).toBeLessThan(240);
    expect(LONG_QUALIFYING.length).toBeGreaterThan(240);
    const notes = `${SHORT_PUNCHY}\n\n${LONG_QUALIFYING}\n\n${BULLETS}\n`;
    expect(measureNotesExtensiveness(notes).hasNarrative).toBe(true);
  });
});
