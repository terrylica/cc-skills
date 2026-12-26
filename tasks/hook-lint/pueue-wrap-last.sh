#!/usr/bin/env bash
# Audit every plugins/*/hooks/hooks.json that registers pretooluse-pueue-wrap-guard.ts and assert it is the LAST PreToolUse entry. pueue-wrap-guard is the one hook that may rewrite a Bash command; its fixed place at the end is a convention that makes it easy to find. Exits non-zero on any violation (release:preflight gate candidate).
#
# tasks/hook-lint/pueue-wrap-last.sh
#
# What the position does NOT do: protect the rewrite. Hooks run in parallel.
# On Claude Code 2.1.358 (measured 2026-12-26) a plain allow from another hook
# does not erase a rewrite, and when two hooks both return updatedInput the one
# that FINISHES last wins, whatever their order in hooks.json. An earlier
# version of this file, citing GitHub #15897, said the last entry's response
# wins even with no updatedInput. The race is prevented by check (d) in
# scripts/validate-plugins.mjs: no second hook that can match Bash may return
# updatedInput.
#
# What this audit checks:
#
#   For every plugins/*/hooks/hooks.json that registers
#   pretooluse-pueue-wrap-guard.ts, walks the PreToolUse hooks array
#   IN-ORDER and asserts the LAST entry's command path contains
#   pretooluse-pueue-wrap-guard. Reports OK / VIOLATION per file.
#
# What this audit does NOT check (future-iter candidates):
#
#   - Whether other plugins (outside cc-skills) register hooks that
#     run AFTER itp-hooks' pueue-wrap-guard. Cross-plugin ordering is
#     governed by plugin load order, which we don't control here.
#   - Whether pueue-wrap-guard hook config itself has changed shape
#     (matcher, timeout). Those are separate invariants.
#
# Verbose name encodes WHAT it audits (pueue-wrap-guard position),
# and WHICH invariant (last-entry).
# Future maintainers searching for "pueue-wrap-guard ordering",
# "updatedInput race", "GitHub 15897", or "last PreToolUse
# entry" surface this audit immediately.
#
# Re-run cadence:
#   - Manual: `bash tasks/hook-lint/pueue-wrap-last.sh`
#   - Automatic: release:preflight Check 4g (iter-61 wire-up)

set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

# REPO_ROOT defaults to the cc-skills working tree (resolved from this
# task's location). Override via AUDIT_REPO_ROOT_OVERRIDE for testing
# the audit against a synthetic-fixture fleet.
REPO_ROOT="${AUDIT_REPO_ROOT_OVERRIDE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"

echo "═══════════════════════════════════════════════════════════════════════════"
echo "  Pueue-Wrap-Guard Last-PreToolUse-Entry Ordering Audit"
echo "═══════════════════════════════════════════════════════════════════════════"
echo "→ Keeps the one hook that may rewrite a Bash command in a fixed place"
echo "→ Scans plugins/*/hooks/hooks.json that register pueue-wrap-guard.ts"
echo "→ Asserts pueue-wrap-guard is the LAST PreToolUse entry in each"
echo ""

# Counters
files_scanned=0
files_with_pueue_wrap_guard=0
files_ok=0
files_violation=0
VIOLATION_LINES=""

