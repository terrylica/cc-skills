/**
 * Finds commands that START A LONG JOB directly, outside pueue, in a Bash command.
 *
 * The list is deliberately short and conservative (false negatives over false positives):
 *   - pytest, whole-suite runs: `pytest`, `python -m pytest`, `uv run pytest`, `uvx pytest`. Not
 *     flagged: a node id (`file.py::test_x`), `-k <expr>`, `--collect-only`/`--co`, `--help`,
 *     `--version`, `--fixtures`. The repository gate (`moon run <project>:check`) already routes
 *     pytest through memjob and is never flagged: its program is `moon`.
 *   - training and backfill scripts: `python[3] <script>`, `python -m <module>` and `uv run
 *     [python] <script>` where the script or module name has a whole-word `train`, `training`,
 *     `backfill`, `sweep`, `finetune`, `populate` or `bulk-load|insert|import` part (test_* files
 *     excluded). Not flagged with `--help`, `-h`, `--dry-run` or `--version`.
 *   - `cargo build --release` (or `-r`), with or without a `+toolchain`.
 *   - long downloads: `aria2c`; `hf download` / `huggingface-cli download`; `wget` with `-c`,
 *     `--continue`, `-m`, `--mirror`, `-r` or `--recursive`.
 *
 * Already safe, never flagged, because the walker does not visit what they wrap: `pueue add …`,
 * `memjob …`, `systemd-run …`, `moon run …`. Commands inside `ssh host '…'` target another machine
 * and are skipped.
 *
 * Pure: no I/O, never throws on malformed input.
 */

import { basename, walkShellInvocations, type Word } from "./shell-command-invocation-walker.ts";

export interface LongJobFinding {
  readonly kind: "pytest" | "training-script" | "cargo-release-build" | "download";
  /** The invocation as written (program and arguments, trimmed to 80 characters). */
  readonly asWritten: string;
}

const PREFILTER = /pytest|python|\buv\b|uvx|cargo|aria2c|wget|huggingface|\bhf\b/;
const PYTHON = /^python[\d.]*$/;
const SCRIPT_NAME = /(?:^|[^a-z])(?:train|training|trainer|backfill|sweep|finetune|fine[-_]tune|populate|bulk[-_]?(?:load|insert|import))(?:[^a-z]|$)/i;
const SCRIPT_SKIP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--dry-run", "--version"]);
const PYTEST_SKIP_FLAGS: ReadonlySet<string> = new Set(["--collect-only", "--co", "--help", "-h", "--version", "--fixtures", "-k"]);
/** `python` options that take a separate value (the rest of the leading flags are bare). */
const PYTHON_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-W", "-X", "-m", "-c"]);
/** `uv run` options that take a separate value. */
const UV_RUN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--with", "--with-requirements", "--with-editable", "--python", "-p", "--project", "--directory", "--group",
  "--extra", "--package", "--env-file", "--index", "--index-url", "--no-group", "--only-group", "--isolated-target",
]);

function trimmed(words: readonly Word[]): string {
  const text = words.map((w) => w.raw).join(" ");
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function classifyPytest(rest: readonly Word[]): boolean {
  return !rest.some((w) => w.value.includes("::") || PYTEST_SKIP_FLAGS.has(w.value) || w.value.startsWith("-k"));
}

/** `python …` arguments: pytest, a training script, or neither. */
function classifyPython(rest: readonly Word[]): "pytest" | "training-script" | null {
  let a = 0;
  while (a < rest.length && rest[a]!.value.startsWith("-")) {
    const o = rest[a]!.value;
    if (o === "-m") {
      const mod = rest[a + 1]?.value ?? "";
      const after = rest.slice(a + 2);
      if (mod === "pytest") return classifyPytest(after) ? "pytest" : null;
      return isTrainingTarget(mod.replace(/\./g, "_"), after) ? "training-script" : null;
    }
    if (o === "-c") return null; // an inline snippet
    a += PYTHON_VALUE_OPTIONS.has(o) ? 2 : 1;
  }
  const script = rest[a]?.value;
  if (!script) return null;
  return isTrainingTarget(basename(script), rest.slice(a + 1)) ? "training-script" : null;
}

function isTrainingTarget(name: string, after: readonly Word[]): boolean {
  if (/^test_/i.test(name)) return false;
  if (!SCRIPT_NAME.test(name)) return false;
  return !after.some((w) => SCRIPT_SKIP_FLAGS.has(w.value));
}

function classify(program: string, args: readonly Word[]): LongJobFinding["kind"] | null {
  if (program === "pytest" || program === "py.test") return classifyPytest(args) ? "pytest" : null;
  if (PYTHON.test(program)) return classifyPython(args);
  if (program === "uvx") {
    return args.length > 0 ? classify(basename(args[0]!.value), args.slice(1)) : null;
  }
  if (program === "uv" && args[0]?.value === "run") {
    let a = 1;
    while (a < args.length && args[a]!.value.startsWith("-")) a += UV_RUN_VALUE_OPTIONS.has(args[a]!.value) ? 2 : 1;
    if (a >= args.length) return null;
    const inner = basename(args[a]!.value);
    // `uv run train.py`: the script itself is the program.
    if (/\.py$/.test(inner)) return isTrainingTarget(inner, args.slice(a + 1)) ? "training-script" : null;
    return classify(inner, args.slice(a + 1));
  }
  if (program === "cargo") {
    let a = 0;
    if (args[0]?.value.startsWith("+")) a = 1;
    if (args[a]?.value !== "build") return null;
    return args.slice(a + 1).some((w) => w.value === "--release" || w.value === "-r") ? "cargo-release-build" : null;
  }
  if (program === "aria2c") return "download";
  if (program === "hf" || program === "huggingface-cli") return args[0]?.value === "download" ? "download" : null;
  if (program === "wget") {
    return args.some((w) => /^(?:-[A-Za-z]*[cmr][A-Za-z]*|--continue|--mirror|--recursive)$/.test(w.value))
      ? "download"
      : null;
  }
  return null;
}

export function findLongJobsOutsidePueue(command: string): LongJobFinding[] {
  const found: LongJobFinding[] = [];
  walkShellInvocations(command, PREFILTER, (inv) => {
    if (inv.context === "pueue task" || inv.context === "ssh remote command") return;
    const kind = classify(inv.program, inv.args);
    if (kind) found.push({ kind, asWritten: trimmed([inv.programWord, ...inv.args]) });
  });
  return found;
}
