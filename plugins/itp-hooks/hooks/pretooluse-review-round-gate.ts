#!/usr/bin/env bun
/**
 * PreToolUse gate: work does not reach a human reviewer until a local adversarial pass has been
 * recorded AT THE EXACT COMMIT being shown.
 *
 * Measured motivation is in lib/review-round-artifact.ts. The short version: 73% of this
 * reviewer's attention is RE-review, and PRs over 900 lines cost 7.43 rounds each against 1.36 for
 * PRs under 400. Rounds are the scarce resource, not pull requests -- so this meters the
 * transition to reviewable and each subsequent push, rather than capping how many PRs may be open.
 *
 * WHAT IT CANNOT DO, said plainly here because the deny message says it too: this is not a
 * containment boundary. `"disableAllHooks": true` in any settings file switches off this guard and
 * every other one, `gh api` and a browser reach GitHub without touching a gated command string, and
 * a PR opened outside this gate is never recorded so its pushes go unmetered. The claim is that
 * going around it is CHARGED AND VISIBLE, not that it is impossible.
 */

import { allow, ask, deny, output, parseStdinOrAllow } from "./pretooluse-helpers.ts";
import { trackHookError } from "./lib/hook-error-tracker.ts";
import { stripDataHeredocBodies } from "./lib/shell-heredoc-data.ts";
import { isRemoteCommand } from "./lib/readonly-command-detector.ts";
import {
  classify,
  commandDirectories,
  describeOpened,
  recordFormHelp,
  shellQuote,
  uniqueRecordFile,
  gatedCommandDirectory,
  runsRecordStep,
  ghRepoFlag,
  overrideReason,
  prCreateBaseBranch,
  prCreateHeadBranch,
  prReadyTarget,
  undraftTarget,
  validateArtifact,
  type GatedKind,
} from "./lib/review-round-artifact.ts";
import {
  collectFacts,
  identifyRepo,
  isBranchReviewable,
  markBranchReviewable,
  readArtifact,
  recordOverride,
  resolveHeadBranch,
  resolvePrRefs,
  unmarkBranchReviewable,
  localCloneForRepo,
  worktreeForBranch,
  type RepoIdentity,
} from "./lib/review-round-state.ts";

/**
 * Passed to `parseStdinOrAllow` so this hook's log lines are attributable.
 *
 * It was omitted entirely in the first version, which typechecked as an arity error nobody ran:
 * `createHookLogger(undefined)` mis-keys every entry this hook writes. Every other PreToolUse hook
 * in the plugin passes its name.
 */
const HOOK_NAME = "REVIEW-ROUND-GATE";

const RECORD_COMMAND = 'bun "$(cc-plugin-root itp-hooks)/hooks/lib/review-round-cli.ts" record';
/** The record file this denial suggests: a name of its own, so concurrent sessions never share one. */
const RECORD_FILE = uniqueRecordFile();

function limitsBlock(): string {
  return [
    "",
    "Limits: this gate sees only what you record and what git can tell it. It cannot see the",
    "reviewer's queue, does not apply to a PR opened outside it (web UI, gh api), and is switched",
    'off entirely by "disableAllHooks": true in any settings file.',
  ].join("\n");
}

/**
 * Which checkout, branch, head and base the verdict was computed on. Printed in every deny so a
 * misfire (wrong worktree, stale base) is visible in the message itself instead of needing a
 * debugging session -- the 2026-10-17 report took one because the deny never said what it measured.
 */
function measuredLine(
  repo: { root: string; branch: string },
  headSha: string,
  baseRef: string | undefined,
  baseBranch: string | null,
): string {
  const base = baseRef ?? "(unknown base)";
  const baseFlag = baseBranch === null ? "" : ` --base ${baseBranch}`;
  return [
    `Measured: ${repo.root} on ${repo.branch} at ${headSha.slice(0, 12)}, against ${base}.`,
    `Record there: cd ${shellQuote(repo.root)} && ${RECORD_COMMAND}${baseFlag} --from ${RECORD_FILE}`,
  ].join("\n");
}

/**
 * Said first in the deny when the denied command also runs the record step. The 2026-11-12 agent
 * chained `<record> | tail -3 && git push` after a deny that only said "record it", and nothing told
 * it that a record in the same command cannot count.
 */
const CHAINED_RECORD_NOTE = [
  "This command also runs the record step. The gate decides before ANY part of the command runs,",
  "so a record made in the same command can never count, and a rejected record does not stop a",
  "push chained after it (`;`, a newline, or a pipe that hides its exit code).",
  "Run the record step ON ITS OWN first, check that it printed `recorded …`, then push (or",
  "gh pr ready / create) in a separate command.",
];

