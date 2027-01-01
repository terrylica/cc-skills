#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2088  # the samples are text: nothing in them may expand here
# Both-directions proof for gmail-draft-guard. Run through gmail-draft-guard.test.ts, because the probe strings
# in this script do not trip the guard that is invoking it.
G="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gmail-draft-guard.sh"
export GMAIL_DRAFT_TEST_GATE_SKIP=1
fail=0

probe() {
  local want="$1" desc="$2" cmd="$3" rc got
  printf '%s' "$(python3 -c 'import json,sys; print(json.dumps({"tool_input":{"command":sys.argv[1]}}))' "$cmd")" | bash "$G" >/dev/null 2>&1
  rc=$?
  got="ALLOW"; [ "$rc" -ne 0 ] && got="BLOCK"
  if [ "$got" = "$want" ]; then printf '  ok   %-5s %s\n' "$got" "$desc"
  else printf '  FAIL expected %s got %s — %s\n' "$want" "$got" "$desc"; fail=1; fi
}

CANON_ABS="$HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts"
STALE='~/work/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts'
DRAFTS='https://gmail.googleapis.com/gmail/v1/users/me/drafts'

echo "MUST ALLOW — the canonical builder, however it is spelled"
probe ALLOW 'canonical via ~'      "bun ~/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts --account a"
probe ALLOW 'canonical via $HOME'  'bun $HOME/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts --account a'
probe ALLOW 'canonical absolute'   "bun $CANON_ABS --account a"

echo "MUST ALLOW — reads and unrelated work"
probe ALLOW 'read-only GET'            "curl -s $DRAFTS/r1?format=full"
probe ALLOW 'GET whose prose says PUT' "echo 'after the failed PUT?' && curl -s $DRAFTS/r1?format=metadata"
probe ALLOW 'unrelated command'        'git status && echo POST'

echo "MUST BLOCK — the wrong copy of the right tool"
probe BLOCK 'stale source checkout' "bun $STALE --account a --body b.md"

echo "MUST BLOCK — ad-hoc writes, in every spelling that used to slip through"
probe BLOCK 'uppercase -X POST'      "curl -X POST $DRAFTS"
probe BLOCK 'lowercase -X put'       "curl -X put $DRAFTS/r1"
probe BLOCK '-XPATCH, no space'      "curl -XPATCH $DRAFTS/r1"
probe BLOCK '--request delete'       "curl --request delete $DRAFTS/r1"
probe BLOCK 'implicit POST via -d'   "curl -d '{}' $DRAFTS"
probe BLOCK 'implicit via --data-binary' "curl --data-binary @m.json $DRAFTS"
probe BLOCK 'python inline method'   "python3 -c 'requests.request(method=\"POST\", url=\"$DRAFTS\")'"

echo "MUST ALLOW — working ON the builder is not staging a draft"
# Blocking these made plugin development itself require the escape hatch on every command, which is
# how a hatch stops meaning anything. The builder's own required flags are the discriminator.
probe ALLOW 'bun test the builder suite' "bun test $HOME/work/cc-skills/plugins/gmail-commander/scripts/gmail-draft.test.ts"
probe ALLOW 'bun build the builder'      "bun build $HOME/work/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts --target=bun"
probe ALLOW 'grep the builder'           "grep -n linkify $HOME/work/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts"
probe ALLOW 'read the builder'           "cat $HOME/work/cc-skills/plugins/gmail-commander/scripts/gmail-draft.ts"

echo "MUST BLOCK — LAYER 5: the write lives INSIDE the script (command line names nothing)"
# Regression cover for 2026-08-07: `bun <script>.ts` and `bash /tmp/<script>.sh` both staged client
# drafts with hard-wrapped bodies while every command-string layer reported ALLOW.
FIX="$(mktemp -d)"
trap 'rm -rf "$FIX"' EXIT

# The script's name and one of its options anywhere in one call are enough. A narrower rule was tried on 2026-12-30 and
# let several of these runs through, so they stand here as a warning. Text that names both is refused too.
REPO='plugins/gmail-commander/scripts/gmail-draft.ts'
CACHE='~/.claude/plugins/cache/cc-skills/gmail-commander/36.0.0/scripts/gmail-draft.ts'
NL=$'\n'
echo "MUST BLOCK — a run of another copy, however it is written"
probe BLOCK 'versioned install'              "bun $CACHE --account a --body b.md"
probe BLOCK 'bun run, other options first'   "bun run $REPO --to x@example.com --reply-to 1 --body b.md"
probe BLOCK 'node, option with ='            "node $REPO --account=a"
probe BLOCK 'wrappers in front'              "env -u HTTPS_PROXY timeout --foreground 60 bun $REPO --account a"
probe BLOCK 'after a cd'                     'cd plugins/gmail-commander; bun scripts/gmail-draft.ts --account a'
probe BLOCK 'folder in a variable'           'D=~/x; bun "$D/scripts/gmail-draft.ts" --account a'
probe BLOCK 'folder from a program'          'bun "$(cc-plugin-root gmail-commander)/scripts/gmail-draft.ts" --account a'
probe BLOCK 'options on continued lines'     "bun $REPO \\${NL}  --to x@example.com \\${NL}  --account a"
probe BLOCK 'separators inside quotes'       "bun $REPO --subject 'one; two | three & four' --account a"
probe BLOCK 'separators in double quotes'    "bun $REPO --subject \"it's \\\"one\\\"; two\" --account a"
probe BLOCK 'line break inside quotes'       "bun $REPO --subject 'one${NL}two' --account a"
probe BLOCK 'substitution before the option' "bun $REPO --subject \$(cat s.txt; true) --account a"
probe BLOCK 'redirection before the option'  "bun $REPO 2>&1 --account a"
probe BLOCK 'inside bash -c'                 "bash -c 'bun $REPO --account a'"
probe BLOCK 'inside a heredoc for bash'      "bash <<'E'${NL}bun $REPO --account a${NL}E"
probe BLOCK 'the second mention is the run'  "head -3 $REPO; bun $REPO --account a"

