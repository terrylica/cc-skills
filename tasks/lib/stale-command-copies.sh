#!/usr/bin/env bash
# shellcheck shell=bash
#
# count_stale_command_copies DIR — print how many DIR/*.md files carry the `# cc-skills-marketplace: ` marker that
# releases up to v35.7.3 wrote into the skill copies they put in ~/.claude/commands/ (scripts/cleanup-copied-commands.sh
# removes them). Prints 0 when DIR is missing, has no .md file, or no file carries the marker. Returns non-zero only
# when grep itself fails (status 2: an unreadable file), with a message on stderr.
#
# Why a function: tasks/release/verify counted with `grep -l … | wc -l` inside `$(…)` under `set -euo pipefail`.
# grep exits 1 when nothing matches, which is the normal state once the copies are gone, so pipefail failed the
# assignment and set -e ended Phase 4 silently, after the tag and the GitHub release were already published
# (v35.10.0, 2026-12-13). Test: tasks/tests/test-release-verify-stale-command-copies.sh.

count_stale_command_copies() {
    local dir="$1"
    local files=()
    local restore_nullglob=0
    local out=""
    local rc=0
    shopt -q nullglob || restore_nullglob=1
    shopt -s nullglob
    files=("$dir"/*.md)
    if ((restore_nullglob == 1)); then shopt -u nullglob; fi
    if ((${#files[@]} == 0)); then
        echo 0
        return 0
    fi
    out=$(grep -l -- "^# cc-skills-marketplace: " "${files[@]}") || rc=$?
    if ((rc > 1)); then
        echo "count_stale_command_copies: grep failed with status $rc in $dir" >&2
        return "$rc"
    fi
    if [[ -z "$out" ]]; then
        echo 0
    else
        printf '%s\n' "$out" | wc -l | tr -d ' '
    fi
}
