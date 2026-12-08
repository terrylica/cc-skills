#!/usr/bin/env bash
# cleanup-copied-commands.sh - remove the skill copies that older releases wrote to ~/.claude/commands/
#
# Releases up to and including v35.7.3 ran sync-commands-to-settings.sh, which copied every plugin
# skill to ~/.claude/commands/<plugin>:<skill>.md. Plugins already expose those skills as
# <plugin>:<skill>, so each copy only shadowed the live skill and went stale between syncs. Nothing
# is copied any more; this script deletes the leftovers, and only those.
#
# A file is removed only when line 2 or 3 is exactly the provenance marker the old sync wrote:
#     # cc-skills-marketplace: <plugin>/<skill>
# Any other command, including one that merely mentions the marker, is left alone. Before deleting,
# the files about to go are copied into ~/.claude/backups/commands.<timestamp>/ (undo: copy them back).
# With nothing to remove it touches nothing and makes no snapshot, so it is safe on every release.
#
# Env: CC_SKILLS_COMMANDS_DIR / CC_SKILLS_BACKUP_DIR override the two directories (tests).

set -euo pipefail

COMMANDS_DIR="${CC_SKILLS_COMMANDS_DIR:-$HOME/.claude/commands}"
BACKUP_DIR="${CC_SKILLS_BACKUP_DIR:-$HOME/.claude/backups}"

# shellcheck source=SCRIPTDIR/lib/backup-retention.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/backup-retention.sh"

MARKER_RE='^# cc-skills-marketplace: [^/[:space:]]+/[^/[:space:]]+[[:space:]]*$'

is_marked() { sed -n '2,3p' "$1" | grep -Eq "$MARKER_RE"; }

main() {
    echo "→ Removing copied plugin skills from $COMMANDS_DIR (nothing is copied any more)..."
    if [[ ! -d "$COMMANDS_DIR" ]]; then
        echo "✓ No commands directory; nothing to remove"
        return 0
    fi

    local -a marked=()
    local f
    for f in "$COMMANDS_DIR"/*.md; do
        [[ -f "$f" && ! -L "$f" ]] || continue
        if is_marked "$f"; then marked+=("$f"); fi
    done

    if (( ${#marked[@]} == 0 )); then
        echo "✓ No cc-skills copies found; nothing to remove"
        return 0
    fi

    local snap
    snap="$BACKUP_DIR/commands.$(date +%Y%m%d_%H%M%S)"
    mkdir -p "$snap"
    cp -- "${marked[@]}" "$snap/"
    rm -f -- "${marked[@]}"
    echo "✓ Removed ${#marked[@]} cc-skills copy file(s); snapshot: $snap"

    local pruned
    pruned=$(prune_backup_snapshots "$BACKUP_DIR" "commands.")
    (( pruned == 0 )) || echo "✓ Pruned $pruned old command snapshot(s), kept $CC_SKILLS_BACKUP_RETENTION"
}

main "$@"
