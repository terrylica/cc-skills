#!/bin/bash
# Release preflight checks for semantic-release
# ADR: 2025-12-23-semantic-release-preflight-guard
set -euo pipefail

# Disable history expansion to avoid issues with ! character
set +H 2>/dev/null || true

# Step 1: Clear git cache to ensure accurate file status
git update-index --refresh -q || true

# Step 2: Check for uncommitted changes (modified, untracked, staged, deleted)
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ PREFLIGHT FAILED: Working directory not clean"
  echo "Uncommitted changes:"
  git status --short
  echo ""
  echo "Please commit or stash changes before release."
  exit 1
fi
echo "✓ Working directory clean"

# Release notes: every semantic-release run passes here, `npm run release` and a bare
# `npx semantic-release` included. release.config.cjs passes --warn on a dry run.
bun "${BASH_SOURCE[0]%/*}/check-release-notes.ts" "$@"

# Step 3: Validate GitHub token (no API calls - avoids process storms)
# Token resolved FRESH from this repo's account gh profile (ADR 2026-06-21 doctrine:
# account = origin host-alias; no mise/.secrets dependency).
if [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ] && [ -x "$HOME/.claude/tools/bin/gh-token-for-repo" ]; then
  GH_TOKEN="$("$HOME/.claude/tools/bin/gh-token-for-repo" 2>/dev/null || true)"
  export GH_TOKEN GITHUB_TOKEN="$GH_TOKEN"
fi
if [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
  echo "❌ PREFLIGHT FAILED: No GitHub token found"
  echo ""
  echo "Resolution: ensure 'gh-token-for-repo' resolves (gh profile for this account exists)"
  exit 1
fi
TOKEN="${GH_TOKEN:-$GITHUB_TOKEN}"
# Validate token format
if [[ "$TOKEN" =~ ^(ghp_|github_pat_) ]]; then
  echo "✓ GitHub token present (${#TOKEN} chars, valid format)"
else
  echo "⚠ GitHub token present but unusual format (not ghp_* or github_pat_*)"
fi

# Step 4: Verify target account (from GH_ACCOUNT env, no API call)
EXPECTED_USER="${GH_ACCOUNT:-}"
if [ -n "$EXPECTED_USER" ]; then
  echo "✓ Target account: $EXPECTED_USER (from GH_ACCOUNT env)"
else
  echo "⚠ GH_ACCOUNT not set - releasing with the resolved GH_TOKEN"
fi

echo "✓ All preflight checks passed"
