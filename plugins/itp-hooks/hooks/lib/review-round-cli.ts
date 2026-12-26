#!/usr/bin/env bun
/**
 * Producer for the review-round gate.
 *
 *   bun review-round-cli.ts record [--base BRANCH] --file 'path=verdict' [--file 'path=verdict' …]
 *   bun review-round-cli.ts record [--base BRANCH] --from FILE
 *   bun review-round-cli.ts status [--base BRANCH]
 *
 * `--from FILE` is for a change in a folder that a repository's hook keeps out of commands. FILE lies
 * outside every git repository and holds
 *   {"head": "<full commit>", "files": [{"path": "…", "verdict": "…"}, …]}
 * Nothing from it is printed, only counts and entry numbers: see review-round-record-file.ts.
 * Such a record also stores `from_file: {"protected_paths": N | "unknown"}`, how many of its paths the
 * repository's own Read hooks refuse; `status`, the gate's deny and the per-turn status line show that
 * count (never a path). It informs and never blocks.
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

import {
  MIN_VERDICT_CHARS,
  describeRecordSource,
  sha256,
  validateArtifact,
  type RepoFacts,
  type ReviewRoundArtifact,
} from "./review-round-artifact.ts";
import { countProtected, parseRecordFile, readRecordFile } from "./review-round-record-file.ts";
import { collectFacts, identifyRepo, readArtifact, writeArtifact } from "./review-round-state.ts";

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseFiles(argv: string[]): { path: string; verdict: string }[] {
  const files: { path: string; verdict: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--file") continue;
    const spec = argv[i + 1];
    if (spec === undefined) fail("--file needs a 'path=verdict' argument");
    const eq = spec.indexOf("=");
    if (eq <= 0) fail(`--file expects 'path=verdict', got: ${spec}`);
    files.push({ path: spec.slice(0, eq).trim(), verdict: spec.slice(eq + 1).trim() });
  }
  return files;
}

function parseBase(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) fail("--base needs a branch name");
      return value;
    }
    if (argv[i]?.startsWith("--base=")) return argv[i]!.slice("--base=".length) || null;
  }
  return null;
}

/** The path after `--from`, or null for the older form. */
function parseFrom(argv: string[]): string | null {
  const at = argv.findIndex((a) => a === "--from" || a.startsWith("--from="));
  if (at < 0) return null;
  const value = argv[at]!.startsWith("--from=") ? argv[at]!.slice("--from=".length) : argv[at + 1];
  if (value === undefined || value === "" || value.startsWith("--")) fail("--from needs a file");
  if (argv.some((a) => a === "--file" || a.startsWith("--file="))) fail("use --from or --file, not both: a record has one source");
  if (argv.filter((a) => a === "--from" || a.startsWith("--from=")).length > 1) fail("--from may be given once");
  return value;
}

function filesFrom(path: string, cwd: string, facts: RepoFacts): { path: string; verdict: string }[] {
  const read = readRecordFile(path, cwd);
  const result = read.ok ? parseRecordFile(read.text, facts) : { ok: false as const, failures: [read.failure] };
  if (!result.ok) fail(["Nothing was recorded:", ...result.failures.map((f) => `  - ${f}`)].join("\n"));
  return result.files;
}

/** The `record` line of `status`: whether a record exists and is current, and its source when a file. */
function recordLine(artifact: ReviewRoundArtifact | null, facts: RepoFacts): string {
  if (artifact === null) return "record  none";
  const verdict = validateArtifact(artifact, facts);
  const state = verdict.ok ? "current for HEAD" : `not current for HEAD (${verdict.failures.length} problem(s))`;
  const source = describeRecordSource(artifact);
  return `record  ${state}${source === null ? "" : `\n        ${source}`}`;
}

function main(): void {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const cwd = process.cwd();

  const repo = identifyRepo(cwd);
  if (repo === null) fail("not inside a git repository with a named branch");

  const facts = collectFacts(cwd, parseBase(argv));
  if (facts === null) {
    fail("could not resolve a base branch (tried <remote>/HEAD, <remote>/main, <remote>/master for every remote, then main, master)");
  }

  if (sub === "status") {
    process.stdout.write(
      [
        `repo    ${repo.slug}`,
        `branch  ${repo.branch}`,
        `head    ${facts.headSha.slice(0, 12)}`,
        `base    ${facts.baseSha.slice(0, 12)} (${facts.baseRef ?? "?"})`,
        `files   ${facts.changedPaths.length} changed since base`,
        ...facts.changedPaths.map((p) => `        ${p}`),
        recordLine(readArtifact(repo), facts),
      ].join("\n") + "\n",
    );
    return;
  }

  if (sub !== "record") fail("usage: review-round-cli.ts record --file 'path=verdict' … | record --from FILE | status");

  const from = parseFrom(argv);
  const files = from === null ? parseFiles(argv) : filesFrom(from, cwd, facts);
  if (files.length === 0) {
    fail(
      [
        "record needs at least one --file 'path=verdict'.",
        "",
        "Changed files needing a verdict:",
        ...facts.changedPaths.map((p) => `  ${p}`),
      ].join("\n"),
    );
  }

  const artifact: ReviewRoundArtifact = {
    schema: 1,
    head_sha: facts.headSha,
    base_sha: facts.baseSha,
    diff_sha256: sha256(facts.diffText),
    recorded_at: new Date().toISOString(),
    files,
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

  // A record from a file says in itself how many of its paths are protected: the command no longer
  // shows the paths, so the record is where a later reader learns that some of them were kept out.
  // Counted only after the record is known to be valid, so an invalid one costs no hook runs.
  if (from !== null) {
    const kept = countProtected(repo.root, files.map((f) => f.path));
    artifact.from_file = { protected_paths: kept ?? "unknown" };
  }

  const path = writeArtifact(repo, artifact);
  process.stdout.write(
    `recorded ${files.length} verdict(s) at ${facts.headSha.slice(0, 12)} against ${facts.baseRef ?? "?"}\n  ${path}\n`,
  );
  const source = describeRecordSource(artifact);
  if (source === null) return; // the command itself names every path
  const why = artifact.from_file?.protected_paths === "unknown"
    ? ": this repository has no Read hook, a hook did not answer, or the count ran out of time"
    : "";
  process.stdout.write(`  ${source}${why}\n`);
}

main();
