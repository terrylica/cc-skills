#!/usr/bin/env bun
/**
 * Case table + mutation harness for the review-round gate's pure core.
 *
 * THE BASELINE ASSERTION IS FIRST AND IS NOT DECORATION. On PR #508 a mutation harness reported
 * 18/18 kills that were all fabricated by a usage error: it never asserted the UNMUTATED baseline
 * was green, so every "kill" was the harness failing to run. Any mutation table without a baseline
 * check is measuring itself.
 */

import { describe, expect, test } from "bun:test";
import {
  classify,
  commandDirectories,
  gatedCommandDirectory,
  ghRepoFlag,
  overrideReason,
  prCreateBaseBranch,
  sha256,
  prCreateHeadBranch,
  runsRecordStep,
  undraftTarget,
  validateArtifact,
  type RepoFacts,
  type ReviewRoundArtifact,
} from "./review-round-artifact.ts";

const DIFF = "diff --git a/x b/x\n+one line\n";

function facts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    headSha: "3b0cdfc7a1b2c3d4e5f60718293a4b5c6d7e8f90",
    baseSha: "e3acafc1000000000000000000000000000000aa",
    diffText: DIFF,
    changedPaths: ["src/a.ts", "src/b.ts"],
    ...overrides,
  };
}

function artifact(overrides: Partial<ReviewRoundArtifact> = {}): ReviewRoundArtifact {
  return {
    schema: 1,
    head_sha: facts().headSha,
    base_sha: facts().baseSha,
    diff_sha256: sha256(DIFF),
    recorded_at: "2026-09-04T00:00:00Z",
    files: [
      { path: "src/a.ts", verdict: "Checked the null path; the early return is unreachable." },
      { path: "src/b.ts", verdict: "New bound is per-panel and mutation-killed at this SHA." },
    ],
    ...overrides,
  };
}

