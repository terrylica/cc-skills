#!/usr/bin/env bun
/**
 * Producer for the review-round gate.
 *
 *   bun review-round-cli.ts record [--base BRANCH] --from FILE
 *   bun review-round-cli.ts status [--base BRANCH]
 *
 * FILE lies outside every git repository and holds one entry per changed file:
 *   {"head": "<full commit>", "files": [{"path": "…", "verdict": "…", "opened": true}, …]}
 * It is checked and read before the checkout is looked at, and nothing from it is printed, only
 * counts and entry numbers: see review-round-record-file.ts. The record keeps the "opened" statements
 * as counts checked against the session log (review-round-session-log.ts). Every output of this CLI,
 * the gate and the per-turn status line reports a record by counts only, never by path.
 *
 * Run it in the checkout (worktree) of the branch being submitted. The base defaults to the remote's
 * default branch (the branch's upstream remote first, then `origin`, then any other remote; a local
 * `main` only when no remote ref exists). Pass `--base` for a PR whose base is another branch: the
 * gate measures against the PR's base, and the deny message prints the exact command to run.
 *
 * The gate never writes an artifact itself. That separation is the point: recording a pass is an
 * act the operator performs deliberately, at a moment when they have actually looked at the diff.
 * The SHAs and the diff hash are computed HERE rather than accepted as arguments, so an artifact
 * cannot claim a commit it was not written against.
 */

import { MIN_VERDICT_CHARS, recordFormHelp, describeOpened, sha256, uniqueRecordFile, validateArtifact } from "./review-round-artifact.ts";
import { parseRecordFile, readRecordFile } from "./review-round-record-file.ts";
import { checkOpened } from "./review-round-session-log.ts";
import { collectFacts, identifyRepo, readArtifact, writeArtifactIfCurrent } from "./review-round-state.ts";

/** How to record, with a temporary file name of its own. */
function howToRecord(first: string): string {
  const file = uniqueRecordFile();
  return [first, ...recordFormHelp(undefined, file), `Then run: review-round-cli.ts record --from ${file}`].join("\n");
}

const USAGE = "usage: review-round-cli.ts record [--base BRANCH] --from FILE | status [--base BRANCH]";

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** One pass, in order; each option consumes its operand (the next word, or the text after `=`). */
function parseOptions(args: readonly string[]): { base: string | null; from: string | null } {
  const options = { base: null as string | null, from: null as string | null };
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = eq > 0 ? word.slice(0, eq) : word;
    if (name === "--file") {
      fail(howToRecord("`record --file` is retired. Record from a file instead."));
    }
    if (name !== "--from" && name !== "--base") continue;
    const operand = eq > 0 ? word.slice(eq + 1) : args[++i];
    if (eq < 0 && (operand === undefined || operand.startsWith("--"))) fail(`${name} needs a value`);
    if (name === "--from") {
      if (!operand) fail("--from needs a file");
      if (options.from !== null) fail("--from may be given once");
      options.from = operand;
    } else {
      options.base = operand || null;
    }
  }
  return options;
}

function main(): void {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const cwd = process.cwd();
  if (sub !== "record" && sub !== "status") fail(USAGE);
  const options = parseOptions(argv.slice(1));
  if (sub === "record" && options.from === null) fail(howToRecord("record needs --from FILE."));

  // THE FILE FIRST. `collectFacts` reads every untracked file of the checkout, so a record file that
  // is going to be refused (one inside the checkout, say) must be refused before it runs.
  let text = "";
  if (sub === "record") {
    const read = readRecordFile(options.from!, cwd);
    if (!read.ok) fail(["Nothing was recorded:", `  - ${read.failure}`].join("\n"));
    text = read.text;
  }

  const repo = identifyRepo(cwd);
  if (repo === null) fail("not inside a git repository with a named branch");

  const facts = collectFacts(cwd, options.base);
  if (facts === null) {
    fail("could not resolve a base branch (tried <remote>/HEAD, <remote>/main, <remote>/master for every remote, then main, master)");
  }

  if (sub === "status") {
    // Counts only, never a path: the paths are the reason a record is made from a file.
    const artifact = readArtifact(repo);
    const verdict = artifact === null ? null : validateArtifact(artifact, facts);
    const opened = describeOpened(artifact);
    process.stdout.write(
      [
        `repo    ${repo.slug}`,
        `branch  ${repo.branch}`,
        `head    ${facts.headSha.slice(0, 12)}`,
        `base    ${facts.baseSha.slice(0, 12)} (${facts.baseRef ?? "?"})`,
        `files   ${facts.changedPaths.length} changed since base`,
        `record  ${verdict === null ? "none" : verdict.ok ? "current for HEAD" : `not current for HEAD (${verdict.failures.length} problem(s))`}`,
        ...(opened === null ? [] : [`        ${opened}`]),
      ].join("\n") + "\n",
    );
    return;
  }

  const parsed = parseRecordFile(text, facts);
  if (!parsed.ok) fail(["Nothing was recorded:", ...parsed.failures.map((f) => `  - ${f}`)].join("\n"));

  const artifact = {
    schema: 1,
    head_sha: facts.headSha,
    base_sha: facts.baseSha,
    diff_sha256: sha256(facts.diffText),
    recorded_at: new Date().toISOString(),
    files: parsed.files.map(({ path, verdict }) => ({ path, verdict })),
    opened: checkOpened(repo.root, parsed.files),
  };

  // Validate BEFORE writing. Writing an artifact the gate will reject teaches the operator that
  // the producer and the gate disagree, which is how a tool stops being trusted.
  const verdict = validateArtifact(artifact, facts);
  if (!verdict.ok) {
    fail(
      [
        "This record would not satisfy the gate:",
        ...verdict.failures.map((f) => `  - ${f}`),
        "",
        `Every changed file needs its own verdict of at least ${MIN_VERDICT_CHARS} characters,`,
        "and no two verdicts may be identical.",
      ].join("\n"),
    );
  }

  // The checkout may have moved since the facts were read; a record written now would be stale on
  // arrival, or would overwrite a newer one. So the facts are read again, and must still match.
  const path = writeArtifactIfCurrent(repo, artifact, () => collectFacts(cwd, options.base));
  if (path === null) fail("Nothing was recorded: the checkout changed while the record was being made. Run it again.");
  process.stdout.write(
    `recorded ${artifact.files.length} verdict(s) at ${facts.headSha.slice(0, 12)} against ${facts.baseRef ?? "?"}\n  ${path}\n  ${describeOpened(artifact)}\n`,
  );
}

main();
