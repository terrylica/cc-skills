#!/usr/bin/env bash
# Resolve a Pushover secret field from the self-custody `vault`, then 1Password (`op`),
# then the macOS Keychain. Self-custody is tried FIRST on purpose: it is operator-controlled
# and offline, and a store that is not reachable cannot be silently switched off by someone
# else's sweep. (2026-09-02: the 1Password leg had been dead for two weeks because the config
# keys were renamed to PUSHOVER_OP_*_DISABLED — a disabled config key is indistinguishable
# from a missing secret, so the resolver reported "not found" for a value that was right there.)
#
# GENERIC + fork-friendly: per-user config (which vault / which item) comes from env
# vars, optionally sourced from a PRIVATE config file under ~/.claude. This public
# script contains NO operator specifics — fork users point it at THEIR OWN 1Password
# item. See pushover-commander.local.env.example + references/private-config-setup.md.
#
# Logical fields → 1Password labels: the two login fields are ALIASED so this works
# with a standard 1Password "Login" item (username/password) OR custom-labelled
# fields, with a macOS Keychain fallback for each candidate:
#   login_email    -> login_email | username | email
#   login_password -> login_password | password
#   (user_key, device, api_token_main, api_token_test and any api_token_<name> resolve by their own label)
#
# Config (set as env vars, or in the private config file below):
#   PUSHOVER_VAULT_SCOPE                self-custody `vault` scope name (default: pushover-dashboard)
#   PUSHOVER_VAULT_LOGIN_SCOPE          scope for login_email/login_password only (default: PUSHOVER_VAULT_SCOPE);
#                                       lets the dashboard login sit in a stricter scope than the user key and
#                                       app tokens, so routine sends never read the login's scope
#   PUSHOVER_OP_VAULT                   your 1Password vault name
#   PUSHOVER_OP_ITEM                    1Password item name/id holding the fields
#   PUSHOVER_KEYCHAIN_SERVICE           macOS Keychain service for fallback (default: pushover-commander)
#   OP_SA_TOKEN_CMD                     command whose stdout is an op Service Account token
#                                       (e.g. 'vault get op-service-account token'); see op_sa_token.sh
#   PUSHOVER_OP_SA_TOKEN_FILE           file with an op Service Account token (no default; or OP_SA_TOKEN_FILE)
#   PUSHOVER_COMMANDER_PRIVATE_CONFIG   path to the private env file
#                                       (default: ~/.claude/pushover-commander.private/pushover-commander.local.env)
#
# Usage: resolve_pushover_secret.sh <field>
#   field in: api_token_main api_token_test api_token_<name> user_key device login_email login_password
set -euo pipefail
field="${1:?usage: resolve_pushover_secret.sh <field>}"

# Source the private config first (if present) so PUSHOVER_OP_* become available.
PRIVATE_CONFIG="${PUSHOVER_COMMANDER_PRIVATE_CONFIG:-$HOME/.claude/pushover-commander.private/pushover-commander.local.env}"
if [ -f "$PRIVATE_CONFIG" ]; then
  # shellcheck disable=SC1090
  . "$PRIVATE_CONFIG"
fi

VAULT="${PUSHOVER_OP_VAULT:-}"
ITEM="${PUSHOVER_OP_ITEM:-}"
SVC="${PUSHOVER_KEYCHAIN_SERVICE:-pushover-commander}"

# Service-account token ladder (env token -> OP_SA_TOKEN_CMD -> an explicitly named file).
# shellcheck source-path=SCRIPTDIR source=op_sa_token.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/op_sa_token.sh"

# Self-custody vault scope, tried FIRST (see scs_read below). Self-custody is the preferred store;
# 1Password is last resort and company-visible.
SCS_SCOPE="${PUSHOVER_VAULT_SCOPE:-pushover-dashboard}"
SCS_LOGIN_SCOPE="${PUSHOVER_VAULT_LOGIN_SCOPE:-$SCS_SCOPE}"
case "$field" in login_email|login_password) SCS_SCOPE="$SCS_LOGIN_SCOPE" ;; esac

# The paths the scope holds, read once per run from `vault list`, which prints scope and path
# NAMES only and decrypts nothing. `vault get` is then asked only for a path the scope has.
# Asking it for one the scope lacks still runs sops, which exits non-zero, and the vault records
# that as a failed decrypt. Measured 2026-12-26: a send asks for its app token, the user key and the
# device; a scope holding only the user key turned every send into one success and two failed
# decrypts, thousands a month, which buried any real failure in the vault's decrypt log.
# If `vault list` itself fails, the paths are unknown and every label is tried as before, so a
# listing problem can cost a failed decrypt but never a secret the scope does hold.
SCS_PATHS=""
scs_paths_state="no vault"   # no vault | known | unknown
scs_load_paths() {
  command -v vault >/dev/null 2>&1 || return 0
  local listing="" rc=0
  listing="$(vault list 2>/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    scs_paths_state="unknown"
    return 0
  fi
  # Listing format: a "[scope]  purpose" header, then one "  dot.path" line per secret path.
  SCS_PATHS="$(awk -v want="[${SCS_SCOPE}]" '
    /^\[/ { inside = ($1 == want); next }
    inside && /^  [^ ]/ { sub(/^  /, ""); print }' <<<"$listing")"
  scs_paths_state="known"
}

scs_has() {
  case "$scs_paths_state" in
    known)   grep -Fqx -- "$1" <<<"$SCS_PATHS" ;;
    unknown) return 0 ;;
    *)       return 1 ;;
  esac
}

