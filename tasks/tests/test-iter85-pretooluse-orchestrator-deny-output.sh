#!/usr/bin/env bash
# Regression test for how the Write/Edit orchestrator hands on a subhook's deny: one JSON decision on stdout with exit 0 (exit 2 hard-blocked an ask, removed 2026-10-01), the subhook named in the reason and in a stderr line, and the whole JSON on stdout although the process exits right after the write. It used the Markdown version guard until that guard was retired on 2026-12-30; the TypeScript version guard serves as the denying subhook now.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ORCHESTRATOR_HOOK_PATH="$REPO_ROOT/plugins/itp-hooks/hooks/pretooluse-write-edit-orchestrator.ts"

passed=0
failed=0
check() { # <name> <0 when it holds>
    if [[ "$2" == 0 ]]; then
        passed=$((passed + 1))
        echo "  ✓ PASS: $1"
    else
        failed=$((failed + 1))
        echo "  ✗ FAIL: $1"
    fi
}

work=$(mktemp -d -t iter85-orch-test.XXXXXX)
trap 'rm -rf "$work"' EXIT

# <payload file> → stdout and stderr files, exit code in $code
run() {
    code=0
    bun "$ORCHESTRATOR_HOOK_PATH" <"$1" >"$work/out" 2>"$work/err" || code=$?
}
holds() { if "$@"; then echo 0; else echo 1; fi; }

cat >"$work/deny.json" <<'PAYLOAD'
{"tool_name":"Write","tool_input":{"file_path":"/home/foo/package.json","content":"{ \"devDependencies\": { \"typescript\": \"^5.0.0\" } }\n"}}
PAYLOAD
run "$work/deny.json"
check "stdout carries a deny" "$(holds grep -q '"permissionDecision":"deny"' "$work/out")"
check "the reason names the subhook" "$(holds grep -q 'typescript-version-guard → DENY' "$work/out")"
check "stderr names the subhook" "$(holds grep -q 'DENY from subhook=typescript-version-guard' "$work/err")"
check "exit code 0" "$(holds test "$code" = 0)"
check "stdout is one whole JSON document" "$(holds bun -e 'JSON.parse(await Bun.file(process.argv[1]).text())' "$work/out")"

# A version number in a document is nobody's business any more.
cat >"$work/document.json" <<'PAYLOAD'
{"tool_name":"Write","tool_input":{"file_path":"/home/foo/README.md","content":"# Title\n\nVersion: 9.9.9, before that v1.2.3.\n"}}
PAYLOAD
run "$work/document.json"
check "a version number in a Markdown file is allowed" "$(holds grep -q '"permissionDecision":"allow"' "$work/out")"

echo "  passed: $passed, failed: $failed"
[[ "$failed" == 0 ]]
