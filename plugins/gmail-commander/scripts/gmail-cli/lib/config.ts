/**
 * Configuration constants and environment variable handling
 *
 * Reads plain environment variables for agnostic, multi-account Gmail access.
 * Shows self-guiding errors when configuration is missing.
 */

import { homedir } from "node:os";
import { join } from "node:path";

// Environment variable names
const ENV_GMAIL_OP_UUID = "GMAIL_OP_UUID";
const ENV_GMAIL_OP_VAULT = "GMAIL_OP_VAULT";

/**
 * Get 1Password UUID from environment
 * Exits with self-guiding error if not configured
 */
export function getOpUuid(): string {
  const uuid = process.env[ENV_GMAIL_OP_UUID];

  if (!uuid) {
    printSetupError();
    process.exit(1);
  }

  return uuid;
}

let signIn: string | undefined;
/** Names the account whose sign-in this run uses, when that is not the one in the variable: a reader has none of its own (route.ts). */
export const useSignIn = (account: string): void => void (signIn = account);
export const getSignIn = (): string => signIn ?? getOpUuid();

/**
 * Get 1Password vault from environment (default: Employee)
 */
export function getOpVault(): string {
  return process.env[ENV_GMAIL_OP_VAULT] ?? "Employee";
}

/**
 * Get token storage path for a given 1Password UUID, or any other account name. The one place that makes this
 * path: route.ts compares accounts by it, so every program has to open exactly this file.
 * Tokens stored centrally at ~/.claude/tools/gmail-tokens/<uuid>.json
 */
export function getTokenPath(uuid?: string): string {
  const actualUuid = uuid ?? getSignIn();
  const tokensDir = join(homedir(), ".claude", "tools", "gmail-tokens");
  return join(tokensDir, `${actualUuid}.json`);
}

/**
 * Get tokens directory path
 */
export function getTokensDir(): string {
  return join(homedir(), ".claude", "tools", "gmail-tokens");
}

/**
 * Get image cache directory for a given message ID
 * Images stored at ~/.claude/tools/gmail-images/<uuid>/<messageId>/
 */
export function getImageDir(messageId: string, uuid?: string): string {
  const actualUuid = uuid ?? getOpUuid();
  return join(homedir(), ".claude", "tools", "gmail-images", actualUuid, messageId);
}

/**
 * Get attachment cache directory for a given message ID
 * Attachments stored at ~/.claude/tools/gmail-attachments/<uuid>/<messageId>/
 */
export function getAttachmentDir(messageId: string, uuid?: string): string {
  const actualUuid = uuid ?? getOpUuid();
  return join(homedir(), ".claude", "tools", "gmail-attachments", actualUuid, messageId);
}

// Gmail API scopes - readonly + compose for draft creation
export const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
] as const;

// OAuth callback server configuration
export const AUTH_TIMEOUT_MS = 120_000;
export const EPHEMERAL_PORT_START = 49152;
export const EPHEMERAL_PORT_RANGE = 16383;

/**
 * Print self-guiding setup error
 */
function printSetupError(): void {
  const message = `
╔══════════════════════════════════════════════════════════════╗
║                  GMAIL TOOL - SETUP REQUIRED                 ║
╚══════════════════════════════════════════════════════════════╝

Missing: ${ENV_GMAIL_OP_UUID} environment variable

━━━ QUICK FIX ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Ask Claude Code: "Help me set up Gmail access"
  - OR -
Run: /gmail-commander:setup

━━━ MANUAL SETUP ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Find your 1Password UUID:
   op item list --vault Employee | grep -i gmail

2. Pass it to the command, or export it in this shell:
   GMAIL_OP_UUID=<your-uuid> gmail list -n 1
   export GMAIL_OP_UUID=<your-uuid>

━━━ NO 1PASSWORD ON THIS MACHINE? (e.g. Linux) ━━━━━━━━━━━━━━━━━

GMAIL_OP_UUID only names the account's token cache, so any stable name
works. Supply the OAuth client from your own secret store instead:
   GMAIL_OAUTH_CLIENT_ID + GMAIL_OAUTH_CLIENT_SECRET   (both)
   GMAIL_OAUTH_CLIENT_FILE=<client JSON from Google Cloud Console>

━━━ NEED OAUTH CREDENTIALS? ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

See: ~/.claude/plugins/marketplaces/cc-skills/plugins/gmail-commander/
     skills/gmail-access/references/gmail-api-setup.md
`;
  console.error(message);
}