# Read from the self-custody `vault` CLI if it is installed and the scope holds the field.
# Silent on every failure so an absent vault simply falls through to the ladder below.
scs_read() {
  scs_has "$1" || return 0
  vault get "${SCS_SCOPE}" "$1" 2>/dev/null || true
}

# Ordered candidate labels for the requested logical field (login aliases).
case "$field" in
  login_email)    candidates="login_email username email" ;;
  login_password) candidates="login_password password" ;;
  *)              candidates="$field" ;;
esac

op_read_label() {
  local ref="op://${VAULT}/${ITEM}/$1"
  # op network calls must bypass the sandbox/OAuth MITM proxy (env -u *PROXY*).
  # With a service-account token configured, `op` runs non-interactively; without one it
  # falls back to the 1Password app integration, as it always has. The token reaches `op`
  # through its environment only, never its argv.
  if [ -n "${SA_TOKEN}" ]; then
    OP_SERVICE_ACCOUNT_TOKEN="${SA_TOKEN}" \
      env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY -u all_proxy \
      op read "${ref}" 2>/dev/null || true
  else
    env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY -u all_proxy \
      op read "${ref}" 2>/dev/null || true
  fi
}

# Resolved lazily, once, on the first lookup that actually reaches 1Password: an
# OP_SA_TOKEN_CMD may prompt (e.g. for a passphrase), so it must not run when the
# self-custody vault already answered. Called in the main shell, never in $(...), so the
# result is cached for the remaining labels.
SA_TOKEN=""
sa_state="not attempted"
ensure_sa_token() {
  [ "$sa_state" = "not attempted" ] || return 0
  local rc=0
  SA_TOKEN="$(op_sa_token 2>/dev/null)" || rc=$?
  case "$rc" in
    0) sa_state="resolved" ;;
    1) sa_state="none configured, so op used the 1Password app ($(op_sa_token_unconfigured_hint))" ;;
    *) sa_state="OP_SA_TOKEN_CMD or the token file is set but failed, so op used the 1Password app (diagnose: . op_sa_token.sh && op_sa_token >/dev/null)" ;;
  esac
}

val=""
# In this shell, not in the $(scs_read ...) subshells below, so the listing is read once.
scs_load_paths
for label in $candidates; do
  # Self-custody vault FIRST. Operator-controlled, offline, no company-visible store in the path.
  val="$(scs_read "$label")"
  [ -n "$val" ] && break
  # 1Password second, and only when a vault + item are configured.
  if [ -n "$VAULT" ] && [ -n "$ITEM" ]; then
    ensure_sa_token
    val="$(op_read_label "$label")"
    [ -n "$val" ] && break
  fi
  # macOS Keychain fallback for this candidate label.
  val="$(security find-generic-password -s "${SVC}" -a "$label" -w 2>/dev/null || true)"
  [ -n "$val" ] && break
done

if [ -z "$val" ]; then
  scs_state="absent"
  held=""
  for label in $candidates; do scs_has "$label" && held="${held:+$held }$label"; done
  case "$scs_paths_state" in
    known)
      if [ -n "$held" ]; then
        scs_state="installed; scope '${SCS_SCOPE}' holds '${held}' but 'vault get' returned nothing (refused, failed or empty)"
      else
        scs_state="installed; scope '${SCS_SCOPE}' has none of those paths per 'vault list', so it was not asked"
      fi ;;
    unknown) scs_state="installed; 'vault list' failed, so each label was asked of scope '${SCS_SCOPE}' and none answered" ;;
  esac
  op_state="configured (service-account token: ${sa_state})"
  if [ -z "$VAULT" ] || [ -z "$ITEM" ]; then
    op_state="NOT configured — PUSHOVER_OP_VAULT/PUSHOVER_OP_ITEM are empty; check ${PRIVATE_CONFIG} for renamed or commented-out keys (a disabled key looks exactly like a missing secret)"
  fi
  echo "resolve_pushover_secret: could not resolve '${field}' (tried labels: ${candidates}). self-custody vault: ${scs_state}. 1Password: ${op_state}. macOS Keychain service '${SVC}': no matching account. Preferred fix is 'vault set ${SCS_SCOPE} <label>'. See pushover-commander.local.env.example / references/private-config-setup.md." >&2
  exit 1
fi
printf '%s' "${val}"
