#!/usr/bin/env bash
# Regression: cleanup-copied-commands.sh removes only marked cc-skills copies, is idempotent, snapshots first, and copies nothing
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/cleanup-copied-commands.sh"
FIXTURE_ROOT="$(mktemp -d -t cleanup-copied-commands.XXXXXX)"
trap 'rm -rf "$FIXTURE_ROOT"' EXIT

failures=0
pass() { printf '  ✓ %s\n' "$1"; }
fail() { printf '  ✗ %s\n     %s\n' "$1" "$2"; failures=$((failures + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1" "$2"; fi; }

home="$FIXTURE_ROOT/home"
cmds="$home/.claude/commands"
mkdir -p "$cmds" "$home/.claude/plugins/marketplaces/cc-skills/plugins/itp/skills/go"
echo "# skill" > "$home/.claude/plugins/marketplaces/cc-skills/plugins/itp/skills/go/SKILL.md"

printf -- '---\n# cc-skills-marketplace: itp/go\nname: go\n---\nbody\n' > "$cmds/itp:go.md"
printf -- '---\n# cc-skills-marketplace: itp/setup\n---\n---\nbody\n' > "$cmds/itp:setup.md"
printf -- '---\nname: mine\n---\nmy own command\n' > "$cmds/mine.md"
printf -- '---\ndescription: mentions cc-skills-marketplace in prose\n---\nsee # cc-skills-marketplace: a/b\n' > "$cmds/mention.md"
printf -- '# cc-skills-marketplace: itp/plain\nno frontmatter\n' > "$cmds/line1.md"
printf -- 'not markdown\n---\n# cc-skills-marketplace: itp/x\n' > "$cmds/notes.txt"
mkdir "$cmds/sub"; printf -- '---\n# cc-skills-marketplace: a/b\n---\n' > "$cmds/sub/nested.md"
before_mine=$(cat "$cmds/mine.md")

echo "→ cleanup-copied-commands.sh"
HOME="$home" "$SCRIPT" >/dev/null

check "marked copies are removed" '[[ ! -e "$cmds/itp:go.md" && ! -e "$cmds/itp:setup.md" ]]'
check "an unmarked user command survives byte-for-byte" '[[ "$(cat "$cmds/mine.md")" == "$before_mine" ]]'
check "a file that only mentions the marker survives" '[[ -e "$cmds/mention.md" ]]'
check "a marker on line 1, a non-.md file and a nested dir survive" '[[ -e "$cmds/line1.md" && -e "$cmds/notes.txt" && -e "$cmds/sub/nested.md" ]]'
snap=$(find "$home/.claude/backups" -maxdepth 1 -name 'commands.*' | awk 'NR==1')
check "removed files are snapshotted for undo" '[[ -n "$snap" && -e "$snap/itp:go.md" && -e "$snap/itp:setup.md" && ! -e "$snap/mine.md" ]]'
check "nothing is copied from the plugins into commands" '[[ -z "$(find "$cmds" -maxdepth 1 -name "*:*.md")" ]]'

# Idempotent: a second run changes nothing and makes no new snapshot.
sleep 1
state=$(cd "$cmds" && find . -type f | sort | xargs cat | cksum)
HOME="$home" "$SCRIPT" >/dev/null
check "second run changes nothing" '[[ "$(cd "$cmds" && find . -type f | sort | xargs cat | cksum)" == "$state" ]]'
check "second run makes no new snapshot" '[[ "$(find "$home/.claude/backups" -maxdepth 1 -name "commands.*" | wc -l | tr -d " ")" == "1" ]]'

# Missing commands dir and clean dir are no-ops.
empty="$FIXTURE_ROOT/empty"; mkdir -p "$empty"
check "no commands dir: exits 0, creates nothing" 'HOME="$empty" "$SCRIPT" >/dev/null && [[ ! -e "$empty/.claude" ]]'

# Undo: copying the snapshot back restores the removed files.
cp "$snap"/*.md "$cmds/"
check "snapshot restores the removed files" '[[ -e "$cmds/itp:go.md" && -e "$cmds/itp:setup.md" ]]'

check "the script contains no copy-from-plugins step" '! grep -Eq "skills/\*|SKILL\.md" <(grep -v "^#" "$SCRIPT")'

echo
if [[ $failures -eq 0 ]]; then echo "✓ PASSED"; else echo "✗ FAILED — $failures case(s)"; exit 1; fi