describe("BASELINE", () => {
  test("an honest artifact against matching facts is accepted", () => {
    const result = validateArtifact(artifact(), facts());
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("classify — commands that must be GATED", () => {
  const gated: [string, string][] = [
    ["gh pr ready 613", "pr-ready"],
    ["gh pr create --title x --body-file b.md", "pr-create"],
    ["/opt/homebrew/bin/gh pr ready 613", "pr-ready"],
    ["GH_ORGS=example-org gh pr ready 613", "pr-ready"],
    // A QUOTED assignment value containing a space. The inherited COMMAND_POSITION used `\S*` for
    // the value, which stops at the first space, so these did not match a command position at all
    // and the gate silently ALLOWED them — a total bypass available to anyone who quotes an env
    // var. It also made the gate's own override resolve to `allow` instead of `ask`. The unquoted
    // case above passes either way, which is exactly why this needs its own row.
    ['GH_ORGS="Acme Labs" gh pr ready 613', "pr-ready"],
    ["GH_ORGS='Acme Labs' gh pr create --title t --body-file b.md", "pr-create"],
    ["env GH_ORGS=x sudo gh pr ready 613", "pr-ready"],
    // A WRAPPER'S OWN FLAGS. `env` was an accepted wrapper but `env -u NAME` was not, so `gh` fell
    // outside every command position and this gate silently ALLOWED it. The spelling was this
    // plugin's own house style until 2026-10-02 (`env -u AI_AGENT -u CLAUDECODE bun ...` on every
    // hooks.json entry), so it is the form an agent copying local convention would most likely produce. Each row
    // below fails against the pre-fix COMMAND_POSITION; the `-i` row is separate because a
    // value-less flag and a value-taking one cannot share a pattern without one of them swallowing
    // the command that follows.
    ["env -u AI_AGENT gh pr ready 613", "pr-ready"],
    ["env -u AI_AGENT -u CLAUDECODE gh pr ready 613", "pr-ready"],
    ["env --unset=GH_TOKEN gh pr ready 613", "pr-ready"],
    ["env -i gh pr ready 613", "pr-ready"],
    ["nice gh pr ready 613", "pr-ready"],
    ["timeout 60 gh pr ready 613", "pr-ready"],
    ["cd /tmp && gh pr ready 613", "pr-ready"],
    ["git push", "push"],
    ["git push --force-with-lease origin feat", "push"],
    ['gh pr comment 1 --body "line one\nline two"', "inline-body"],
    [`gh pr create --title t --body "${"x".repeat(301)}"`, "inline-body"],
    // ADDED BECAUSE A MUTATION SURVIVED, and it exposed a real bypass rather than a missing test.
    // `--draft` inside a quoted TITLE has whitespace on both sides, so a plain word-boundary flag
    // test matched it and silently exempted a non-draft PR. Flags are now tested with quoted spans
    // stripped. Without this case the whole `--draft` detection could be replaced by a bare
    // substring check and nothing would go red.
    ['gh pr create --title "add a --draft flag to signal" --body-file b.md', "pr-create"],
    ["gh pr create --title 'support --draft mode' --body-file b.md", "pr-create"],
  ];
  for (const [command, kind] of gated) {
    test(`${kind}: ${command.slice(0, 48)}`, () => {
      expect(classify(command).kind).toBe(kind as never);
    });
  }
});

describe("classify — commands that must be ALLOWED", () => {
  const allowed = [
    // A draft never enters the reviewer's queue, so it is not a review event.
    "gh pr create --draft --title x --body-file b.md",
    // NOTE: `gh pr ready --undo` is NOT in this list any more. It is still never gated, but it is
    // no longer INVISIBLE: it now classifies as `pr-undraft` so the gate can clear the reviewable
    // mark. See the dedicated describe block below — collapsing it to null is what let the mark
    // survive a re-draft forever.
    // The words appear inside an argument, not at a command position.
    'echo "then run gh pr ready 613"',
    'gh pr comment 1 --body "Rebased; CI green."',
    "gh pr list --author @me",
    "gh pr view 604 --json state",
    "git status",
    "git commit -m 'x'",
    "ls -la",
  ];
  for (const command of allowed) {
    test(`allowed: ${command.slice(0, 48)}`, () => {
      expect(classify(command).kind).toBeNull();
    });
  }
});

describe("leaving the review queue is observed, not ignored", () => {
  // The first version returned {kind:null} here, making `--undo` indistinguishable from `ls -la`.
  // The gate therefore had no moment at which to notice the branch had left the queue, and the
  // reviewable mark outlived the re-draft — while this module's own comment claimed `--undo`
  // "removes work from the queue". The comment described an intent the code did not implement.
  const undoCases = [
    "gh pr ready 613 --undo",
    "GH_ORGS='Acme Labs' gh pr ready 613 --undo",
    "/opt/homebrew/bin/gh pr ready 613 --undo",
  ];
  for (const command of undoCases) {
    test(`pr-undraft: ${command.slice(0, 48)}`, () => {
      expect(classify(command).kind).toBe("pr-undraft");
    });
  }

  test("a --undo mentioned inside a quoted body is NOT a transition", () => {
    // Otherwise a PR comment discussing `--undo` would silently clear the mark.
    expect(classify('gh pr comment 1 --body "run gh pr ready 613 --undo next"').kind).not.toBe(
      "pr-undraft",
    );
  });

  // WHICH branch leaves the queue. Knowing that a transition happened is useless if the gate then
  // applies it to whatever branch the terminal happens to be sitting in — measured 2026-09-08, five
  // re-drafts from one worktree cleared exactly one mark, and not one of the five correct ones.
  const targetCases: Array<[string, string | null]> = [
    ["gh pr ready --undo 666", "666"],
    ["gh pr ready 666 --undo", "666"],
    ["gh pr ready --undo", null], // bare form: gh itself falls back to the current branch
    ["gh pr ready", null],
    ["gh pr ready --undo my-feature-branch", "my-feature-branch"],
    ["gh pr ready --undo https://github.com/o/r/pull/666", "https://github.com/o/r/pull/666"],
    // -R consumes its value; owner/repo must not be mistaken for the PR.
    ["gh pr ready -R example-org/research-repo --undo 666", "666"],
    ["gh pr ready --repo example-org/research-repo --undo 666", "666"],
    // ...but the inline `=` form consumes nothing, so the next token IS the target.
    ["gh pr ready --repo=example-org/research-repo --undo 666", "666"],
    // The quoted span is the PAYLOAD here, not a flag test — withoutQuotedSpans would empty it.
    ['gh pr ready --undo "my branch"', "my branch"],
    ["gh pr ready --undo 'my branch'", "my branch"],
    // Trailing pipeline/redirection is not an argument.
    ["gh pr ready --undo 666 | tee /tmp/log", "666"],
    ["gh pr ready --undo 666 && echo done", "666"],
  ];
  for (const [command, expected] of targetCases) {
    test(`undraftTarget(${command.slice(0, 52)}) → ${expected ?? "null"}`, () => {
      expect(undraftTarget(command)).toBe(expected as never);
    });
  }

  test("an unresolvable shell substitution is returned verbatim, not guessed at", () => {
    // The caller resolves it with `gh pr view`, which fails, and then unmarks NOTHING. Inventing a
    // branch here would be the fail-open this whole change exists to close.
    expect(undraftTarget("gh pr ready --undo $PR_NUMBER")).toBe("$PR_NUMBER");
  });
});

describe("override", () => {
  test("a 12+ char reason at the command head is accepted", () => {
    expect(overrideReason('REVIEW_ROUND_OK="urgent revert of a broken merge" gh pr ready 1')).toBe(
      "urgent revert of a broken merge",
    );
  });
  test("a short reason does not disarm the gate", () => {
    expect(overrideReason('REVIEW_ROUND_OK="short" gh pr ready 1')).toBeNull();
  });
  test("the token inside a --body does NOT disarm the gate", () => {
    // git-worktree-guard anchors its override loosely and this exact shape is a measured bypass
    // there: the token appearing anywhere in the command disarms it.
    expect(
      overrideReason('gh pr comment 1 --body "we set REVIEW_ROUND_OK=\\"because reasons here\\" earlier"'),
    ).toBeNull();
  });
  test("the token later in a compound command does not disarm it", () => {
    expect(overrideReason('cd /tmp && REVIEW_ROUND_OK="a good long reason" gh pr ready 1')).toBeNull();
  });
});

describe("validateArtifact — each structural rule can fail", () => {
  test("S0: a missing artifact DENIES rather than passing", () => {
    // The single most important line in the module: absence must never resolve to permission.
    const r = validateArtifact(null, facts());
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toContain("no self-review record");
  });

  test("S1: a record from an earlier commit is rejected", () => {
    const r = validateArtifact(artifact({ head_sha: "0".repeat(40) }), facts());
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("predates the code");
  });

  test("S1: a 7-char prefix of HEAD is NOT accepted", () => {
    const r = validateArtifact(artifact({ head_sha: facts().headSha.slice(0, 7) }), facts());
    expect(r.ok).toBe(false);
  });

  test("S2: an edit after recording invalidates the record", () => {
    const r = validateArtifact(artifact(), facts({ diffText: `${DIFF}+another line\n` }));
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("diff has changed");
  });

  test("S3: a changed file with no verdict is rejected", () => {
    const r = validateArtifact(artifact(), facts({ changedPaths: ["src/a.ts", "src/b.ts", "src/c.ts"] }));
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("no recorded verdict");
  });

  test("S3: a verdict for a file NOT in the diff is rejected", () => {
    // The subset direction. Without this, a record could name files it never examined.
    const r = validateArtifact(artifact(), facts({ changedPaths: ["src/a.ts"] }));
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("not in the diff");
  });

  test("S4: a one-word verdict is rejected", () => {
    const a = artifact();
    a.files[0].verdict = "ok";
    const r = validateArtifact(a, facts());
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("under 24 characters");
  });

  test("S5: the same verdict reused across files is rejected", () => {
    const a = artifact();
    a.files[1].verdict = a.files[0].verdict;
    const r = validateArtifact(a, facts());
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("not distinct");
  });

  test("S5 does not fire on a single-file change", () => {
    const r = validateArtifact(
      artifact({ files: [{ path: "src/a.ts", verdict: "Only file; checked the boundary case." }] }),
      facts({ changedPaths: ["src/a.ts"] }),
    );
    expect(r.ok).toBe(true);
  });

  test("an unknown schema version is rejected", () => {
    const r = validateArtifact(artifact({ schema: 2 }), facts());
    expect(r.ok).toBe(false);
  });
});

describe("prCreateHeadBranch — which branch a gh pr create submits", () => {
  const cases: Array<[string, string | null]> = [
    ["gh pr create --head feature --title t", "feature"],
    ["gh pr create -H feature", "feature"],
    ["gh pr create --head=feature --title t", "feature"],
    ["gh pr create --head owner:feature", "feature"],
    ["gh pr create --repo o/r --base main --head feat/x --body-file /tmp/b.md", "feat/x"],
    // A value-taking flag's value is never read as the head, even when it looks like one.
    ["gh pr create --title --head --body x", null],
    ["gh pr create --title t --body-file f", null],
    ["gh pr create", null],
    // An operator ends the command: nothing after it belongs to gh.
    ["gh pr create --title t && git log --head x", null],
    ["gh pr create --head && echo x", null],
    ["gh pr create --head=feature && echo done", "feature"],
    ["REVIEW_ROUND_OK='a reason here' gh pr create --head feature", "feature"],
    ["gh pr view --head feature", null],
    ["echo gh pr create --head feature", null],
  ];
  for (const [command, expected] of cases) {
    test(`prCreateHeadBranch(${command.slice(0, 56)}) → ${expected ?? "null"}`, () => {
      expect(prCreateHeadBranch(command)).toBe(expected as never);
    });
  }
});

describe("gatedCommandDirectory: where the gated command runs (2026-10-17)", () => {
  const S = "/home/u/repo";
  const H = "/home/u";
  const cases: Array<[string, string | null]> = [
    ["gh pr ready 12", null],
    ["cd ../repo-wt && gh pr ready 12", "/home/u/repo-wt"],
    ['cd "/abs/wt" && gh pr create --title t', "/abs/wt"],
    ["cd ~/wt && gh pr ready", "/home/u/wt"],
    // Not followed (found in review): the gated command may not run where the cd went.
    ["cd ~/wt; gh pr ready", null],
    ["cd ~/wt\ngh pr ready", null],
    ["(cd ../wt && true); git push", null],
    ["{ cd ../wt; }; git push", null],
    ["pushd ../wt && popd && git push", null],
    ['git -C "../my wt" push', "/home/u/my wt"],
    ["cd $HOME/wt && git push", "/home/u/wt"],
    ["git -C ../wt push", "/home/u/wt"],
    ["git -C ../wt -c push.default=current push origin HEAD", "/home/u/wt"],
    ["cd sub && git -C ../other push", "/home/u/repo/other"],
    ["cd $WT && gh pr ready", null],
    ["cd - && gh pr ready", null],
    ["cd $(git rev-parse --show-toplevel) && gh pr ready", null],
    ["cd ../wt && ls", null],
    ["env -u GH_TOKEN gh pr ready 3", null],
    ["cd ../wt && env -u GH_TOKEN gh pr ready 3", "/home/u/wt"],
  ];
  for (const [command, expected] of cases) {
    test(`${command} → ${expected ?? "null"}`, () => {
      expect(gatedCommandDirectory(command, S, H)).toBe(expected);
    });
  }
});

describe("prCreateBaseBranch / ghRepoFlag", () => {
  test("--base, -B and --base= are read; absent is null", () => {
    expect(prCreateBaseBranch("gh pr create --base develop --title t")).toBe("develop");
    expect(prCreateBaseBranch("gh pr create -B release/1 --title t")).toBe("release/1");
    expect(prCreateBaseBranch("gh pr create --base=main")).toBe("main");
    expect(prCreateBaseBranch("gh pr create --title 'about --base x'")).toBeNull();
  });
  test("--repo is read from gh pr ready and gh pr create", () => {
    expect(ghRepoFlag("gh pr ready 5 --repo o/r")).toBe("o/r");
    expect(ghRepoFlag("gh pr create -R o/r --title t")).toBe("o/r");
    expect(ghRepoFlag("gh pr ready 5")).toBeNull();
  });
});

describe("git push after git's global options is a push", () => {
  test.each([
    ["git -C ../wt push", "push"],
    ["git -c core.x=y push origin HEAD", "push"],
    ["git --no-pager push", "push"],
    ['git -C "../my wt" push', "push"],
    ["git -C '../my wt' push origin HEAD", "push"],
    ["git -C ../wt log --oneline", null],
  ])("%s → %s", (command, expected) => {
    expect(classify(command).kind).toBe(expected as never);
  });
});

// 2026-10-19: a PR body written with `cat > body.md <<'EOF'` containing "(now 25 guards)" made the
// gate measure the session checkout instead of the worktree and deny a valid record; a body that
// merely mentioned the gated command was classified as running it. Heredoc bodies written to a file
// are text. Bodies fed to a shell are code and still count; an unterminated heredoc stays as it was.
describe("heredoc bodies are text unless a shell runs them (2026-10-19)", () => {
  const BODY_PARENS = "cat > /tmp/b.md <<'EOF'\nnow 25 guards (was 24) {and more}\nEOF\n";

  test.each([
    [BODY_PARENS + "cd /abs/wt && gh pr create --title t", "/abs/wt"],
    ["cat <<EOF > /tmp/b.md\n(x)\nEOF\ncd ../wt && gh pr ready 3", "/home/u/wt"],
    // A body fed to a shell is code: a `(` there is a real group, so the walk stops.
    ["bash <<'EOF'\n(cd /elsewhere)\nEOF\ncd /abs/wt && gh pr ready", null],
    // Unterminated: nothing is stripped, so the `(` still stops the walk.
    ["cat > /tmp/b.md <<'EOF'\n(x)\ncd /abs/wt && gh pr ready", null],
  ])("gatedCommandDirectory %j → %s", (command, expected) => {
    expect(gatedCommandDirectory(command, "/home/u/repo", "/home/u")).toBe(expected as never);
  });

  test.each([
    ["cat > /tmp/b.md <<'EOF'\ngh pr create --fill\nEOF\nls", null],
    ["cat > /tmp/b.md <<'EOF'\n- then git push origin main\nx | gh pr ready 3\nEOF\necho done", null],
    ["bash <<'EOF'\ngh pr create --fill\nEOF", "pr-create"],
    ["sh -s <<EOF\ngit push origin HEAD\nEOF", "push"],
    ["cat <<EOF\ngh pr create --fill", "pr-create"],
    [BODY_PARENS + "gh pr create --title t", "pr-create"],
  ])("classify %j → %s", (command, expected) => {
    expect(classify(command).kind).toBe(expected as never);
  });
});

// cc-skills#21: classification is made on what the shell would RUN (the shared static walker), not
// on what the text MENTIONS. Every MENTION row below is gated by the old raw-text classifier, so a
// mutant that restores raw-text matching turns each of them red.
describe("quoted mentions of a gated command are not invocations (#21)", () => {
  test.each([
    // The three shapes measured 2026-10-19, each denied by the raw-text classifier.
    ['grep -nE "ready|gh pr create --fill" plugins/itp-hooks/hooks/lib/review-round-artifact.ts', null],
    [`d=/tmp/wt; jq -n --arg c "cd $d && gh pr create --title t --body-file b.md" '{tool_input:{command:$c}}'`, null],
    ['bun hooks/probe.ts "cd /tmp && git push origin HEAD"', null],
    // Same class: a quoted argument, a commit message, a comment.
    ['git commit -m "docs: say to run tests && git push afterwards"', null],
    ["echo 'step 1; gh pr ready 12'", null],
    ["ls # later; gh pr create --fill", null],
    ["printf '%s\\n' \"(gh pr create --fill)\"", null],
  ])("MENTION %j → %s", (command, expected) => {
    expect(classify(command).kind).toBe(expected as never);
  });

  test.each([
    // What the walker looks through is still gated, including spellings the regex never saw.
    ["bash -c 'gh pr ready 12'", "pr-ready"],
    ["x=$(gh pr create --fill)", "pr-create"],
    ["if true; then gh pr ready 12; fi", "pr-ready"],
    ["{ git push; }", "push"],
    ["! git -C ../wt push", "push"],
    ["/usr/local/bin/gh pr create --title t --body-file b.md", "pr-create"],
    ["GH pr ready 12", "pr-ready"],
    // A value-taking flag's value is not a flag: this titles a PR "--draft", it is not a draft.
    ["gh pr create --title --draft --body-file b.md", "pr-create"],
    ["gh pr create --draft=true --title x", null],
    // The inline body is the quoted value, or the source when it is composed in place.
    ["gh pr create --title t --body \"$(cat <<'EOF'\nline one\nline two\nEOF\n)\"", "inline-body"],
    [`gh pr create --title t --body="${"y".repeat(301)}"`, "inline-body"],
    ['gh pr create --title t --body "Short body."', "pr-create"],
  ])("INVOCATION %j → %s", (command, expected) => {
    expect(classify(command).kind).toBe(expected as never);
  });

  test.each([
    // FAIL CLOSED: input the walker cannot lex completely is classified by the old text path,
    // which gates these. A mutant that trusts an incomplete walk returns null for each.
    ['echo "unterminated; gh pr create --fill', "pr-create"],
    ["echo 'it is; gh pr ready 12", "pr-ready"],
    ["echo $(printf '%s' '; git push origin HEAD'", "push"],
    // A shell behind a reserved word: the walker does not attribute this heredoc to a shell.
    ["if true; then bash <<'EOF'\ngh pr create --fill\nEOF\nfi", "pr-create"],
  ])("UNLEXABLE %j → %s", (command, expected) => {
    expect(classify(command).kind).toBe(expected as never);
  });

  test("matched names the invocation, and where the walker found it", () => {
    expect(classify("bash -c 'gh pr ready 12'").matched).toBe("gh pr ready (in shell -c script)");
    expect(classify("git -C ../wt push origin").matched).toBe("git -C ../wt push");
  });
});

describe("commandDirectories and runsRecordStep: the chained-record push (2026-11-12)", () => {
  const S = "/home/u/repo";
  const H = "/home/u";
  const INCIDENT =
    'cd ~/wt && R="$(cc-plugin-root itp-hooks)/hooks/lib/review-round-cli.ts"; args=(); for f in $(git diff --name-only); ' +
    'do case $f in a.txt) v="x";; *) v="y";; esac; echo "$f=$v"; done; bun "$R" record --from /tmp/review-record.json 2>&1 | tail -3 && git push';

  test("the incident command is not located, which is why the gate needs the candidates", () => {
    expect(gatedCommandDirectory(INCIDENT, S, H)).toBeNull();
    expect(commandDirectories(INCIDENT, S, H)).toEqual(["/home/u/wt"]);
  });

  test.each([
    ["cd ../wt; git push", ["/home/u/wt"]],
    ["cd ../wt\ngit push", ["/home/u/wt"]],
    ["cd /a && cd b; git -C ../c push", ["/a", "/a/b", "/a/c"]],
    ['cd "$WT"; git push', []],
    ["git push", []],
  ])("commandDirectories %j → %j", (command, expected) => {
    expect(commandDirectories(command, S, H)).toEqual(expected);
  });

  test.each([
    [INCIDENT, true],
    ["bun /p/hooks/lib/review-round-cli.ts record --from /tmp/review-record.json && git push", true],
    ["bun /p/hooks/lib/review-round-cli.ts status; git push", false],
    ["git push # record later", false],
  ])("runsRecordStep %j → %s", (command, expected) => {
    expect(runsRecordStep(command)).toBe(expected);
  });
});