# Walk every hooks.json that references pueue-wrap-guard.
# We use grep -l to find candidates first (fast), then jq for structural
# parsing (precise). This is the same pattern as iter-57's audit.
while IFS= read -r hooks_json; do
    [ -f "$hooks_json" ] || continue
    files_scanned=$((files_scanned + 1))

    plugin_name=$(basename "$(dirname "$(dirname "$hooks_json")")")

    # Skip files that don't register pueue-wrap-guard at all.
    if ! grep -q 'pretooluse-pueue-wrap-guard' "$hooks_json" 2>/dev/null; then
        continue
    fi
    files_with_pueue_wrap_guard=$((files_with_pueue_wrap_guard + 1))

    # Extract the LAST entry's command string from PreToolUse array.
    # The jq query walks .hooks.PreToolUse[-1].hooks[-1].command — the
    # last command of the last hook-group of the PreToolUse array.
    #
    # Note: hooks.json schema nests command-arrays inside hook-groups,
    # so a hook-group can have multiple commands. Operator convention
    # in cc-skills is one command per group, but we defensively pick
    # the last command of the last group regardless.
    last_command=$(jq -r '
        (.hooks.PreToolUse // [])
        | if length == 0 then "<NO-PRETOOLUSE-HOOKS>"
          else .[-1].hooks[-1].command // "<MALFORMED>"
          end
    ' "$hooks_json" 2>/dev/null) || last_command="<JQ-PARSE-ERROR>"

    # Compare: does the last command reference pueue-wrap-guard?
    if grep -q 'pretooluse-pueue-wrap-guard' <<<"$last_command"; then
        files_ok=$((files_ok + 1))
        echo "  ✓ $plugin_name/hooks/hooks.json — pueue-wrap-guard is LAST PreToolUse entry"
    else
        files_violation=$((files_violation + 1))
        # Extract the full PreToolUse ordering for diagnostics.
        ordering=$(jq -r '
            (.hooks.PreToolUse // [])
            | to_entries
            | map("    \(.key+1). matcher=\(.value.matcher // "<any>") cmd=\(.value.hooks[-1].command // "<MALFORMED>")")
            | join("\n")
        ' "$hooks_json" 2>/dev/null) || ordering="    <JQ-DIAGNOSTIC-ERROR>"

        VIOLATION_LINES+="  ✗ $plugin_name/hooks/hooks.json"$'\n'
        VIOLATION_LINES+="      Invariant: pueue-wrap-guard MUST be LAST PreToolUse entry"$'\n'
        VIOLATION_LINES+="      Found LAST entry: $last_command"$'\n'
        VIOLATION_LINES+="      Full PreToolUse ordering (1-indexed):"$'\n'
        VIOLATION_LINES+="$ordering"$'\n'
        VIOLATION_LINES+="      Fix: reorder hooks.json so the pueue-wrap-guard hook-group is the"$'\n'
        VIOLATION_LINES+="           LAST element of the .hooks.PreToolUse array."$'\n'
        VIOLATION_LINES+="      Reason: pueue-wrap-guard is the one hook that may rewrite a Bash command"$'\n'
        VIOLATION_LINES+="           (OP token injection, pueue wrapping) and is kept last by convention."$'\n'
        VIOLATION_LINES+="           If the later hook also rewrites the command, the two race: put its"$'\n'
        VIOLATION_LINES+="           rewrite inside pueue-wrap-guard instead."$'\n'
    fi
done < <(find "$REPO_ROOT/plugins" -mindepth 3 -maxdepth 3 -name 'hooks.json' -type f 2>/dev/null | sort)  # iter-125: bounded depth, ~65ms -> ~7ms

# Emit structured report.
echo ""
echo "═══════════════════════════════════════════════════════════════════════════"
echo "  Ordering Audit Summary"
echo "═══════════════════════════════════════════════════════════════════════════"
echo "  Total hooks.json files scanned:                  $files_scanned"
echo "  Files registering pueue-wrap-guard.ts:           $files_with_pueue_wrap_guard"
echo "  ORDERING-OK (pueue-wrap-guard is LAST):          $files_ok"
echo "  ORDERING-VIOLATION (pueue-wrap-guard NOT LAST):  $files_violation"
echo ""

if [ "$files_violation" -gt 0 ]; then
    echo "─── ORDERING-VIOLATION ($files_violation) ───"
    printf "%s" "$VIOLATION_LINES"
    echo ""
    echo "═══════════════════════════════════════════════════════════════════════════"
    echo "  EXITING NON-ZERO — release:preflight should gate on this."
    echo "═══════════════════════════════════════════════════════════════════════════"
    exit 1
fi

if [ "$files_with_pueue_wrap_guard" -eq 0 ]; then
    echo "  ⚠  No hooks.json files register pueue-wrap-guard.ts."
    echo "     If this is unexpected, the audit's grep filter may need adjustment."
fi

echo "═══════════════════════════════════════════════════════════════════════════"
echo "  ✓ All hooks.json files honor the pueue-wrap-guard last-entry invariant."
echo "═══════════════════════════════════════════════════════════════════════════"
