/**
 * Finds two ways of fighting uv's interpreter management in a Bash command:
 *
 *   1. `UV_PYTHON` set for a command: `export UV_PYTHON=…`, `declare -x UV_PYTHON=…`, a
 *      `UV_PYTHON=… cmd` prefix, or `env UV_PYTHON=… cmd`. Never allowed (an empty value is `unset`
 *      in effect and is not flagged).
 *   2. `uv run --python X` / `uv run -p X` / `uv sync --python X` / `uv sync -p X` when the directory
 *      the command runs in is inside a repository that pins its own Python. The directory is the hook's
 *      cwd, moved by any `cd <literal path>` earlier in the command and by `--directory` / `--project`.
 *      A path the guard cannot resolve (`$VAR`, `$(…)`) is treated as unknown and never flagged.
 *
 * A directory is pinned when it, or an ancestor up to the git root (or, outside a git checkout, up to
 * but excluding the home directory), has a `.python-version`, a `uv.lock`, a `.venv` directory, or a
 * `pyproject.toml` with `requires-python`. A greenfield directory with none of these may use --python.
 *
 * Parsing goes through the shared invocation walker, so the words in quotes, comments, heredocs written
 * to files, `gh` bodies and `echo` arguments are never invocations. Never throws.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { walkShellInvocations, type Word } from "./shell-command-invocation-walker.ts";

export interface UvPythonFinding {
  readonly kind: "uv-python-env" | "pinned-python-flag";
  /** The offending text as written. */
  readonly asWritten: string;
  /** For `pinned-python-flag`: why the directory counts as pinned. */
  readonly pin?: string;
}

const PREFILTER = /UV_PYTHON|\buv\b/;
const ASSIGNS_UV_PYTHON = /^UV_PYTHON=.+$/s;
const ENV_SETTERS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "readonly"]);
/** `uv run` / `uv sync` options that take a separate value word. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--with", "--with-requirements", "--with-editable", "--python", "-p", "--project", "--directory", "--group",
  "--extra", "-e", "--package", "--env-file", "--index", "--index-url", "--no-group", "--only-group", "--only-extra",
  "--isolated-target", "--config-file", "--cache-dir", "--color", "--python-platform", "--exclude-newer",
  "--refresh-package", "--reinstall-package", "--upgrade-package", "-P", "--link-mode", "--keyring-provider",
  "--default-index", "--extra-index-url",
]);

/** Why `dir` is a pinned-Python location, or null. */
export function pinnedPythonReason(dir: string): string | null {
  const home = homedir();
  let current = resolve(dir);
  for (let depth = 0; depth < 40; depth++) {
    if (current === home || current === dirname(current)) return null;
    if (existsSync(join(current, ".python-version"))) return `${join(current, ".python-version")} exists`;
    if (existsSync(join(current, "uv.lock"))) return `${join(current, "uv.lock")} exists`;
    try {
      if (statSync(join(current, ".venv")).isDirectory()) return `${join(current, ".venv")} exists`;
    } catch {
      // no .venv here
    }
    const pyproject = join(current, "pyproject.toml");
    if (existsSync(pyproject)) {
      try {
        if (/^\s*requires-python\s*=/m.test(readFileSync(pyproject, "utf8"))) return `${pyproject} sets requires-python`;
      } catch {
        // unreadable: not evidence
      }
    }
    if (existsSync(join(current, ".git"))) return null; // the repository root: nothing above it counts
    current = dirname(current);
  }
  return null;
}

/** Resolve a literal path word against `dir`; null when it holds an expansion we cannot see. */
function resolveLiteral(word: string, dir: string): string | null {
  if (!word || /[$`*?]/.test(word)) return null;
  const expanded = word === "~" ? homedir() : word.startsWith("~/") ? join(homedir(), word.slice(2)) : word;
  return resolve(dir, expanded);
}

/** The `--python` / `-p` option among `uv run|sync` options (before the command `uv run` executes). */
function pythonFlag(words: readonly Word[]): Word | null {
  let a = 0;
  while (a < words.length) {
    const t = words[a]!.value;
    if (t === "--" || !t.startsWith("-")) return null;
    if (t === "--python" || t === "-p" || t.startsWith("--python=") || /^-p.+/.test(t)) return words[a]!;
    a += VALUE_OPTIONS.has(t) ? 2 : 1;
  }
  return null;
}

export function findUvPythonViolations(
  command: string,
  cwd: string | undefined,
  pinned: (dir: string) => string | null = pinnedPythonReason,
): UvPythonFinding[] {
  const found: UvPythonFinding[] = [];
  let dir: string | null = cwd ? resolve(cwd) : process.cwd();
  walkShellInvocations(command, PREFILTER, (inv) => {
    if (inv.context === "ssh remote command") return;
    const programIndex = inv.commandWords.length - inv.args.length - 1;
    for (const w of inv.commandWords.slice(0, programIndex)) {
      if (ASSIGNS_UV_PYTHON.test(w.value)) found.push({ kind: "uv-python-env", asWritten: w.raw });
    }
    if (ENV_SETTERS.has(inv.program)) {
      for (const w of inv.args) {
        if (ASSIGNS_UV_PYTHON.test(w.value)) found.push({ kind: "uv-python-env", asWritten: `${inv.program} ${w.raw}` });
      }
      return;
    }
    if (inv.program === "cd") {
      const target = inv.args.find((w) => !w.value.startsWith("-"))?.value;
      dir = target === undefined || dir === null ? null : resolveLiteral(target, dir);
      return;
    }
    if (inv.program !== "uv") return;
    // uv's own leading options, up to the subcommand.
    let effective = dir;
    let a = 0;
    while (a < inv.args.length && inv.args[a]!.value.startsWith("-")) {
      const o = inv.args[a]!.value;
      const takesValue = o === "--directory" || o === "--project" || o === "--config-file" || o === "--cache-dir" || o === "--color";
      if (o === "--directory" || o === "--project") {
        const v = inv.args[a + 1]?.value;
        effective = effective && v ? resolveLiteral(v, effective) : null;
      }
      a += takesValue ? 2 : 1;
    }
    const sub = inv.args[a]?.value;
    if (sub !== "run" && sub !== "sync") return;
    const rest = inv.args.slice(a + 1);
    for (let r = 0; r < rest.length; r++) {
      const o = rest[r]!.value;
      if (!o.startsWith("-") || o === "--") break;
      if (o === "--directory" || o === "--project") {
        const v = rest[r + 1]?.value;
        effective = effective && v ? resolveLiteral(v, effective) : null;
      }
      if (VALUE_OPTIONS.has(o)) r++;
    }
    const flag = pythonFlag(rest);
    if (!flag || effective === null) return;
    const reason = pinned(effective);
    if (reason) found.push({ kind: "pinned-python-flag", asWritten: `uv ${sub} ${flag.raw}`, pin: reason });
  });
  return found;
}
