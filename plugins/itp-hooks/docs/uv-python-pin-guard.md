# uv-python-pin-guard

**Hook:** `hooks/pretooluse-uv-python-pin-guard.ts` · **Detector:** `hooks/lib/uv-python-pin-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** `UV-PYTHON-OK: <reason of 10+ characters>` · **Fails:** open

Enforces the rule of the `python-toolchain` skill: uv owns the interpreter, `UV_PYTHON` is never exported, and inside a repository that pins its own Python the pin wins, so `uv run` and `uv sync` are used plain.

## What it denies

- `UV_PYTHON` set for a command: `export UV_PYTHON=…`, `declare -x` / `typeset` / `readonly`, a `UV_PYTHON=… cmd` prefix, `env UV_PYTHON=… cmd`. Everywhere, pinned or not.
- `uv run` / `uv sync` with `--python X`, `--python=X`, `-p X` or `-pX`, when the directory the command runs in is inside a pinned repository. That directory is the hook's cwd, moved by an earlier `cd <literal path>` in the command and by `--directory` / `--project`.

A directory is pinned when it, or an ancestor up to the git root (outside a git checkout: up to, not including, the home directory), has a `.python-version`, a `uv.lock`, a `.venv` directory, or a `pyproject.toml` with `requires-python`.

## What it allows

- `--python` in a greenfield directory (no pin), and a `pyproject.toml` without `requires-python`.
- `unset UV_PYTHON`, `UV_PYTHON= cmd` (empty), `echo $UV_PYTHON`, `uv python pin --global …`, `uv venv --python …`.
- `-p` after the command `uv run` executes (`uv run pytest -p no:cacheprovider`).
- A `cd` target or `--directory` the guard cannot resolve (`$REPO`, `$(…)`): unknown, never flagged.
- Mere mentions: quoted arguments, comments, heredocs written to files, `gh` bodies, `echo`/`printf`/`grep`.

## Sibling, not an extension, of uv-enforcement-guard

[uv-enforcement-guard](./uv-enforcement-guard.md) is a stateless regex over the command that blocks non-uv package managers (pip, conda, pipx). This guard reads the filesystem for the repository's pin and tracks `cd` and `--directory`, so it has its own detector, escape and failure modes. The older guard is untouched.

## Escape

`# UV-PYTHON-OK: <reason of 10+ characters>` anywhere in the command; a bare marker does not count. Each use is written to the hook log (`uv-python-pin-guard`).

## Known gaps

- A bare `UV_PYTHON=3.12` on a line of its own (not exported) is not visited; it does not reach uv.
- `cd` inside a subshell or a later `&&` branch is applied as if sequential.
- A `.python-version` found only above the home directory or outside the git root is ignored.

## Tests

`hooks/pretooluse-uv-python-pin-guard.test.ts` spawns the real hook with real temp directories (pinned by `.python-version`, `uv.lock`, `.venv`, `requires-python`, a pinned ancestor; greenfield; a pyproject without a pin): the deny forms, `cd` and `--directory` into a pinned repository, the allow list (strings, heredocs, `gh` bodies, `echo`, docs, `unset`), the escape and the tool gate.
