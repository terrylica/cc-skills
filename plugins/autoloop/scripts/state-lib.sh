#!/usr/bin/env bash
# FILE-SIZE-OK
# state-lib.sh — State directory and atomic heartbeat primitives for autoloop
# Provides: now_us, state_dir_path, init_state_dir, write_heartbeat, read_heartbeat,
#           set_contract_field, init_contract_frontmatter_v2, migrate_legacy_contract

set -euo pipefail

# now_us
# Returns current time in microseconds since epoch.
# Uses gdate (GNU date) if available, with fallback to python3 for macOS.
# Microsecond precision is important for heartbeat timestamps and stale detection.
#
# Output:
#   Integer: microseconds since Unix epoch
#
# Exit code:
#   0 on success
#   1 if neither gdate nor python3 available (fatal)
#
# Example:
#   ts=$(now_us)
#   echo "$ts"  # Output: 1725000000123456
now_us() {
  # Try gdate first (GNU date, available on Linux and macOS via coreutils)
  if command -v gdate >/dev/null 2>&1; then
    local ns
    ns=$(gdate +%s%N 2>/dev/null) || {
      # Fallback if gdate fails
      python3 -c "import time; print(int(time.time()*1_000_000))" 2>/dev/null && return 0
      return 1
    }
    # Convert nanoseconds to microseconds (last 6 digits)
    echo $((ns / 1000))
    return 0
  fi

  # Fallback to python3 (available on all platforms)
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import time; print(int(time.time()*1_000_000))" 2>/dev/null && return 0
  fi

  echo "ERROR: now_us: neither gdate nor python3 available" >&2
  return 1
}