/** Said when the push's directory could not be read from the text and another checkout was measured. */
function unlocatedNote(root: string): string[] {
  return [
    "The gate could not tell from the text which checkout this push runs in (a `;` or newline after",
    "`cd`, a group, or a `case` pattern), so it measured every checkout the command names. Run the",
    `push on its own: cd ${root} && git push   (or git -C ${root} push).`,
  ];
}

function denyMessage(
  kind: GatedKind,
  matched: string,
  failures: readonly string[],
  measured: string,
  notes: readonly string[] = [],
  opened: string | null = null,
  headSha = "<full commit of HEAD>",
): string {
  const what =
    kind === "pr-ready"
      ? "marking this PR ready for review"
      : kind === "pr-create"
        ? "opening this PR for review"
        : "pushing to a branch that is already in front of a reviewer";

  return [
    `[REVIEW-ROUND-GATE] No valid self-review record for HEAD — ${what}.`,
    "",
    ...(notes.length > 0 ? [...notes, ""] : []),
    "Why: 73% of this reviewer's attention is re-review (110 of 150 submissions across 40 PRs),",
    "and PRs over 900 lines cost 7.43 rounds each against 1.36 for PRs under 400. A local",
    "adversarial pass at this exact commit is what converts a round he pays for into one you do.",
    "",
    "Found:",
    ...failures.slice(0, 3).map((f) => `    ${f}`),
    ...(failures.length > 3 ? [`    …and ${failures.length - 3} more.`] : []),
    // Informs, never decides: counts only, never a path.
    ...(opened === null ? [] : [`    (the record on disk: ${opened})`]),
    "",
    `Matched: ${matched}`,
    measured,
    "",
    "Fix: audit the diff, then record it ON ITS OWN (local only, no network).",
    ...recordFormHelp(headSha, RECORD_FILE).map((line) => `  ${line}`),
    "  Then run the command on the `Record there:` line above, and only after it prints `recorded …`,",
    "  re-run this command as a separate command.",
    "  Or keep it out of the queue for now:  gh pr create --draft …",
    limitsBlock(),
    "",
    'Override: prefix with REVIEW_ROUND_OK="<reason, 12+ chars>" — this ASKS rather than allowing',
    "silently, and is written to the override log.",
  ].join("\n");
}

/**
 * The allow, with the opened counts of the accepted record as information. The decision is the same
 * `allow` as without them; the counts ride in `additionalContext`, which the Bash orchestrator joins
 * beside every other guard's and never uses as a reason, so another guard's `ask` or `deny` keeps both
 * its decision and its own prompt. Counts only, never a path.
 */
function allowWithOpened(lines: readonly string[]): void {
  if (lines.length === 0) return allow();
  output({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      additionalContext: lines.map((line) => `[REVIEW-ROUND-GATE] The self-review record: ${line}.`).join("\n"),
    },
  });
}

function inlineBodyMessage(matched: string): string {
  return [
    "[REVIEW-ROUND-GATE] Publish the body from a file, not inline.",
    "",
    "Why: an inline multi-line --body is composed in the same command that publishes it, so nothing",
    "can inspect it first. It also trips the same-repo-branch guard's shell tokenisation when it",
    "contains parentheses or backticks, which denies with a misleading message about forks.",
    "",
    `Found: ${matched}`,
    "",
    "Fix: write the body to a file, then publish it:",
    "    (write /tmp/body.md with the Write tool)",
    "    gh pr comment <n> --body-file /tmp/body.md",
    "",
    "A short single-line --body is fine and is not gated.",
    "",
    'Override: prefix with REVIEW_ROUND_OK="<reason, 12+ chars>".',
  ].join("\n");
}

