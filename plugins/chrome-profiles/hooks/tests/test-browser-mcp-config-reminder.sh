#!/usr/bin/env bash
# Regression test for hooks/browser-mcp-config-reminder.sh. Run: bash plugins/chrome-profiles/hooks/tests/test-browser-mcp-config-reminder.sh
set -euo pipefail
H="$(cd "$(dirname "$0")/.." && pwd)/browser-mcp-config-reminder.sh"
S="selftest-$$"; fail=0
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT   # everything the test writes lives here and goes with it
export HOME="$T/home"                                  # belt and braces: no default path can reach the real home
export BROWSER_MCP_REMINDER_STATE_DIR="$T/state"       # the hook's state folder (markers, opt-in trace)
mkdir -p "$HOME" "$BROWSER_MCP_REMINDER_STATE_DIR"
unset BROWSER_MCP_REMINDER_TRACE                       # the trace is opt-in; a caller's setting must not leak in
export BROWSER_MCP_REMINDER_STOP_PID=$$   # the hook never looks above this test, whatever launched it
run() { local out; out="$(printf '%s' "$2" | bash "$H" "$1")"; printf '%s' "$out"; }
expect() { # expect <name> <want: speak|quiet> <out>
  local got=quiet; [ -n "$3" ] && got=speak
  if [ "$got" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (want $2, got $got)"; fail=1; fi
}
# JSON is built by jq inside functions: bash 3.2 (stock macOS /bin/bash) brace-expands "{a,b}" inside $( "…" ),
# which mangled the hand-written JSON and made the prompt cases fail on every stock Mac (2026-10-27).
pre() { run pretool "$(jq -cn --arg s "$S-$1" --arg c "$2" '{session_id:$s, tool_input:{command:$c}}')"; }
pr()  { run prompt  "$(jq -cn --arg s "$S$1" --arg p "$2" '{session_id:$s, prompt:$p}')"; }

expect "prompt: browser request speaks"   speak "$(pr "" 'use your browser ability on the Chrome profile')"
expect "prompt: once per session"         quiet "$(pr "" 'browser again')"
expect "prompt: unrelated stays quiet"    quiet "$(pr -b 'fix the typo in README')"
expect "pretool: CDP attach speaks"       speak "$(pre c 'node x.mjs # connectOverCDP')"
expect "pretool: other Bash quiet"        quiet "$(pre d 'ls -la')"
expect "pretool: rg mentioning CDP quiet" quiet "$(pre e "rg -l -e 'connect_over_cdp|connectOverCDP' plugins")"
expect "pretool: git grep quiet"          quiet "$(pre f 'git grep -n remote-debugging-port')"
expect "pretool: npx autoConnect speaks"  speak "$(pre g 'npx -y chrome-devtools-mcp@latest --autoConnect')"
expect "pretool: leading spaces + path"   speak "$(pre h '  /usr/bin/env python3 -c "connect_over_cdp"')"
j="$(pre i 'cat DevToolsActivePort')"
if jq -e '.hookSpecificOutput.hookEventName=="PreToolUse" and (.hookSpecificOutput.additionalContext|test("mcp-drive.ts"))' <<<"$j" >/dev/null; then echo "ok   pretool: valid JSON naming mcp-drive.ts"; else echo "FAIL pretool JSON"; fail=1; fi
if grep -q "small JSON-RPC client" "$H"; then echo "FAIL hook still tells agents to hand-write a client"; fail=1; else echo "ok   no hand-written client advice"; fi
# A parent shell whose -c text merely mentions "claude --mcp-config ~/.claude/mcp-browser.json" must not silence it:
zj="$(jq -cn --arg s "$S-z" '{session_id:$s, prompt:"open chrome"}')"
expect "prompt: mention in parent shell ignored" speak "$(bash -c 'printf "%s" "$1" | bash "$2" prompt # claude --mcp-config ~/.claude/mcp-browser.json' _ "$zj" "$H")"

# --- state folder hygiene -----------------------------------------------------------------------------------------
D="$BROWSER_MCP_REMINDER_STATE_DIR"
check() { local name=$1; shift; if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fail=1; fi; }
# shellcheck disable=SC2329  # invoked through check "$@"
absent()  { [ ! -e "$1" ]; }
# shellcheck disable=SC2329  # invoked through check "$@"
present() { [ -e "$1" ]; }
# shellcheck disable=SC2329  # invoked through check "$@"
one_trace_line() { [ -f "$D/trace.log" ] && [ "$(wc -l <"$D/trace.log" | tr -d ' ')" -eq 1 ] && grep -q "mode=prompt session=$S-t" "$D/trace.log"; }
check "trace off by default"            absent "$D/trace.log"
BROWSER_MCP_REMINDER_TRACE=1 pr -t 'fix the typo' >/dev/null
check "trace on with the env var"       one_trace_line
# Prune fixture: old = 2020, i.e. far beyond 7 days. Only top-level *.prompt / *.pretool files may go.
old=202001010000
mkdir -p "$D/sub"
for f in old-a.prompt old-b.pretool trace.log notes.txt sub/old-c.prompt; do touch -t "$old" "$D/$f"; done
touch "$D/fresh.prompt"; touch -t "$old" "$T/outside.prompt"
mkdir "$D/olddir.prompt"; touch -t "$old" "$D/olddir.prompt"
gone="old-a.prompt old-b.pretool"; kept="fresh.prompt trace.log notes.txt sub/old-c.prompt olddir.prompt ../outside.prompt"
pre p 'ls' >/dev/null   # pretool never prunes
for f in $gone; do check "pretool leaves $f" present "$D/$f"; done
echo "     preview (would prune): $(cd "$D" && find . -mindepth 1 -maxdepth 1 -type f \( -name '*.prompt' -o -name '*.pretool' \) -mtime +7 | sort | tr '\n' ' ')"
pr -p 'fix the typo' >/dev/null   # prompt mode prunes, whether or not it speaks
for f in $gone; do check "pruned  $f" absent "$D/$f"; done
for f in $kept; do check "kept    $f" present "$D/$f"; done
exit "$fail"