# state_dir_path <loop_id> <contract_path>
# Returns the absolute path to a loop's state directory.
# State dir is <git_toplevel>/.loop-state/<loop_id>
# Falls back to contract's parent directory if not in a git repo.
#
# Arguments:
#   $1: loop_id (12 hex characters)
#   $2: contract_path (absolute or relative path to contract file)
#
# Output:
#   Absolute path to state directory
#
# Exit code:
#   0 on success
#   1 if contract_path doesn't resolve
#
# Example:
#   state_dir=$(state_dir_path "a1b2c3d4e5f6" "/path/to/LOOP_CONTRACT.md")
#   echo "$state_dir"  # Output: /path/to/repo/.loop-state/a1b2c3d4e5f6
state_dir_path() {
  local loop_id="$1"
  local contract_path="$2"

  # Validate loop_id format
  if ! [[ "$loop_id" =~ ^[0-9a-f]{12}$ ]]; then
    echo "ERROR: state_dir_path: invalid loop_id format '$loop_id'" >&2
    return 1
  fi

  # Resolve contract path to absolute
  local contract_abs
  local contract_dir
  contract_dir=$(cd "$(dirname "$contract_path")" && pwd -P) || {
    echo "ERROR: state_dir_path: cannot resolve contract_path '$contract_path'" >&2
    return 1
  }
  contract_abs="$contract_dir/$(basename "$contract_path")"

  # v2 LAYOUT: contract under .autoloop/<slug>--<hash>/CONTRACT.md → state is sibling
  # Detected by the parent dir name pattern "<slug>--<6hex>" inside an .autoloop/ ancestor.
  case "$contract_dir" in
    */.autoloop/*--[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
      echo "$contract_dir/state"
      return 0
      ;;
  esac

  # LEGACY LAYOUT (Wave 1 / pre-v2): try git toplevel, fall back to contract parent.
  local repo_root
  if repo_root=$(git -C "$(dirname "$contract_abs")" rev-parse --show-toplevel 2>/dev/null); then
    echo "$repo_root/.loop-state/$loop_id"
    return 0
  fi

  echo "$(dirname "$contract_abs")/.loop-state/$loop_id"
  return 0
}

# derive_project_root <contract_path>
# Compute the project-root directory the loop lives in. This is the directory
# from which the user runs Claude Code on the project — the "natural" cwd that
# session-bind.sh and heartbeat-tick.sh should match against (NOT the contract
# parent dir, which is a hidden subdirectory).
#
# Layout-aware:
#   v2:     <root>/.autoloop/<slug>--<hash>/CONTRACT.md  →  returns <root>
#   legacy: <root>/LOOP_CONTRACT.md                       →  returns <root>
#           (falls back to git toplevel if the contract is not at the repo root)
#
# This is the SSoT for the "created_at_cwd" registry field. Hooks bind a
# session to a loop iff the session's cwd is at or below the project root.
#
# Arguments:
#   $1: contract_path (absolute or relative; resolved to realpath)
#
# Output:
#   project_root absolute path (no trailing slash)
#
# Exit code:
#   0 on success
#   1 if contract_path doesn't resolve
#
# Example:
#   derive_project_root "/Users/x/work/foo/.autoloop/bar--a1b2c3/CONTRACT.md"
#   → /Users/x/work/foo
derive_project_root() {
  local contract_path="$1"

  local contract_dir
  contract_dir=$(cd "$(dirname "$contract_path")" 2>/dev/null && pwd -P) || {
    echo "ERROR: derive_project_root: cannot resolve contract_path '$contract_path'" >&2
    return 1
  }

  # v2: contract is at <root>/.autoloop/<slug>--<hash>/CONTRACT.md
  # Strip the ".autoloop/<slug>--<hash>" tail to recover <root>.
  case "$contract_dir" in
    */.autoloop/*--[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
      # Two dirname's gets us from <slug>--<hash> → .autoloop → <root>
      local autoloop_dir project_root
      autoloop_dir=$(dirname "$contract_dir")
      project_root=$(dirname "$autoloop_dir")
      echo "$project_root"
      return 0
      ;;
  esac

  # Legacy: contract at <root>/LOOP_CONTRACT.md. Use git toplevel if available
  # (handles deeply-nested contracts in monorepos), else the contract's own dir.
  local repo_root
  if repo_root=$(git -C "$contract_dir" rev-parse --show-toplevel 2>/dev/null); then
    echo "$repo_root"
    return 0
  fi
  echo "$contract_dir"
  return 0
}

# init_state_dir <loop_id> <contract_path>
# Initializes the state directory for a loop. Creates directories, adds .gitignore entry,
# auto-derives loop_id in contract frontmatter if missing, and registers in loop registry.
# Idempotent: safe to call multiple times.
#
# Arguments:
#   $1: loop_id (12 hex characters)
#   $2: contract_path (absolute or relative path to contract file)
#
# Exit code:
#   0 on success (or already initialized)
#   1 if state_dir cannot be determined or critical operations fail
#
# Side effects:
#   - Creates <state_dir>/revision-log/ directory
#   - Adds .loop-state/ to repo's .gitignore (idempotent)
#   - Auto-adds loop_id to contract frontmatter if missing (MIG-01 partial)
#   - Registers loop in registry if not already registered (MIG-02)
#
# Example:
#   init_state_dir "a1b2c3d4e5f6" "/path/to/LOOP_CONTRACT.md"
init_state_dir() {
  local loop_id="$1"
  local contract_path="$2"

  # Validate loop_id format
  if ! [[ "$loop_id" =~ ^[0-9a-f]{12}$ ]]; then
    echo "ERROR: init_state_dir: invalid loop_id format '$loop_id'" >&2
    return 1
  fi

  # Resolve state directory path
  local state_dir
  if ! state_dir=$(state_dir_path "$loop_id" "$contract_path"); then
    echo "ERROR: init_state_dir: failed to determine state_dir" >&2
    return 1
  fi

  # Create state directory and revision-log subdirectory
  mkdir -p "$state_dir/revision-log" || {
    echo "ERROR: init_state_dir: failed to create state directory '$state_dir'" >&2
    return 1
  }

  # Resolve git toplevel for .gitignore
  local repo_root
  if repo_root=$(git -C "$(dirname "$contract_path")" rev-parse --show-toplevel 2>/dev/null); then
    # Add .loop-state/ to repo's .gitignore (idempotent)
    local gitignore_path="$repo_root/.gitignore"

    # Create .gitignore if it doesn't exist
    if [ ! -f "$gitignore_path" ]; then
      touch "$gitignore_path" || {
        echo "ERROR: init_state_dir: failed to create .gitignore" >&2
        return 1
      }
    fi

    # Add .loop-state/ entry if not already present (idempotent via grep)
    if ! grep -q "^\.loop-state/$" "$gitignore_path"; then
      echo ".loop-state/" >> "$gitignore_path" || {
        echo "ERROR: init_state_dir: failed to update .gitignore" >&2
        return 1
      }
    fi
  fi

  # Auto-derive loop_id in contract frontmatter if missing (MIG-01 partial)
  if [ -f "$contract_path" ]; then
    if ! grep -q "^loop_id:" "$contract_path"; then
      # Insert loop_id after name: line
      if grep -q "^name:" "$contract_path"; then
        sed -i.bak '/^name:/a\
loop_id: '"$loop_id" "$contract_path" || true
        rm -f "${contract_path}.bak"
      else
        # If no name: line, just prepend after opening --- if present
        if head -1 "$contract_path" | grep -q "^---"; then
          sed -i.bak '2i\
loop_id: '"$loop_id" "$contract_path" || true
          rm -f "${contract_path}.bak"
        fi
      fi
    fi

    # v2 birth record: stamp immutable fields once (idempotent — only writes
    # missing fields). Mutable owner mirror fields are written by hooks/reclaim.
    init_contract_frontmatter_v2 "$contract_path" "$loop_id" "$state_dir" 2>/dev/null || true
  fi

  # Source registry-lib to check if entry exists and register if needed (MIG-02)
  local registry_lib_dir
  registry_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  if [ -f "$registry_lib_dir/registry-lib.sh" ]; then
    # shellcheck source=/dev/null
    source "$registry_lib_dir/registry-lib.sh" 2>/dev/null || true

    # Check if entry already exists
    local existing_entry
    existing_entry=$(read_registry_entry "$loop_id" 2>/dev/null) || existing_entry="{}"

    # created_at_cwd: project root the loop lives in. SSoT for the bind hook's
    # cwd-match check. Derived from contract path shape (parent of .autoloop/).
    local proj_root
    proj_root=$(derive_project_root "$contract_path" 2>/dev/null || echo "")

    if [ "$existing_entry" = "{}" ] || [ -z "$existing_entry" ]; then
      # Auto-register entry if missing (MIG-02)
      local entry_json
      entry_json=$(jq -n \
        --arg loop_id "$loop_id" \
        --arg contract_path "$contract_path" \
        --arg state_dir "$state_dir" \
        --arg created_at_cwd "$proj_root" \
        --arg generation "0" \
        '{loop_id: $loop_id, contract_path: $contract_path, state_dir: $state_dir, created_at_cwd: $created_at_cwd, generation: $generation}')

      register_loop "$entry_json" 2>/dev/null || true
    elif [ -n "$proj_root" ]; then
      # Backfill created_at_cwd on existing entries whose value is missing,
      # empty, or pointed at the contract dir (the historical bug). This
      # restores binding for loops registered before the schema fix.
      local existing_cwd
      existing_cwd=$(echo "$existing_entry" | jq -r '.created_at_cwd // ""' 2>/dev/null)
      local contract_dir
      contract_dir=$(cd "$(dirname "$contract_path")" 2>/dev/null && pwd -P || echo "")
      if [ -z "$existing_cwd" ] \
         || [ "$existing_cwd" = "$contract_dir" ]; then
        update_loop_field "$loop_id" ".created_at_cwd" "\"$proj_root\"" 2>/dev/null || true
      fi
    fi
  fi

  return 0
}

# write_heartbeat <loop_id> <session_id> <iteration> [contract_path] [state_dir_hint] [contract_path_hint] [generation_hint]
# Atomically writes heartbeat.json to the loop's state directory.
# Uses mktemp + mv for atomic write (defends pitfall #3: cross-filesystem rename).
# Captures current registry generation and stamps it in the heartbeat.
#
# Arguments:
#   $1: loop_id (12 hex characters)
#   $2: session_id (loop session identifier)
#   $3: iteration (iteration number, integer)
#   $4 (optional): contract_path (if not in standard location; defaults to derived from registry)
#   $5 (optional, iter-26): state_dir_hint — caller-provided state_dir already
#       extracted from the registry. When non-empty, write_heartbeat skips the
#       registry read entirely for state_dir resolution. heartbeat-tick.sh
#       passes the value it already TSV-batched out of MATCHING_LOOP, removing
#       2 jq spawns from the hot path.
#   $6 (optional, iter-26): contract_path_hint — same purpose as $5 but for the
#       contract-disappeared check. Without it write_heartbeat still has to read
#       the registry to know what contract to look for.
#   $7 (optional, iter-26): generation_hint — same purpose. Without it
#       write_heartbeat still has to read the registry to capture the current
#       generation. heartbeat-tick.sh's MATCHING_LOOP decode already has this.
#
# When ALL three hints ($5, $6, $7) are supplied, write_heartbeat performs ZERO
# registry reads and the hot path drops to 1 jq spawn (the final `jq -n` that
# constructs the heartbeat JSON). This is the iter-26 fast path.
#
# Output:
#   None on success; error messages to stderr on failure
#
# Exit code:
#   0 on success
#   1 if state_dir doesn't exist, mktemp fails, or registry read fails
#
# Side effects:
#   - Writes heartbeat.json atomically in state_dir
#   - On mv failure, tempfile is cleaned up; previous heartbeat survives
#
# Example:
#   write_heartbeat "a1b2c3d4e5f6" "session_123456_abc def" 1
#   # iter-26 zero-registry-read fast path:
#   write_heartbeat "$LID" "$SID" "$IT" "" "$STATE_DIR" "$CONTRACT_PATH" "$GENERATION"
write_heartbeat() {
  local loop_id="$1"
  local session_id="$2"
  local iteration="$3"
  local contract_path="${4:-}"
  local state_dir_hint="${5:-}"
  local contract_path_hint="${6:-}"
  local generation_hint="${7:-}"

  # Validate loop_id format
  if ! [[ "$loop_id" =~ ^[0-9a-f]{12}$ ]]; then
    echo "ERROR: write_heartbeat: invalid loop_id format '$loop_id'" >&2
    return 1
  fi

  # Iter-26 perf (write-heartbeat-registry-read-collapse):
  # Pre-iter-26 this function called read_registry_entry THREE times for the
  # same loop_id — once for state_dir (line ~358), once for contract_path
  # (line ~393), once for generation (line ~434). Each read_registry_entry
  # spawns 2 jq processes (read_registry's `jq .` + select), so we paid
  # ~6 jq cold-starts (~42ms on macOS) for redundant reads of the same row.
  # Iter-26 collapses this into one read_registry_entry call and one
  # TSV-batched jq extraction of all three fields. Saves ~4 jq spawns and
  # ~28ms per write_heartbeat call. Since heartbeat-tick.sh fires on every
  # Claude Code tool invocation, this is the highest-leverage hot path.
  #
  # Zero-registry-read fast path (iter-26): when caller already has the
  # three fields from a prior batched extract (e.g. heartbeat-tick.sh's
  # MATCHING_LOOP decode), all three *_hint params are non-empty and the
  # entire registry read is skipped — the hot path drops to a single
  # `jq -n` for the heartbeat JSON construction.
  local _wh_state_dir _wh_contract_path _wh_generation
  if [ -n "$state_dir_hint" ] && [ -n "$generation_hint" ]; then
    # Fast path: caller pre-extracted everything we need. contract_path_hint
    # may legitimately be empty (legacy entries without it), so we only gate
    # on state_dir + generation. Skip both the source and the read entirely.
    _wh_state_dir="$state_dir_hint"
    _wh_contract_path="$contract_path_hint"
    _wh_generation="$generation_hint"
  else
    local registry_lib_dir
    registry_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

    # Source registry-lib once (idempotent — sourcing under set -e is fine
    # because the lib uses guard-style declarations).
    if [ -f "$registry_lib_dir/registry-lib.sh" ]; then
      # shellcheck source=/dev/null
      source "$registry_lib_dir/registry-lib.sh" 2>/dev/null || {
        echo "ERROR: write_heartbeat: cannot source registry-lib.sh" >&2
        return 1
      }
    fi

    # Read the registry entry ONCE. Even when contract_path was supplied we
    # still want generation + contract_path-for-disappearance-check, so a
    # single read is always justified.
    local _wh_entry
    if [ -f "$registry_lib_dir/registry-lib.sh" ]; then
      _wh_entry=$(read_registry_entry "$loop_id" 2>/dev/null) || _wh_entry="{}"
    else
      _wh_entry="{}"
    fi

    # TSV-batched extraction of all three fields in a single jq spawn.
    # The trailing `printf '\t\t0'` fallback keeps `read` happy if jq dies
    # so state_dir + contract_path become empty and generation becomes "0".
    IFS=$'\t' read -r _wh_state_dir _wh_contract_path _wh_generation <<< "$(
      echo "$_wh_entry" | jq -r '"\(.state_dir // "")\t\(.contract_path // "")\t\(.generation // 0)"' 2>/dev/null \
        || printf '\t\t0'
    )"
  fi

  # Determine state_dir: caller-supplied contract_path takes precedence;
  # otherwise use registry entry's state_dir.
  local state_dir
  if [ -n "$contract_path" ]; then
    if ! state_dir=$(state_dir_path "$loop_id" "$contract_path"); then
      echo "ERROR: write_heartbeat: failed to determine state_dir from contract_path" >&2
      return 1
    fi
  else
    if [ -z "$_wh_state_dir" ]; then
      if [ "$_wh_entry" = "{}" ]; then
        echo "ERROR: write_heartbeat: loop_id not found in registry" >&2
      else
        echo "ERROR: write_heartbeat: failed to extract state_dir from registry entry" >&2
      fi
      return 1
    fi
    state_dir="$_wh_state_dir"
  fi

  # Ensure state_dir exists
  if [ ! -d "$state_dir" ]; then
    echo "ERROR: write_heartbeat: state directory '$state_dir' does not exist" >&2
    return 1
  fi

  # Wave 5 B1: contract-disappeared detection. If the user `git restore .`'d
  # the contract file, ran `git clean -dXf`, or manually `rm`'d the contract,
  # the registry entry + state_dir survive but the loop is unmoored — every
  # subsequent heartbeat would tick happily on a contract that no longer
  # exists. Detect and refuse the write so tinker can surface RED.
  # Iter-26: contract_path already extracted above; no separate jq spawn.
  if [ -n "$_wh_contract_path" ] && [ ! -f "$_wh_contract_path" ]; then
    echo "ERROR: write_heartbeat: contract file '$_wh_contract_path' has disappeared (likely git restore / git clean / rm). Halting heartbeat for loop '$loop_id'. Run /autoloop:triage to recover." >&2
    # Best-effort: emit a provenance event for forensics. Tolerated if
    # provenance-lib isn't loaded.
    if command -v emit_provenance >/dev/null 2>&1; then
      emit_provenance "$loop_id" "contract_disappeared" \
        "contract_path=$_wh_contract_path" 2>/dev/null || true
    fi
    # Best-effort: append a notification entry so consumers (statusline,
    # SwiftBar) surface the dead loop proactively. Same opt-out env var
    # as Wave 5 A2 (AUTOLOOP_NO_NOTIFY=1).
    if [ -z "${AUTOLOOP_NO_NOTIFY:-}" ]; then
      local _notif="$HOME/.claude/loops/.notifications.jsonl"
      local _ts_us
      _ts_us=$(now_us 2>/dev/null || echo "0")
      jq -nc --arg ts_us "$_ts_us" --arg loop_id "$loop_id" \
        --arg path "$_wh_contract_path" \
        --arg msg "contract file disappeared (likely git restore or manual rm)" \
        '{ts_us: $ts_us, loop_id: $loop_id, kind: "contract_disappeared", message: $msg, contract_path: $path}' \
        >> "$_notif" 2>/dev/null || true
    fi
    return 1
  fi

  # Get current timestamp in microseconds
  local last_wake_us
  if ! last_wake_us=$(now_us); then
    echo "ERROR: write_heartbeat: failed to get current timestamp" >&2
    return 1
  fi

  # Iter-26: generation already extracted from the batched read above.
  local generation="$_wh_generation"

  # Create temporary file in state_dir (same filesystem — pitfall #3 defense)
  local temp_file
  # iter-29 BSD-portable mktemp: BSD mktemp doesn't expand XXXXXX when the
  # template ends in `.json` — see portable.sh::mktemp_for_atomic_rename for
  # the full rationale. Use the `mktemp "$DIR/PREFIX.XXXXXX"` form (X's at
  # end, no trailing suffix). The intermediate `.json` extension is dropped
  # because the file is immediately mv'd to `heartbeat.json` below.
  temp_file=$(mktemp "$state_dir/heartbeat.XXXXXX") || {
    echo "ERROR: write_heartbeat: mktemp failed in '$state_dir'" >&2
    return 1
  }

  # Setup trap to clean up temp file on error.
  # Use ${temp_file:-} so the trap is safe even when it fires after the function
  # returns (the local var goes out of scope at script exit).
  trap 'rm -f "${temp_file:-}"' EXIT

  # Build heartbeat JSON
  local heartbeat_json
  heartbeat_json=$(jq -n \
    --arg loop_id "$loop_id" \
    --arg session_id "$session_id" \
    --arg iteration "$iteration" \
    --arg last_wake_us "$last_wake_us" \
    --arg generation "$generation" \
    '{loop_id: $loop_id, session_id: $session_id, iteration: $iteration, last_wake_us: $last_wake_us, generation: $generation}')

  # Write to tempfile
  if ! echo "$heartbeat_json" > "$temp_file"; then
    echo "ERROR: write_heartbeat: failed to write temp file" >&2
    return 1
  fi

  # Attempt fsync (best-effort)
  if command -v fsync >/dev/null 2>&1; then
    fsync "$temp_file" || true
  else
    sync || true
  fi

  # Atomic rename to commit
  local heartbeat_path="$state_dir/heartbeat.json"
  if ! mv "$temp_file" "$heartbeat_path"; then
    echo "ERROR: write_heartbeat: atomic rename failed" >&2
    return 1
  fi

  # Disable trap now that we've succeeded
  trap - EXIT

  return 0
}

# read_heartbeat <loop_id> [contract_path] [state_dir_hint]
# Reads the heartbeat.json from a loop's state directory.
# Returns JSON content on success, or {} if file doesn't exist (fail-graceful).
#
# Arguments:
#   $1: loop_id (12 hex characters)
#   $2 (optional): contract_path (for state_dir derivation if needed)
#   $3 (optional, iter-26): state_dir_hint — caller-provided state_dir already
#       known from upstream extraction (e.g. heartbeat-tick.sh's MATCHING_LOOP
#       decode). When non-empty, read_heartbeat skips the registry read+select+
#       state_dir-extract chain (3 jq spawns saved on every Claude Code tool
#       invocation). Use this whenever the caller already paid for the
#       registry round-trip.
#
# Output:
#   Heartbeat JSON object, or {} if not found
#
# Exit code:
#   0 always (fail-graceful)
#
# Example:
#   hb=$(read_heartbeat "a1b2c3d4e5f6")
#   iteration=$(echo "$hb" | jq -r '.iteration // 0')
#   # iter-26 zero-registry-read fast path:
#   hb=$(read_heartbeat "$LID" "" "$STATE_DIR_FROM_MATCHING_LOOP")
read_heartbeat() {
  local loop_id="$1"
  local contract_path="${2:-}"
  local state_dir_hint="${3:-}"

  # Validate loop_id format
  if ! [[ "$loop_id" =~ ^[0-9a-f]{12}$ ]]; then
    echo "{}"
    return 0
  fi

  # Determine state_dir. Three sources in priority order:
  #   1. state_dir_hint (iter-26 zero-registry-read fast path)
  #   2. contract_path → state_dir_path() (one rev-parse, no jq)
  #   3. registry lookup (legacy slow path: 3 jq spawns)
  local state_dir
  if [ -n "$state_dir_hint" ]; then
    state_dir="$state_dir_hint"
  elif [ -n "$contract_path" ]; then
    if ! state_dir=$(state_dir_path "$loop_id" "$contract_path"); then
      echo "{}"
      return 0
    fi
  else
    # Try to read from registry
    local registry_lib_dir
    registry_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

    if [ -f "$registry_lib_dir/registry-lib.sh" ]; then
      # shellcheck source=/dev/null
      source "$registry_lib_dir/registry-lib.sh" 2>/dev/null || {
        echo "{}"
        return 0
      }

      local entry
      entry=$(read_registry_entry "$loop_id" 2>/dev/null) || {
        echo "{}"
        return 0
      }

      state_dir=$(echo "$entry" | jq -r '.state_dir // empty' 2>/dev/null) || {
        echo "{}"
        return 0
      }
    else
      echo "{}"
      return 0
    fi
  fi

  # Read heartbeat.json
  local heartbeat_path="$state_dir/heartbeat.json"
  if [ ! -f "$heartbeat_path" ]; then
    echo "{}"
    return 0
  fi

  # Parse and return (graceful on JSON error)
  if ! jq . "$heartbeat_path" 2>/dev/null; then
    echo "{}"
    return 0
  fi
}

# set_contract_field <contract_path> <field_name> <field_value>
# Atomically set a single YAML field in a contract's frontmatter.
# If the field exists, replaces its value. If missing, inserts it before the
# closing `---` of the frontmatter. Idempotent and safe to call repeatedly.
#
# The frontmatter MUST start at line 1 with `---` and have a closing `---`.
# field_value is written verbatim; quote it yourself if needed (e.g. ISO timestamp).
#
# Atomicity: writes to mktemp in same dir then mv (defends pitfall #3).
# Best-effort: returns 0 on any I/O failure; never blocks the calling hook.
#
# Arguments:
#   $1: contract_path (must exist and be a regular file)
#   $2: field_name (e.g. "owner_session_id")
#   $3: field_value (verbatim, including quotes if string-typed)
#
# Example:
#   set_contract_field "./LOOP_CONTRACT.md" "owner_session_id" "\"abc-def-123\""
#   set_contract_field "./LOOP_CONTRACT.md" "generation" "3"
set_contract_field() {
  local contract_path="$1"
  local field="$2"
  local value="$3"

  if [ ! -f "$contract_path" ]; then
    return 0
  fi
  if [ -z "$field" ]; then
    return 0
  fi

  local contract_dir
  contract_dir=$(dirname "$contract_path") || return 0

  local tmp
  tmp=$(mktemp "${contract_path}.XXXXXX") 2>/dev/null || return 0

  # awk: walk through frontmatter (between line-1 `---` and the next `---`).
  # If field already present, replace its line. If absent, insert before closing.
  #
  # Field match uses a literal substring + boundary check instead of a regex
  # built from the field name. Pre-2026-04-29 the regex was ` ~ "^" field ":"`
  # which (a) interpreted regex metachars in `field` and (b) had no boundary
  # after the colon — so `field="a"` would also match `a:b: …`-style nested
  # YAML keys. The literal-match version is metachar-safe and demands the
  # character after the colon be whitespace or end-of-line, which is the YAML
  # key-line shape we actually want.
  awk -v field="$field" -v value="$value" '
    BEGIN { in_fm = 0; fm_done = 0; replaced = 0 }
    NR == 1 && /^---[[:space:]]*$/ { in_fm = 1; print; next }
    in_fm && /^---[[:space:]]*$/ {
      if (!replaced) {
        print field ": " value
      }
      in_fm = 0; fm_done = 1; print; next
    }
    in_fm {
      prefix = field ":"
      plen = length(prefix)
      if (substr($0, 1, plen) == prefix) {
        # Boundary: char after colon must be whitespace or end-of-line.
        rest = substr($0, plen + 1)
        if (rest == "" || rest ~ /^[[:space:]]/) {
          print field ": " value
          replaced = 1
          next
        }
      }
    }
    { print }
  ' "$contract_path" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }

  if [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    return 0
  fi

  mv "$tmp" "$contract_path" 2>/dev/null || { rm -f "$tmp"; return 0; }
  return 0
}

# set_contract_frontmatter_field_batch <contract_path> <field1> <value1> [<field2> <value2> ...]
#
# Iter-28 batched-frontmatter-rewrite-single-awk-pass:
#
# The single-field `set_contract_field` above does one awk pass per call. The
# autoloop hot path (heartbeat-tick.sh) and SessionStart path (session-bind.sh)
# both update 3-4 frontmatter fields per invocation — pre-iter-28 that meant
# 3-4 SEPARATE awk processes, each parsing the entire frontmatter and writing
# a mktemp+mv cycle. On macOS each awk cold-start is ~3-5ms; with mktemp+mv+
# parse+write the total per-update was ~8-12ms, so 4 fields ≈ 32-48ms.
#
# This batched variant takes any number of (field, value) pairs and rewrites
# the frontmatter in ONE awk pass. The awk script keeps an ordered map of
# pending fields, replaces lines as it walks the frontmatter, and inserts any
# unseen fields before the closing `---`. Same metachar-safe literal-prefix
# match as the singular `set_contract_field`. Cost: 1 awk + 1 mktemp + 1 mv,
# regardless of pair count. Savings on heartbeat-tick.sh slow path: ~25-35ms.
#
# Arguments:
#   $1: contract_path (must exist and be a regular file)
#   $2..$N: alternating field/value pairs (must be an even count of additional args)
#
# Constraints:
#   - Field names MUST NOT contain '='. (No autoloop field name does; YAML
#     key names with '=' are pathological anyway.)
#   - Values MAY contain '=' (we split on the FIRST '=' only in awk).
#   - Values are written verbatim — quote them yourself if they should be
#     YAML strings (see examples).
#
# Atomicity: single mktemp + mv (same defends as set_contract_field — pitfall #3).
# Best-effort: returns 0 on any I/O failure; never blocks the calling hook.
#
# Example (heartbeat-tick.sh slow path):
#   set_contract_frontmatter_field_batch "$CONTRACT_PATH" \
#     "last_heartbeat_us" "$NOW_US" \
#     "last_heartbeat_session_id" "\"$SESSION_ID\"" \
#     "iteration" "$NEW_ITERATION" \
#     "generation" "$REGISTRY_GENERATION"
#
# Example (session-bind.sh bind_first):
#   set_contract_frontmatter_field_batch "$CONTRACT_PATH" \
#     "owner_session_id" "\"$SESSION_ID\"" \
#     "owner_started_us" "$NOW_US" \
#     "created_in_session" "\"$SESSION_ID\""
set_contract_frontmatter_field_batch() {
  local contract_path="$1"
  shift

  if [ ! -f "$contract_path" ]; then
    return 0
  fi
  # Need at least one (field, value) pair.
  if [ $# -lt 2 ]; then
    return 0
  fi

  # Encode pairs as newline-separated "field=value" lines. Awk reads the
  # blob via ENVIRON to avoid -v escaping landmines.
  local pairs=""
  while [ $# -ge 2 ]; do
    pairs="${pairs}${1}=${2}"$'\n'
    shift 2
  done

  local tmp
  tmp=$(mktemp "${contract_path}.XXXXXX") 2>/dev/null || return 0

  AUTOLOOP_FRONTMATTER_BATCH_PAIRS="$pairs" awk '
    BEGIN {
      raw = ENVIRON["AUTOLOOP_FRONTMATTER_BATCH_PAIRS"]
      n = split(raw, lines, "\n")
      ordered_n = 0
      for (i = 1; i <= n; i++) {
        if (lines[i] == "") continue
        eq = index(lines[i], "=")
        if (eq == 0) continue
        k = substr(lines[i], 1, eq - 1)
        v = substr(lines[i], eq + 1)
        kv[k] = v
        ordered_n++
        ordered[ordered_n] = k
        seen[k] = 0
      }
    }
    NR == 1 && /^---[[:space:]]*$/ { in_fm = 1; print; next }
    in_fm && /^---[[:space:]]*$/ {
      # Reached closing ---: emit any fields we did not see in the frontmatter
      # body. Preserves caller-supplied order.
      for (i = 1; i <= ordered_n; i++) {
        k = ordered[i]
        if (!seen[k]) {
          print k ": " kv[k]
        }
      }
      in_fm = 0; print; next
    }
    in_fm {
      for (i = 1; i <= ordered_n; i++) {
        k = ordered[i]
        if (seen[k]) continue
        prefix = k ":"
        plen = length(prefix)
        if (substr($0, 1, plen) == prefix) {
          rest = substr($0, plen + 1)
          # Boundary check: char after colon must be whitespace or EOL —
          # same metachar-safe pattern as set_contract_field.
          if (rest == "" || rest ~ /^[[:space:]]/) {
            print k ": " kv[k]
            seen[k] = 1
            next
          }
        }
      }
    }
    { print }
  ' "$contract_path" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }

  if [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    return 0
  fi

  mv "$tmp" "$contract_path" 2>/dev/null || { rm -f "$tmp"; return 0; }
  return 0
}

# init_contract_frontmatter_v2 <contract_path> <loop_id> <state_dir>
# Populate the immutable birth-record fields of a v2 contract.
# Idempotent: only writes fields that are missing — never overwrites existing
# values (so contracts are not "rebirthed" by a re-run of /autoloop:start).
#
# Fields written if missing:
#   schema_version, loop_id, campaign_slug, created_at_utc, created_at_cwd,
#   created_at_git_branch, created_at_git_commit, state_dir, revision_log_path,
#   expected_cadence (default), status (default "active")
#
# created_in_session is left empty for the session-bind hook to fill on first
# SessionStart (skill subprocess does not see $CLAUDE_SESSION_ID — see
# session-bind.sh header for context).
#
# Arguments:
#   $1: contract_path
#   $2: loop_id
#   $3: state_dir
init_contract_frontmatter_v2() {
  local contract_path="$1"
  local loop_id="$2"
  local state_dir="$3"

  if [ ! -f "$contract_path" ]; then
    return 0
  fi

  # Helper: only set if not already in frontmatter (read up to closing ---)
  _set_if_missing() {
    local field="$1" value="$2"
    if ! awk '
      NR == 1 && /^---/ { in_fm = 1; next }
      in_fm && /^---/ { exit }
      in_fm && $0 ~ "^" field ":" { found = 1; exit }
      END { exit (found ? 0 : 1) }
    ' field="$field" "$contract_path" 2>/dev/null; then
      set_contract_field "$contract_path" "$field" "$value"
    fi
  }

  # schema_version: bump to 2 if missing or 1 (signals v2 fields are populated)
  local existing_schema
  existing_schema=$(awk '
    NR == 1 && /^---/ { in_fm = 1; next }
    in_fm && /^---/ { exit }
    in_fm && /^schema_version:/ { gsub(/^schema_version:[[:space:]]*/, ""); print; exit }
  ' "$contract_path" 2>/dev/null)
  if [ -z "$existing_schema" ] || [ "$existing_schema" = "1" ]; then
    set_contract_field "$contract_path" "schema_version" "2"
  fi

  _set_if_missing "loop_id" "$loop_id"

  # campaign_slug: derive from existing `name:` field if missing
  local name_value
  name_value=$(awk '
    NR == 1 && /^---/ { in_fm = 1; next }
    in_fm && /^---/ { exit }
    in_fm && /^name:/ { sub(/^name:[[:space:]]*/, ""); gsub(/^["<]|[">]$/, ""); print; exit }
  ' "$contract_path" 2>/dev/null)
  if [ -n "$name_value" ]; then
    # slugify: lowercase, replace non-alnum with -, trim leading/trailing -
    local slug
    slug=$(echo "$name_value" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]\{1,\}/-/g; s/^-//; s/-$//')
    [ -n "$slug" ] && _set_if_missing "campaign_slug" "\"$slug\""
  fi

  # created_at_utc: stamp with `date -u` if missing
  local created_at
  created_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")
  [ -n "$created_at" ] && _set_if_missing "created_at_utc" "\"$created_at\""

  # created_at_cwd: project root (the dir containing .autoloop/, NOT the contract
  # parent dir). Derived from contract path shape via derive_project_root —
  # session-bind.sh and heartbeat-tick.sh use this field to decide whether a
  # Claude session running in <root> should bind to this loop. Recording the
  # contract parent dir (a hidden subdir) was the historical bug that left
  # owner_session_id stuck at "pending-bind" for sessions opened from <root>.
  local cwd_abs
  cwd_abs=$(derive_project_root "$contract_path" 2>/dev/null || echo "")
  [ -n "$cwd_abs" ] && _set_if_missing "created_at_cwd" "\"$cwd_abs\""

  # git branch + commit (best-effort)
  local branch commit
  branch=$(git -C "$cwd_abs" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
  commit=$(git -C "$cwd_abs" rev-parse HEAD 2>/dev/null || echo "")
  [ -n "$branch" ] && _set_if_missing "created_at_git_branch" "\"$branch\""
  [ -n "$commit" ] && _set_if_missing "created_at_git_commit" "\"$commit\""

  _set_if_missing "state_dir" "\"$state_dir\""
  _set_if_missing "revision_log_path" "\"$state_dir/revision-log\""

  _set_if_missing "expected_cadence" "\"hourly\""
  _set_if_missing "status" "\"active\""

  return 0
}

# slugify <text>
# Convert arbitrary text into a kebab-case ASCII slug suitable for use in a
# directory name. Lowercases, collapses non-alphanumeric runs to single dashes,
# trims leading/trailing dashes. Outputs empty string on empty input.
#
# Example:
#   slugify "My Cool Campaign! v2" → "my-cool-campaign-v2"
slugify() {
  local input="$1"
  if [ -z "$input" ]; then
    echo ""
    return 0
  fi
  echo "$input" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -e 's/[^a-z0-9]\{1,\}/-/g' -e 's/^-//' -e 's/-$//'
}

# compute_short_hash <seed1> [seed2 ...]
# Compute a stable 6-character hex hash from one or more seed strings joined
# by ":". Used for the <short-hash> portion of .autoloop/<slug>--<short-hash>/.
# Independent of contract path (avoids the circular dependency where loop_id
# depends on path which depends on hash).
#
# Example:
#   compute_short_hash "$session_id" "$created_at_utc"  → "a1b2c3"
compute_short_hash() {
  local IFS=":"
  local joined="$*"
  echo -n "$joined" | shasum -a 256 | cut -c 1-6
}

# derive_v2_contract_path <project_cwd> <campaign_slug> <short_hash>
# Build the canonical v2 contract path under .autoloop/.
#   <project_cwd>/.autoloop/<slug>--<hash>/CONTRACT.md
derive_v2_contract_path() {
  local project_cwd="$1" slug="$2" hash="$3"
  echo "$project_cwd/.autoloop/${slug}--${hash}/CONTRACT.md"
}

# migrate_legacy_contract <project_cwd> [creator_session_id]
# Detect a legacy LOOP_CONTRACT.md at <project_cwd>/LOOP_CONTRACT.md and migrate
# it into the v2 layout: <project_cwd>/.autoloop/<slug>--<hash>/CONTRACT.md.
#
# Steps (idempotent — safe to call multiple times):
#   1. If <project_cwd>/.autoloop/ already contains a CONTRACT.md, no-op (return 0).
#   2. If no legacy contract exists, no-op (return 0).
#   3. Read campaign_slug from frontmatter (`name:` slugified). Fail if empty.
#   4. Compute short_hash from (creator_session_id, created_at_utc, legacy_loop_id).
#   5. Build new dir: <project_cwd>/.autoloop/<slug>--<hash>/
#   6. Move LOOP_CONTRACT.md → <new-dir>/CONTRACT.md (git mv if tracked).
#   7. Move <git-toplevel>/.loop-state/<old-loop-id>/ → <new-dir>/state/ if present.
#   8. Recompute new loop_id from the new contract path. Stamp it into frontmatter.
#   9. Add new registry entry with migrated_from = old_loop_id, project_cwd set.
#  10. Mark old registry entry as status="migrated", migrated_to=<new-loop-id>.
#  11. Append .autoloop/ to <project_cwd>/.gitignore (idempotent).
#
# On stdout, prints two lines on success:
#   migrated_to_loop_id: <new-loop-id>
#   migrated_to_path: <absolute-new-contract-path>
# Or "noop" if nothing to migrate.
#
# Arguments:
#   $1: project_cwd (must exist; must be a directory)
#   $2 (optional): creator_session_id for short_hash seeding (defaults to $$)
migrate_legacy_contract() {
  local project_cwd="$1"
  local session_seed="${2:-$$-$(date +%s)}"

  if [ ! -d "$project_cwd" ]; then
    echo "ERROR: migrate_legacy_contract: project_cwd '$project_cwd' is not a directory" >&2
    return 1
  fi

  project_cwd=$(cd "$project_cwd" && pwd -P)

  # Step 1: check for existing v2 contract — if present, nothing to do.
  # Use `find` (not `compgen -G` or `ls`) so this is portable across bash and
  # zsh: `compgen -G` returns 0 on no-match in zsh (opposite of bash), and a
  # raw glob triggers zsh's nomatch error. `find` returns empty + exit 0
  # consistently when nothing matches.
  local _v2_check
  _v2_check=$(find "$project_cwd/.autoloop" -mindepth 2 -maxdepth 2 -name CONTRACT.md 2>/dev/null \
    | grep -E '/.+--[0-9a-f]{6}/CONTRACT\.md$' \
    | head -1)
  if [ -n "$_v2_check" ]; then
    echo "noop"
    return 0
  fi

  # Step 2: check for legacy contract.
  local legacy="$project_cwd/LOOP_CONTRACT.md"
  if [ ! -f "$legacy" ]; then
    echo "noop"
    return 0
  fi

  # Step 3: read campaign_slug.
  local name_value
  name_value=$(awk '
    NR == 1 && /^---/ { in_fm = 1; next }
    in_fm && /^---/ { exit }
    in_fm && /^name:/ { sub(/^name:[[:space:]]*/, ""); gsub(/^["<]|[">]$/, ""); print; exit }
  ' "$legacy" 2>/dev/null)
  local slug
  slug=$(slugify "$name_value")
  if [ -z "$slug" ]; then
    echo "ERROR: migrate_legacy_contract: cannot derive campaign_slug — legacy contract has empty 'name:' field" >&2
    return 1
  fi

  # Step 4: compute short_hash.
  local legacy_created_at
  legacy_created_at=$(awk '
    NR == 1 && /^---/ { in_fm = 1; next }
    in_fm && /^---/ { exit }
    in_fm && /^created_at_utc:/ { sub(/^created_at_utc:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit }
  ' "$legacy" 2>/dev/null)
  local legacy_loop_id
  legacy_loop_id=$(awk '
    NR == 1 && /^---/ { in_fm = 1; next }
    in_fm && /^---/ { exit }
    in_fm && /^loop_id:/ { sub(/^loop_id:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit }
  ' "$legacy" 2>/dev/null)
  local short_hash
  short_hash=$(compute_short_hash "$session_seed" "${legacy_created_at:-no-created-at}" "${legacy_loop_id:-no-loop-id}")

  # Step 5: build new dir.
  local new_dir="$project_cwd/.autoloop/${slug}--${short_hash}"
  if [ -e "$new_dir" ]; then
    echo "ERROR: migrate_legacy_contract: target dir already exists: $new_dir" >&2
    return 1
  fi
  mkdir -p "$new_dir" || {
    echo "ERROR: migrate_legacy_contract: failed to create $new_dir" >&2
    return 1
  }
  local new_contract="$new_dir/CONTRACT.md"
  local new_state="$new_dir/state"

  # Step 6: move contract (prefer git mv if tracked).
  local moved="no"
  if git -C "$project_cwd" rev-parse --git-dir >/dev/null 2>&1; then
    if git -C "$project_cwd" ls-files --error-unmatch "LOOP_CONTRACT.md" >/dev/null 2>&1; then
      if git -C "$project_cwd" mv "LOOP_CONTRACT.md" "${new_dir#"$project_cwd"/}/CONTRACT.md" 2>/dev/null; then
        moved="yes"
      fi
    fi
  fi
  if [ "$moved" = "no" ]; then
    mv "$legacy" "$new_contract" || {
      echo "ERROR: migrate_legacy_contract: failed to move contract" >&2
      return 1
    }
  fi

  # Step 7: move legacy state dir if present.
  if [ -n "$legacy_loop_id" ]; then
    local legacy_state=""
    local repo_root
    if repo_root=$(git -C "$project_cwd" rev-parse --show-toplevel 2>/dev/null); then
      [ -d "$repo_root/.loop-state/$legacy_loop_id" ] && legacy_state="$repo_root/.loop-state/$legacy_loop_id"
    fi
    if [ -z "$legacy_state" ] && [ -d "$project_cwd/.loop-state/$legacy_loop_id" ]; then
      legacy_state="$project_cwd/.loop-state/$legacy_loop_id"
    fi
    if [ -n "$legacy_state" ] && [ -d "$legacy_state" ]; then
      mv "$legacy_state" "$new_state" 2>/dev/null || true
    fi
  fi
  mkdir -p "$new_state/revision-log"

  # Step 8: recompute new loop_id from new path; stamp into frontmatter.
  local registry_lib_dir
  registry_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$registry_lib_dir/registry-lib.sh" ]; then
    # shellcheck source=/dev/null
    source "$registry_lib_dir/registry-lib.sh" 2>/dev/null || true
  fi
  local new_loop_id
  new_loop_id=$(derive_loop_id "$new_contract") || {
    echo "ERROR: migrate_legacy_contract: cannot derive new loop_id" >&2
    return 1
  }
  set_contract_field "$new_contract" "loop_id" "$new_loop_id"
  set_contract_field "$new_contract" "campaign_slug" "\"$slug\""
  set_contract_field "$new_contract" "schema_version" "2"
  set_contract_field "$new_contract" "state_dir" "\"$new_state\""
  set_contract_field "$new_contract" "revision_log_path" "\"$new_state/revision-log\""
  # Stamp creation provenance only if missing (preserve real birth time).
  init_contract_frontmatter_v2 "$new_contract" "$new_loop_id" "$new_state"

  # Step 9 + 10: registry updates (best-effort; success path adds new entry +
  # marks old as migrated; on failure we still print the migration info so the
  # caller can see what happened).
  if command -v register_loop >/dev/null 2>&1; then
    local entry_json
    entry_json=$(jq -n \
      --arg loop_id "$new_loop_id" \
      --arg contract_path "$new_contract" \
      --arg state_dir "$new_state" \
      --arg created_at_cwd "$project_cwd" \
      --arg campaign_slug "$slug" \
      --arg short_hash "$short_hash" \
      --arg migrated_from "${legacy_loop_id:-}" \
      --arg generation "0" \
      '{loop_id: $loop_id, contract_path: $contract_path, state_dir: $state_dir,
        created_at_cwd: $created_at_cwd, campaign_slug: $campaign_slug,
        short_hash: $short_hash, migrated_from: $migrated_from,
        generation: $generation}')
    register_loop "$entry_json" 2>/dev/null || true
  fi
  if [ -n "$legacy_loop_id" ] && command -v update_loop_field >/dev/null 2>&1; then
    update_loop_field "$legacy_loop_id" ".status" "\"migrated\"" 2>/dev/null || true
    update_loop_field "$legacy_loop_id" ".migrated_to" "\"$new_loop_id\"" 2>/dev/null || true
  fi

  # Step 11: .gitignore
  local gi="$project_cwd/.gitignore"
  [ ! -f "$gi" ] && touch "$gi"
  if ! grep -q '^\.autoloop/$' "$gi" 2>/dev/null; then
    echo ".autoloop/" >> "$gi"
  fi

  echo "migrated_to_loop_id: $new_loop_id"
  echo "migrated_to_path: $new_contract"
  return 0
}

# cleanup_state_dir <state_dir> [--keep-forensics]
# PROCESS-STORM-OK (bash function definition, not a fork bomb)
# Archive a loop's state dir to a tarball next to it, then remove the dir.
# Used by /autoloop:stop AFTER unregister_loop has run; without this, every
# stop accumulates a stale state dir under .autoloop/ that never gets pruned
# (root cause of orphan accumulation surfaced in Wave 1's audit).
#
# Tarball location: <state_dir>/../<basename(state_dir)>-archive-<ts>.tar.gz
#   — sits next to (not inside) the dir, so removing the dir doesn't trash it.
#
# Idempotent: missing state_dir returns 0 with a notice. Tarball failure is
# recoverable (we still rm -rf the dir; archive is best-effort forensics).
#
# Arguments:
#   $1 (state_dir):         absolute path to the loop's state directory.
#                           Callers already have this from state_dir_path().
#   $2 (optional flag):     --keep-forensics → archive but DO NOT rm the dir
#
# Exit code:
#   0 on success or no-op
#   1 only on rm failure
cleanup_state_dir() {
  local state_dir="${1:-}"
  local keep_forensics=false
  if [ "${2:-}" = "--keep-forensics" ]; then
    keep_forensics=true
  fi

  # Strip trailing slashes for clean basename/dirname computation.
  state_dir="${state_dir%/}"

  if [ -z "$state_dir" ] || [ ! -d "$state_dir" ]; then
    echo "cleanup_state_dir: no state_dir to clean (path empty or already gone)"
    return 0
  fi

  # Resolve symlinks BEFORE the $HOME safety check. Without this, an
  # attacker (or accidental misconfiguration) could place a symlink at
  # ~/.autoloop/<slug>--<hash> pointing to /etc or /var/tmp and bypass
  # the case-glob safety guard. The case-match operates on the literal
  # string, so a symlink under $HOME passes the check, then `rm -rf` and
  # `tar -C` follow the link to operate on the target outside $HOME.
  # By collapsing symlinks first we ensure the safety check sees the
  # actual destination.
  local state_dir_real
  state_dir_real=$(cd "$state_dir" 2>/dev/null && pwd -P) || state_dir_real=""
  if [ -z "$state_dir_real" ]; then
    echo "cleanup_state_dir: cannot resolve realpath of '$state_dir'; refusing to act"
    return 0
  fi
  state_dir="$state_dir_real"

  # Refuse to operate outside the user's home — accidental absolute path bugs
  # could otherwise rm -rf the wrong tree. The loop state dirs always live
  # under $HOME/.claude/loops/ or under a project's .autoloop/ in $HOME.
  # Resolve $HOME's own realpath too — on macOS /var is a symlink to
  # /private/var, so $HOME from env may not match the realpath'd state_dir
  # prefix character-for-character. Compare against both forms.
  local home_real
  home_real=$(cd "$HOME" 2>/dev/null && pwd -P) || home_real="$HOME"
  case "$state_dir" in
    "$HOME"/*) ;;
    "$home_real"/*) ;;
    *)
      echo "ERROR: cleanup_state_dir: refusing to operate on '$state_dir' (resolved path not under \$HOME)" >&2
      return 1
      ;;
  esac

  # Build archive path. Place tarball alongside the state dir (in its parent),
  # not inside it — otherwise the tarball is part of what we then delete.
  # Timestamp uses second-resolution; add a 4-hex random suffix so two
  # concurrent /autoloop:stop calls within the same second don't clobber each
  # other's tarballs. (Adversarial-audit finding W4-#5.)
  local parent base ts rnd archive_path
  parent=$(dirname "$state_dir")
  base=$(basename "$state_dir")
  ts=$(date -u +"%Y%m%dT%H%M%SZ")
  rnd=$(LC_ALL=C od -An -tx1 -N2 /dev/urandom 2>/dev/null | tr -d ' \n' | head -c 4)
  [ -z "$rnd" ] && rnd="0000"
  archive_path="$parent/${base}-archive-${ts}-${rnd}.tar.gz"

  # Best-effort tarball — failure here doesn't block the cleanup.
  if ! tar -czf "$archive_path" -C "$parent" "$base" 2>/dev/null; then
    echo "WARNING: cleanup_state_dir: tarball creation failed at $archive_path; proceeding with rm" >&2
  else
    echo "cleanup_state_dir: archived state_dir → $archive_path"
  fi

  if [ "$keep_forensics" = true ]; then
    echo "cleanup_state_dir: --keep-forensics set; leaving $state_dir in place"
    return 0
  fi

  if rm -rf "$state_dir" 2>/dev/null; then
    echo "cleanup_state_dir: removed $state_dir"
  else
    echo "WARNING: cleanup_state_dir: failed to remove $state_dir" >&2
    return 1
  fi
  return 0
}

# format_loop_display_name <loop_id> [registry_path]
# PROCESS-STORM-OK (bash function definition, not a fork bomb)
# Returns the human-readable display name for a loop, prefixed with `AL-`.
#
# Naming rules (in priority order):
#   1. v2 contract with both campaign_slug and short_hash present:
#      → AL-<slug>--<hash>          (e.g. AL-odb-research--a1b2c3)
#      Matches the on-disk .autoloop/ directory layout.
#
#   2. v2 contract with only campaign_slug:
#      → AL-<slug>                  (e.g. AL-flaky-ci-watcher)
#
#   3. legacy / pre-v2 / unknown loop_id:
#      → AL-loop-<loop_id_first6>   (e.g. AL-loop-3555bb)
#
# Why this format exists: the bare 12-hex loop_id (e.g. "3555bbe1f0fb") is
# a deterministic primary key but carries zero meaning when surfaced in
# /autoloop:reclaim, /autoloop:muster, tinker output, etc. The user's mental
# model is "the ODB research campaign" not "the c46e8ee3 hex string". This
# function is the single source of truth for human-readable identifiers,
# always paired with the loop_id in parens for disambiguation.
#
# Use:
#   echo "$(format_loop_display_name 3555bbe1f0fb) (3555bbe1f0fb)"
#   → AL-odb-research--a1b2c3 (3555bbe1f0fb)
#
# Arguments:
#   $1: loop_id (12 hex chars)
#   $2 (optional): registry_path override (for testing)
#
# Output:
#   Single line on stdout, never empty unless loop_id format is invalid.
#
# Exit code:
#   0 on success
#   1 if loop_id format is invalid (no output)
format_loop_display_name() {
  local loop_id="$1"
  local registry_path="${2:-$HOME/.claude/loops/registry.json}"

  if ! [[ "$loop_id" =~ ^[0-9a-f]{12}$ ]]; then
    return 1
  fi

  if [ ! -f "$registry_path" ]; then
    echo "AL-loop-${loop_id:0:6}"
    return 0
  fi

  # Look up campaign_slug + short_hash from the registry. Both fields are
  # optional in legacy contracts, so we tolerate empty values.
  local slug short_hash
  slug=$(jq -r --arg id "$loop_id" \
    '.loops[] | select(.loop_id == $id) | .campaign_slug // ""' \
    "$registry_path" 2>/dev/null | head -1)
  short_hash=$(jq -r --arg id "$loop_id" \
    '.loops[] | select(.loop_id == $id) | .short_hash // ""' \
    "$registry_path" 2>/dev/null | head -1)

  if [ -n "$slug" ] && [ -n "$short_hash" ]; then
    echo "AL-${slug}--${short_hash}"
  elif [ -n "$slug" ]; then
    echo "AL-${slug}"
  else
    echo "AL-loop-${loop_id:0:6}"
  fi
  return 0
}

# Export functions for sourcing by other scripts
export -f now_us
export -f state_dir_path
export -f derive_project_root
export -f init_state_dir
export -f write_heartbeat
export -f read_heartbeat
export -f set_contract_field
export -f set_contract_frontmatter_field_batch
export -f init_contract_frontmatter_v2
export -f slugify
export -f compute_short_hash
export -f derive_v2_contract_path
export -f cleanup_state_dir
export -f format_loop_display_name
export -f migrate_legacy_contract