export async function main(): Promise<void> {
  // NULL IS A REAL RETURN VALUE, not a formality. `parseStdinOrAllow` returns null when stdin is
  // absent or unparseable; the first version dereferenced it directly, so a malformed payload threw
  // and reached the catch-all instead of allowing cleanly. It still failed open, but through the
  // error path, which both mis-reports a routine condition as a hook fault and makes the genuine
  // fault count useless. The end-to-end fixtures always fed valid JSON, so nothing could see it.
  const input = await parseStdinOrAllow(HOOK_NAME);
  if (input === null) return allow();
  if (input.tool_name !== "Bash") return allow();

  const rawCommand = String(input.tool_input?.command ?? "");
  if (!rawCommand) return allow();
  // A heredoc body written to a file is DATA. Matching it as if it were the command line denied
  // `cat > notes.md <<'EOF'` whenever the notes mentioned a `gh pr ready` (2026-10-17). Bodies fed
  // to a shell (`bash <<'EOF'`) are kept: there they ARE commands.
  const command = stripDataHeredocBodies(rawCommand);

  // A command run on ANOTHER host (`ssh host '... gh pr create ...'`, also behind `timeout`) is not
  // this checkout's to meter: the review record lives where the command runs, and judging it here
  // asked the operator to approve a PR whose record existed on the remote host (2026-10-18).
  if (isRemoteCommand(command)) return allow();

  // Cheap prefilter. The overwhelming majority of Bash commands leave here without spawning git.
  if (!/\bgh\b/.test(command) && !/\bgit\b[^\n;&|]*\bpush\b/.test(command)) return allow();

  const { kind, matched } = classify(command);
  if (kind === null) return allow();

  // MEASURE THE BRANCH BEING SUBMITTED, not the session's cwd. `gh pr create --head <branch>` run
  // from the main checkout (because the harness's worktree isolation can refuse git inside the
  // worktree) used to be measured on `main` and denied, although the branch's self-review was
  // recorded at its exact commit (2026-09-28, example-org/relay-monitor#133). When a local
  // worktree has the named branch checked out, its facts are the right ones; otherwise cwd, as before.
  //
  // THE COMMAND'S OWN DIRECTORY COMES FIRST (2026-10-17). `cd ../repo-feature && gh pr ready 12`
  // and `git -C ../repo-feature push` run in the worktree, not in the session's cwd; measuring the
  // session's checkout denied every such command although its record existed at the worktree's
  // exact head. `gatedCommandDirectory` returns null whenever the directory cannot be read from the
  // text alone, and the session cwd then stands, as before.
  let cwd = input.cwd ?? process.cwd();
  const located = gatedCommandDirectory(command, cwd);
  cwd = located ?? cwd;
  // The PR's base, when the command or GitHub names one. null = the remote's default branch.
  let baseBranch: string | null = null;
  // A `-R owner/other` names a repository other than cwd's: its head branch lives in THAT clone's
  // worktrees (2026-10-18: a cross-repository PR asked the operator for an override although the
  // branch's self-review existed). null = cwd's own repository, or no local clone found.
  const repoFlag = ghRepoFlag(command);
  const branchHome = (repoFlag === null ? null : localCloneForRepo(repoFlag, cwd)) ?? cwd;
  if (kind === "pr-create") {
    const headBranch = prCreateHeadBranch(command);
    const headWorktree = headBranch === null ? null : worktreeForBranch(headBranch, branchHome);
    if (headWorktree !== null) cwd = headWorktree;
    baseBranch = prCreateBaseBranch(command);
  }
  if (kind === "pr-ready") {
    // `gh pr ready 268` names a PR, and the PR names its head branch; the worktree holding that
    // branch is where its record was written. One bounded lookup for a number or URL, none for a
    // branch name; on failure nothing changes and the command's directory is measured.
    const target = prReadyTarget(command);
    const refs = target === null ? null : resolvePrRefs(target, cwd, repoFlag);
    if (refs !== null) {
      const headWorktree = worktreeForBranch(refs.head, branchHome);
      if (headWorktree !== null) cwd = headWorktree;
      baseBranch = refs.base;
    }
  }
  // WHERE A PUSH MAY RUN (2026-11-12, a PR in a private repository). When the text does not locate the
  // push, falling back to the session's checkout alone is a FAIL-OPEN, not a neutral default: that
  // checkout is usually `main`, never marked reviewable, so the push was allowed unmetered while the
  // branch it really pushed was in front of a reviewer with no valid record. The incident command was
  // `cd <worktree> && …; for …; do case $f in x) …;; esac; done; <record> | tail -3 && git push`; the
  // record was rejected and the push went out. An unlocated push is now judged on the session's
  // checkout AND every checkout the command names, and each must hold up on its own.
  const pushCheckouts: { dir: string; repo: RepoIdentity }[] = [];
  if (kind === "push") {
    const dirs = located === null ? [cwd, ...commandDirectories(command, cwd)] : [cwd];
    const seen = new Set<string>();
    for (const dir of dirs) {
      const id = identifyRepo(dir);
      if (id === null || seen.has(`${id.root}\0${id.branch}`)) continue;
      seen.add(`${id.root}\0${id.branch}`);
      pushCheckouts.push({ dir, repo: id });
    }
  }

  const repo = identifyRepo(cwd) ?? pushCheckouts[0]?.repo ?? null;
  // Not a git repo, or detached HEAD: nothing to anchor an artifact to. Fail OPEN rather than
  // block work the gate cannot reason about.
  if (repo === null) return allow();

  // LEAVING the queue is a state transition, not a gated action. It is handled BEFORE the override
  // check because there is nothing here to override: `--undo` is always allowed, and the only
  // question is whether the gate notices. Previously it did not -- `--undo` classified as null, so
  // the branch stayed marked and every push to the re-drafted PR kept demanding a fresh record.
  // THE PR BEING RE-DRAFTED IS OFTEN NOT THE BRANCH YOU ARE STANDING IN. `gh pr ready --undo 666`
  // names its target explicitly; resolving it from cwd instead unmarked the wrong branch, which is
  // a fail-open (see `undraftTarget`). With no positional argument `gh` itself falls back to the
  // current branch, so the bare form keeps the old behaviour -- and only the bare form.
  if (kind === "pr-undraft") {
    const target = undraftTarget(command);
    if (target === null) {
      unmarkBranchReviewable(repo);
    } else {
      const branch = resolveHeadBranch(target, cwd);
      // Unresolvable target: touch nothing. A stale mark costs one redundant self-review record;
      // unmarking a branch still under review costs the metering itself.
      if (branch !== null) unmarkBranchReviewable(repo, branch);
    }
    return allow();
  }

  const reason = overrideReason(rawCommand);
  if (reason !== null) {
    recordOverride(repo, kind, reason, command);
    return ask(
      `[REVIEW-ROUND-GATE] Override requested for ${kind}: "${reason}"\n\n` +
        "Recorded in the override log. Approve to proceed.\n" +
        "NOTE: an override does NOT mark this branch reviewable, so later pushes to it are not " +
        "metered by this gate.",
    );
  }

  if (kind === "inline-body") return deny(inlineBodyMessage(matched));

  // The decision rests ONLY on the record already on disk. A record step in the same command has not
  // run yet and cannot count; it changes the message, never the verdict.
  const notes = runsRecordStep(rawCommand) ? CHAINED_RECORD_NOTE : [];

  if (kind === "push") {
    const sources: string[] = [];
    for (const { dir, repo: target } of pushCheckouts) {
      // A push only counts as a review round once the branch is actually in front of someone.
      if (!isBranchReviewable(target)) continue;
      const facts = collectFacts(dir, null);
      // No resolvable base branch: fail open for this checkout, as for a missing repo.
      if (facts === null) continue;
      const artifact = readArtifact(target);
      const verdict = validateArtifact(artifact, facts);
      if (!verdict.ok) {
        const where = pushCheckouts.length > 1 ? unlocatedNote(target.root) : [];
        return deny(
          denyMessage(
            kind,
            matched,
            verdict.failures,
            measuredLine(target, facts.headSha, facts.baseRef, null),
            [...notes, ...(notes.length > 0 && where.length > 0 ? [""] : []), ...where],
            describeOpened(artifact),
            facts.headSha,
          ),
        );
      }
      const source = describeOpened(artifact);
      if (source !== null) sources.push(source);
    }
    return allowWithOpened(sources);
  }

  const facts = collectFacts(cwd, baseBranch);
  // No resolvable base branch. Same reasoning as a missing repo: fail open rather than block with
  // a remedy the operator cannot perform.
  if (facts === null) return allow();

  const artifact = readArtifact(repo);
  const verdict = validateArtifact(artifact, facts);
  if (!verdict.ok) {
    return deny(
      denyMessage(
        kind,
        matched,
        verdict.failures,
        measuredLine(repo, facts.headSha, facts.baseRef, baseBranch),
        notes,
        describeOpened(artifact),
        facts.headSha,
      ),
    );
  }

  // Allowed, and the transition is now observable: remember that this branch is reviewable so
  // subsequent pushes are metered too.
  // The mark is ANCHORED to the commit that was shown. A bare branch name could never expire; a
  // sha can be tested against HEAD later, which is what makes "only while a review is pending"
  // enforceable without asking GitHub.
  if (kind === "pr-ready" || kind === "pr-create") markBranchReviewable(repo, facts.headSha);
  const source = describeOpened(artifact);
  return allowWithOpened(source === null ? [] : [source]);
}

// Standalone entry point. The Bash orchestrator (#111) imports `main` and runs it in-process.
if (import.meta.main) void main().catch((error) => {
  // FAIL OPEN, but COUNTABLY. A guard that blocks work when its own logic throws is worse than the
  // defect it prevents; a guard that fails open silently is indistinguishable from no guard. The
  // audit code makes silent disarmament something you can `grep -c`.
  try {
    // Signature is (hookName, message, sessionId?) — a third argument of options would be read as
    // a session id and silently mis-file the entry.
    trackHookError(
      "pretooluse-review-round-gate",
      `REVIEW_ROUND_GATE_FAILOPEN: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    );
  } catch {
    // never let the tracker itself block
  }
  allow();
});