echo "MUST BLOCK — the script or its options come through a variable or another program"
probe BLOCK 'script in a variable'           "T=$REPO; bun \"\$T\" --account a"
probe BLOCK 'exported, from a program'       'export T="$(cc-plugin-root gmail-commander)/scripts/gmail-draft.ts"; bun $T --body b.md'
probe BLOCK 'whole call in an array'         "c=(bun $REPO); \"\${c[@]}\" --account a"
probe BLOCK 'array over several lines'       "c=(${NL}bun${NL}$REPO${NL}); \"\${c[@]}\" --account a"
probe BLOCK 'loop variable'                  "for t in $REPO; do bun \$t --account a; done"
probe BLOCK 'options in an array'            "o=(--account a --body b.md); bun $REPO \"\${o[@]}\""
probe BLOCK 'function that passes them on'   "d() { bun $REPO \"\$@\"; }; d --account a"
probe BLOCK 'through xargs'                  "ls $REPO | xargs -I{} bun {} --account a"
probe BLOCK 'a copy that is then run'        "cp $REPO /tmp/d.ts; bun /tmp/d.ts --account a"
probe BLOCK 'found by a substitution'        "bun \$(ls -t */scripts/gmail-draft.ts | head -1) --account a"
probe BLOCK 'found by backticks'             "bun \`ls $REPO\` --account a"
probe BLOCK 'found by find'                  "find . -path '*/scripts/gmail-draft.ts' -exec bun {} --account a \\;"
probe BLOCK 'piped into bun'                 "cat $REPO | bun - --account a"
probe BLOCK 'options from a substitution'    "bun $REPO \$(cat opts); other-tool --body x"
probe BLOCK 'argument list in a program'    "python3 -c 'run([\"bun\", \"$REPO\", \"--subject\", \"a --body b\"])'"

probe BLOCK 'redirection right after it'     "bun $REPO</dev/null --account a"
probe BLOCK 'output right after it'          "bun $REPO>out.json --account a"
probe BLOCK 'positional word of a shell'     "bash -c 'bun \"\$0\" --account a' $REPO"
probe BLOCK 'positional word through set'    "set -- $REPO; bun \"\$1\" --account a"
probe BLOCK 'through read'                   "read -r t <<< $REPO; bun \"\$t\" --account a"
probe BLOCK 'loop over two lines'            "for t in \\${NL}  $REPO; do${NL}  bun \"\$t\" --account a${NL}done"
probe BLOCK 'link over two lines'            "ln -s \\${NL}  $REPO \\${NL}  /tmp/d.ts; bun /tmp/d.ts --account a"

echo "MUST BLOCK — text that names both, for the same reason"
probe BLOCK 'read it, then another command'  "sed -n 1,20p $REPO; other-tool --body x"

echo "MUST BLOCK — a mention does not cover a write in the same call"
probe BLOCK 'read it, then POST by hand'     "head -3 $REPO; other-tool --body x; curl -X POST $DRAFTS -d @m.json"

echo "LAYER 5 again: files that write, and files that do not"

cat >"$FIX/mailer.ts" <<'EOF'
const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
  method: "POST", body: JSON.stringify({ message: { raw } }),
});
EOF
cat >"$FIX/mailer.py" <<'EOF'
req = urllib.request.Request("https://gmail.googleapis.com/gmail/v1/users/me/drafts", method="POST")
EOF
cat >"$FIX/mailer.sh" <<'EOF'
curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/drafts -d @msg.json
EOF
chmod +x "$FIX/mailer.sh"

probe BLOCK 'bun <script>.ts that POSTs'      "bun $FIX/mailer.ts --execute"
probe BLOCK 'python3 <script>.py that POSTs'  "python3 $FIX/mailer.py"
probe BLOCK 'bash <script>.sh that POSTs'     "bash $FIX/mailer.sh"
probe BLOCK 'uv run python <script>.py'       "uv run --python 3.14 python $FIX/mailer.py"
probe BLOCK 'compound: cd then bun <script>'  "cd /tmp && bun $FIX/mailer.ts"

echo "MUST ALLOW — LAYER 5 must not block reading, testing, or read-only mailers"
cat >"$FIX/reader.ts" <<'EOF'
const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=100");
EOF
cat >"$FIX/unrelated.ts" <<'EOF'
console.log("no mail here"); const method = "POST";
EOF
probe ALLOW 'cat the offending script'    "cat $FIX/mailer.ts"
probe ALLOW 'grep the offending script'   "grep -n drafts $FIX/mailer.ts"
probe ALLOW 'bun test near a mailer'      "bun test $FIX/mailer.ts"
probe ALLOW 'bun build a mailer'          "bun build $FIX/mailer.ts --target=bun"
probe ALLOW 'script that only GETs'       "bun $FIX/reader.ts"
probe ALLOW 'script with POST but no API' "bun $FIX/unrelated.ts"
probe ALLOW 'script path that does not exist' "bun $FIX/nope.ts"

exit "$fail"
