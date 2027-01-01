/**
 * Whether a command works on a file or runs it. Reading, linting, type-checking, formatting, compiling and copying a file
 * never run its code. Used by mail-sender-guard.ts, which reads the files that a command runs.
 *
 * WHERE THE LINE IS FOR TESTS. A test runner does run code, so a runner opens no way for just any file. What goes on
 * unread is a file that is a test by the runner's own convention (`test_x.py`, `x.test.ts`), because a test of mail code has
 * to name the mail library and talks to a stand-in. Every other file that is given to a runner is read like one that is
 * run: pytest and `bun test ./x.ts` start any file that they are given by name. So is a test that the same command writes,
 * because nobody can have looked at it, and one whose name says that it works on the real thing (`live`, `e2e`, `smoke`,
 * `prod`). What stays open: a file with an ordinary test's name that really sends.
 */

const CHECKERS = new Set(
  "ruff flake8 pylint mypy dmypy pyright basedpyright ty black isort autopep8 yapf pyflakes pycodestyle bandit vulture tsc tsgo eslint oxlint prettier biome dprint stylelint standard knip shellcheck shfmt vale markdownlint markdownlint-cli2 codespell typos semgrep rubocop swiftlint swiftformat".split(" "),
);
const CHECKING_MODULES = new Set([...CHECKERS, "py_compile", "compileall", "tabnanny", "ast", "tokenize", "pyclbr", "json.tool"]);
const RUNNERS = new Set("pytest py.test vitest jest mocha ava bats nose2 unittest".split(" "));
/** What a checker or runner loads itself: a plugin, a configuration, a file before the others. That code runs. */
const LOADS = /^--?(?:config|c|plugins?|require|r|import|loader|preload|resolver|rulesdir|parser|formatter|format|f|p|setup\w*)$/i;
const TEST_NAME = /^(?:test_[^/]*\.py|[^/]*_test\.py|conftest\.py|[^/]*[._-](?:test|spec)\.[cm]?[jt]sx?|[^/]*\.bats)$/;

export type Work = { kind: "checks" | "tests"; /** Files that run all the same. */ runs: string[] } | undefined;

const loaded = (args: readonly string[]) =>
  args.flatMap((a, i) => {
    const [name = "", value] = a.split(/=(.*)/s);
    if (!LOADS.test(name)) return [];
    return value !== undefined ? [value] : args[i + 1] ? [args[i + 1]!] : [];
  });
/** A word of the name that says that the test does not use a stand-in: `no-ai-live-test`, `test_e2e_mail`, `sendLive`. */
const REAL_THING = /(?:^|[^a-z0-9])(?:live|e2e|smoke|prod|production)(?:$|[^a-z0-9])/i;
/** A test by its name, and not one on the real thing. A node id of pytest (`x.py::test_a`) names the file before it. */
export const isTest = (path: string): boolean => {
  const name = path.replace(/::.*$/s, "").split("/").pop()!;
  return TEST_NAME.test(name) && !REAL_THING.test(name.replace(/([a-z0-9])([A-Z])/g, "$1-$2"));
};
const tests = (args: readonly string[]): Work => ({ kind: "tests", runs: [...new Set([...args.map((a) => a.replace(/::.*$/s, "")).filter((a) => !a.startsWith("-") && !isTest(a)), ...loaded(args)])] });
const checks = (args: readonly string[]): Work => ({ kind: "checks", runs: loaded(args) });

/** What the program does with the files behind it; undefined: it may run them. */
export function workOf(program: string, args: readonly string[]): Work {
  if (CHECKERS.has(program)) return checks(args);
  if (RUNNERS.has(program)) return tests(args);
  const at = args.findIndex((a) => !a.startsWith("-"));
  const flags = at < 0 ? args : args.slice(0, at);
  const sub = args[at] ?? "";
  const rest = args.slice(at + 1);
  if (program === "playwright") return sub === "test" ? tests(rest) : undefined;
  if (program === "bun" || program === "deno") {
    if (at > 0) return undefined;
    if (sub === "test") return tests(rest);
    return /^(?:build|install|add|pm|check|lint|fmt)$/.test(sub) ? checks(rest) : undefined;
  }
  if (program === "python") {
    const m = args.indexOf("-m");
    if (m < 0 || m > flags.length) return undefined;
    const module = args[m + 1] ?? "";
    if (RUNNERS.has(module)) return tests(args.slice(m + 2));
    return CHECKING_MODULES.has(module) ? checks(args.slice(m + 2)) : undefined;
  }
  // Only before the file: behind it the word is an argument of the script.
  if (program === "node") return flags.some((f) => f === "--check" || f === "-c") && loaded(flags.filter((f) => f !== "-c")).length === 0 ? checks([]) : sub !== "" && flags.includes("--test") ? tests(args.slice(at)) : undefined;
  if (program === "php") return flags.includes("-l") ? checks([]) : undefined;
  if (program === "ruby") return flags.includes("-c") ? checks([]) : undefined;
  // `-n`: read and not run. A `+n` or a command of its own (`-c`) is looked at as usual.
  if (/^(?:bash|sh|zsh|dash|ksh)$/.test(program)) return flags.some((f) => /^-[a-z]*n[a-z]*$/.test(f)) && !args.some((a) => a.startsWith("+") || /^-[a-z]*[cs]/.test(a)) ? checks([]) : undefined;
  return undefined;
}
export const isChecker = (program: string): boolean => CHECKERS.has(program) || RUNNERS.has(program);
