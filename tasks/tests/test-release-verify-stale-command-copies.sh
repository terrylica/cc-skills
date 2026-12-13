#!/usr/bin/env bash
# Regression: Phase 4 (tasks/release/verify) counts stale skill copies in ~/.claude/commands/ without dying when there
# are none. Before the fix the count was `grep -l … | wc -l` inside `$(…)` under `set -euo pipefail`: grep exits 1 on no
# match, so the v35.10.0 release stopped in Phase 4, silently, after its tag and GitHub release were published.
#
# Runs every case under `set -euo pipefail`, as the verify script does, against fixture directories only.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=../lib/stale-command-copies.sh
source "$REPO_ROOT/tasks/lib/stale-command-copies.sh"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/stale-command-copies.XXXXXX")"
cleanup() { chmod -R u+rw "$TMP" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

pass=0
fail=0
check() { # name expected actual
    if [[ "$2" == "$3" ]]; then
        echo "  ✓ $1"
        pass=$((pass + 1))
    else
        echo "  ✗ $1: expected '$2', got '$3'"
        fail=$((fail + 1))
    fi
}

marker() { printf -- '---\nname: x\n# cc-skills-marketplace: %s\n---\nbody\n' "$1" >"$2"; }

echo "→ count_stale_command_copies under set -euo pipefail"

# 0. The bug itself, kept as a witness: the old line fails when nothing matches.
mkdir -p "$TMP/none"
printf 'plain command\n' >"$TMP/none/a.md"
old_rc=0
# A separate bash, because set -e is ignored inside a subshell that is the left side of `||`.
# shellcheck disable=SC2016
bash -c 'set -euo pipefail; n=$(grep -l "^# cc-skills-marketplace: " "$1"/*.md 2>/dev/null | wc -l | tr -d " "); echo "$n"' _ "$TMP/none" >/dev/null || old_rc=$?
check "the old grep | wc -l line exits non-zero with no match (the defect)" "nonzero" "$([[ $old_rc -ne 0 ]] && echo nonzero || echo zero)"

# 1. None found: .md files without the marker.
check "none found: files without the marker → 0" "0" "$(count_stale_command_copies "$TMP/none")"

# 2. Some found: 2 of 3 files carry the marker.
mkdir -p "$TMP/some"
marker "tlg/send-message" "$TMP/some/one.md"
marker "itp/go" "$TMP/some/two.md"
printf 'a personal command\n' >"$TMP/some/mine.md"
check "some found: 2 of 3 files carry the marker → 2" "2" "$(count_stale_command_copies "$TMP/some")"

# 3. A marker that is not at the start of a line does not count.
mkdir -p "$TMP/inline"
printf 'see # cc-skills-marketplace: tlg/x in prose\n' >"$TMP/inline/a.md"
check "marker inside a line is not a copy → 0" "0" "$(count_stale_command_copies "$TMP/inline")"

# 4. No .md files at all, and a missing directory.
mkdir -p "$TMP/empty"
printf 'x\n' >"$TMP/empty/notes.txt"
check "no .md files → 0" "0" "$(count_stale_command_copies "$TMP/empty")"
check "missing directory → 0" "0" "$(count_stale_command_copies "$TMP/does-not-exist")"

# 5. The caller's nullglob setting is left as it was.
shopt -u nullglob
count_stale_command_copies "$TMP/some" >/dev/null
check "nullglob stays off for the caller" "off" "$(shopt -q nullglob && echo on || echo off)"

# 6. A real read error is reported, not counted as 0 (skipped when running as root, which can read anything).
if [[ "$(id -u)" != "0" ]]; then
    mkdir -p "$TMP/unreadable"
    marker "tlg/x" "$TMP/unreadable/a.md"
    chmod 000 "$TMP/unreadable/a.md"
    err_rc=0
    count_stale_command_copies "$TMP/unreadable" >/dev/null 2>&1 || err_rc=$?
    check "an unreadable file is an error (status 2), not a count" "2" "$err_rc"
fi

# 7. The verify script uses the function, not the old pipeline.
# shellcheck disable=SC2016
if grep -q 'count_stale_command_copies "\$COMMANDS_DIR"' "$REPO_ROOT/tasks/release/verify" &&
    ! grep -q 'grep -l "^# cc-skills-marketplace: " "\$COMMANDS_DIR"/\*.md 2>/dev/null | wc -l' "$REPO_ROOT/tasks/release/verify"; then
    check "tasks/release/verify calls count_stale_command_copies" "yes" "yes"
else
    check "tasks/release/verify calls count_stale_command_copies" "yes" "no"
fi

echo
echo "Results: $pass passed, $fail failed"
((fail == 0))
