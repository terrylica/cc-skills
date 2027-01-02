/**
 * OAuth2 authentication for Gmail API
 *
 * Retrieves the OAuth client from GMAIL_OAUTH_CLIENT_ID/SECRET or GMAIL_OAUTH_CLIENT_FILE when set, else from the
 * 1Password item named by GMAIL_OP_UUID (see credential-source.ts).
 * Tokens stored at ~/.claude/tools/gmail-tokens/<uuid>.json
 *
 * An account with `sign_in_from` in gmail-routes.json has none of these files: vault-sign-in.ts and `authorizeVault`.
 */

import { chmodSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { auth } from "../vendor/googleapis-gmail.js";
import type { OAuthCredentials, SavedToken } from "./types.ts";
import {
  assertConsentableClient,
  browserConsentAllowed,
  browserOpenCommand,
  clientFromEnv,
  clientFromJsonText,
  clientFromOpItem,
  ENV_CLIENT_FILE,
  noOnePasswordHint,
  nonInteractiveConsentMessage,
  type OAuthClient,
  remoteConsentHint,
  validClientPair,
} from "./credential-source.ts";
import {
  getSignIn,
  getOpUuid,
  getOpVault,
  getTokenPath,
  getTokensDir,
  useSignIn,
  SCOPES,
  AUTH_TIMEOUT_MS,
  EPHEMERAL_PORT_START,
  EPHEMERAL_PORT_RANGE,
} from "./config.ts";
import { assertMayWrite, assertReadsOnly, permissionNames, READ_ONLY_SCOPE } from "./permissions.ts";
import { readsOf, signInOf, vaultOf } from "./route.ts";
import { SignInError } from "./sign-in-error.ts";
import { assertSafeStart, NETWORK, startProgram } from "./start-program.ts";
import { addressIn, askGoogle, assertVaultOnly, readVault, sameAddress, scopeExists, signInAs, vaultSignIn, writeVault } from "./vault-sign-in.ts";

// Use OAuth2 client from @googleapis/gmail for type compatibility
type OAuth2Client = InstanceType<typeof auth.OAuth2>;

/**
 * Auto-bypass HTTP/HTTPS proxy for Google API hosts.
 *
 * The googleapis library uses gaxios → https-proxy-agent under the hood,
 * which honors the NO_PROXY env var for host exclusion. Corporate proxies
 * (Cloudflare WARP, mitmproxy, ITP local interceptors) often can't tunnel
 * CONNECT to googleapis.com — Google's response surface returns a silent
 * 502 with no message body, which the CLI used to render as a useless
 * empty "Error:". To avoid that failure mode, we inject the Google API
 * hosts into NO_PROXY at module load so Gmail traffic skips the proxy.
 *
 * Idempotent: only adds entries that aren't already present.
 *
 * Added 2026-05-22 in response to silent failures in client project
 * where HTTPS_PROXY=http://127.0.0.1:58124 (local interceptor) caused
 * `gmail list` to print empty "Error:" and exit 1.
 */
function ensureGoogleApiProxyBypass(): void {
  const httpsProxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  const httpProxy = process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!httpsProxy && !httpProxy) return;

  const current = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  const currentLower = current.toLowerCase();
  // The leading-dot form (".googleapis.com") tells https-proxy-agent to
  // match the host AND all subdomains. Listing common Google auth hosts
  // explicitly is belt-and-braces — both forms are honored.
  const required = [".googleapis.com", ".google.com", "accounts.google.com", "oauth2.googleapis.com"];
  const toAdd = required.filter(h => !currentLower.includes(h.toLowerCase()));
  if (toAdd.length === 0) return;

  const updated = current ? `${current},${toAdd.join(",")}` : toAdd.join(",");
  process.env.NO_PROXY = updated;
  process.env.no_proxy = updated;
}

// Run at module load — before any auth or API request.
ensureGoogleApiProxyBypass();

/**
 * Get path for cached app credentials
 */
function getAppCredentialsPath(uuid?: string): string {
  const actualUuid = uuid ?? getSignIn();
  return join(getTokensDir(), `${actualUuid}.app-credentials.json`);
}

/**
 * Load cached app credentials from disk. A cache without non-empty string client_id and client_secret (for example
 * the 2-byte `{}` an item without those fields once produced) is a miss, reported with one stderr line naming the file.
 */
export async function loadAppCredentials(): Promise<OAuthClient | null> {
  const path = getAppCredentialsPath();
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  let data: unknown;
  try {
    data = await file.json();
  } catch {
    data = null;
  }
  const client = validClientPair(data);
  if (!client) console.error(`gmail: ignoring app-credentials cache ${path}: no non-empty client_id and client_secret`);
  return client;
}

/**
 * Save app credentials to disk for future use. Refuses an incomplete pair, so an empty cache is never written.
 */
async function saveAppCredentials(client: OAuthClient): Promise<void> {
  const pair = validClientPair(client);
  if (!pair) {
    throw new Error("refusing to cache an OAuth client with an empty client_id or client_secret");
  }
  const tokensDir = getTokensDir();
  await mkdir(tokensDir, { recursive: true, mode: 0o700 });
  const path = getAppCredentialsPath();
  await Bun.write(path, JSON.stringify(pair));
  chmodSync(path, 0o600);
}

function installedCredentials(client: OAuthClient): OAuthCredentials {
  return {
    installed: {
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uris: ["http://localhost"],
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
    },
  };
}

/** The client named explicitly in the environment (variables, then file), or null when neither is set. */
async function explicitClient(): Promise<OAuthClient | null> {
  const fromEnv = clientFromEnv(process.env);
  if (fromEnv.kind === "error") throw new Error(fromEnv.reason);
  if (fromEnv.kind === "client") return fromEnv.client;
  const path = process.env[ENV_CLIENT_FILE]?.trim();
  if (!path) return null;
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`${ENV_CLIENT_FILE} ${path} does not exist`);
  const fromFile = clientFromJsonText(await file.text(), path);
  if (fromFile.kind === "error") throw new Error(fromFile.reason);
  return fromFile.kind === "client" ? fromFile.client : null;
}

/**
 * Retrieve OAuth credentials: an explicitly configured client first (GMAIL_OAUTH_CLIENT_ID/SECRET, then
 * GMAIL_OAUTH_CLIENT_FILE; never cached), then the cached app credentials, then 1Password (cached for next time).
 * With none of the explicit variables set, this is exactly the earlier cache-then-1Password behaviour.
 */
export async function getCredentialsFrom1Password(): Promise<OAuthCredentials> {
  const explicit = await explicitClient();
  if (explicit) return installedCredentials(explicit);

  // Try cached app credentials first (avoids 1Password call at runtime)
  const cached = await loadAppCredentials();
  if (cached) return installedCredentials(cached);

  // Fallback: fetch from 1Password and cache
  const uuid = getSignIn();
  const vault = getOpVault();

  const askOp = () => startProgram(["op", "item", "get", uuid, "--vault", vault, "--format", "json"], { needs: ["OP_*", ...NETWORK], stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let proc: ReturnType<typeof askOp>;
  try {
    proc = askOp();
  } catch {
    // It throws when `op` is not on PATH.
    throw new Error(`the 1Password CLI (op) is not installed. ${noOnePasswordHint()}`);
  }

  const output = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`1Password error: ${stderr.trim()}\n  ${noOnePasswordHint()}`);
  }

  let item: unknown;
  try {
    item = JSON.parse(output);
  } catch {
    throw new Error(`1Password returned something other than JSON for item ${uuid}`);
  }
  // A missing or empty client_id/client_secret is an error, never a cached or returned client (2026-12-05).
  const fromItem = clientFromOpItem(item, uuid);
  if (fromItem.kind === "error") throw new Error(fromItem.reason);
  const { client, fields } = fromItem;

  // Cache for next time
  await saveAppCredentials(client);

  return {
    installed: {
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uris: [fields.redirect_uris ?? "http://localhost"],
      auth_uri: fields.auth_uri ?? "https://accounts.google.com/o/oauth2/auth",
      token_uri: fields.token_uri ?? "https://oauth2.googleapis.com/token",
    },
  };
}

/**
 * Load saved token from disk
 */
export async function loadToken(): Promise<SavedToken | null> {
  try {
    const tokenPath = getTokenPath();
    const file = Bun.file(tokenPath);
    if (await file.exists()) {
      return await file.json();
    }
  } catch {
    // Token doesn't exist or is invalid
  }
  return null;
}

/**
 * Save token to disk with secure permissions
 */
export async function saveToken(token: SavedToken): Promise<void> {
  const tokensDir = getTokensDir();
  const tokenPath = getTokenPath();

  // Ensure tokens directory exists
  await mkdir(tokensDir, { recursive: true, mode: 0o700 });

  await Bun.write(tokenPath, JSON.stringify(token, null, 2));
  chmodSync(tokenPath, 0o600);
}

/**
 * Start local server to receive OAuth callback. With a state, only the answer to that very question counts.
 */
async function waitForAuthCode(port: number, state?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = Bun.serve({
      port,
      fetch(req) {
        const url = new URL(req.url);
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");

        if (state !== undefined && url.searchParams.get("state") !== state) return new Response("Waiting for authorization...", { status: 400 });

        if (error) {
          clearTimeout(timer);
          server.stop();
          reject(new Error(`OAuth error: ${error}`));
          return new Response(
            `<html><body><h1>Authorization failed</h1><p>${error}</p></body></html>`,
            { headers: { "Content-Type": "text/html" } }
          );
        }

        if (code) {
          clearTimeout(timer);
          server.stop();
          resolve(code);
          return new Response(
            `<html><body><h1>Authorization successful!</h1><p>You can close this window.</p></body></html>`,
            { headers: { "Content-Type": "text/html" } }
          );
        }

        return new Response("Waiting for authorization...", { status: 400 });
      },
    });

    const timer = setTimeout(() => {
      server.stop();
      reject(new Error("Authorization timeout"));
    }, AUTH_TIMEOUT_MS);
  });
}

/** What finds the browser and the screen on Linux; macOS needs none of it. */
const OPENER_NEEDS = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "BROWSER", "DESKTOP_SESSION", "KDE_FULL_SESSION", "KDE_SESSION_VERSION", "XDG_*"];
/** Shows Google's consent page and waits for its answer. */
async function consentAt(authUrl: string, port: number, state?: string): Promise<string> {
  const opener = browserOpenCommand(authUrl, process.platform, process.env, (c) => Bun.which(c));
  let opened = false;
  if (opener) {
    try {
      startProgram(opener, { needs: OPENER_NEEDS, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      opened = true;
    } catch {
      // No opener after all; the URL below is the way in.
    }
  }
  console.error(opened ? "Opening browser for authorization..." : "Authorize in a browser:");
  console.error(`If browser doesn't open, visit: ${authUrl}\n`);
  // Off macOS, xdg-open can start and still show nothing (no browser registered, a forwarded X display), so the way
  // to finish from another computer is always printed there.
  if (!opened || process.platform !== "darwin") console.error(`${remoteConsentHint(port)}\n`);
  return waitForAuthCode(port, state);
}
const somePort = () => EPHEMERAL_PORT_START + Math.floor(Math.random() * EPHEMERAL_PORT_RANGE);

/** Beside the Gmail rights: they name the address of the account in Google's answer, and give nothing else of the mailbox. */
const ADDRESS_SCOPES = ["openid", "email"] as const;
/** What became of a sign-in that may do more than `--read-only` allows. Never withdraw it at Google: that ends every sign-in of the same Google Cloud project for this mailbox. */
const NOT_STORED = "Nothing was stored.";
export const WIDER_STAYS = "It was left as it is. A sign-in that only reads needs an account name of its own.";

/**
 * The permission names that Google gives for the stored sign-in of this account, asked with the refresh token as every run
 * does. Not the names in the sign-in file: a program that wrote the file itself can have put others there. Asks for no
 * consent and saves nothing.
 */
export async function grantedPermissions(account = getOpUuid()): Promise<string[]> {
  assertSafeStart();
  let answer: { scope?: unknown } | undefined = await vaultSignIn(account);
  if (!answer) {
    useSignIn(signInOf(account));
    const refresh = (await loadToken())?.refresh_token;
    if (!refresh) throw new SignInError(`Not signed in: ${account} has no stored sign-in to ask Google about.`);
    const { client_id, client_secret } = (await getCredentialsFrom1Password()).installed;
    answer = await askGoogle({ client_id, client_secret, refresh_token: refresh, grant_type: "refresh_token" });
  }
  const names = permissionNames(answer.scope);
  if (names.length === 0) throw new SignInError("Google's answer names no permissions, so nothing can be said about this sign-in.");
  return names;
}

/**
 * `gmail auth` for an account whose sign-in is in the vault. It proves the stored one, and when that is missing or refused
 * it asks Google for the owner's consent, hands the three values to the vault through a pipe, and proves what is stored
 * then. It needs a person at a terminal, whatever the variables say, and neither prints nor saves a value. Returns the
 * address. Everything that can stop it without a consent does so before Google's page is opened.
 *
 * With `readOnly` it asks for gmail.readonly alone, and a sign-in that may do more is neither stored nor accepted.
 */
export async function authorizeVault(account: string, readOnly = false): Promise<string> {
  const setting = vaultOf(account);
  if (!setting) throw new SignInError(`${account} does not take its sign-in from the vault`);
  if (readsOf(account)) throw new SignInError(`${account} is a reader and has no sign-in of its own: run \`gmail auth\` for its account.`);
  assertVaultOnly(account);
  if (process.stdin.isTTY !== true) throw new SignInError(`Not signed in: \`gmail auth\` for ${account} needs a person at a terminal. The owner has to run it there.`);
  const { scope, address } = setting;
  if (!(await scopeExists(scope))) throw new SignInError(`Not signed in: the vault has no scope ${scope}. Make it first: vault new-scope ${scope}`);

  let client = await explicitClient();
  if (!client) {
    const stored = await readVault(account, setting);
    try {
      const got = await signInAs(setting, stored);
      if (readOnly) assertReadsOnly(got.scope, WIDER_STAYS);
      return got.address;
    } catch (e) {
      if (!(e instanceof SignInError && e.needsConsent)) throw e;
    }
    client = validClientPair({ client_id: stored.id, client_secret: stored.secret });
    if (!client) throw new SignInError(`Not signed in: the scope ${scope} holds no OAuth client. Run this once with ${ENV_CLIENT_FILE}=<client JSON from Google Cloud Console>.`);
  }

  const port = somePort();
  const redirect = `http://localhost:${port}`;
  const state = crypto.randomUUID();
  console.error(`Sign in as ${address}. Beside the rights for Gmail, Google asks for two more, "openid" and "email": they only tell this program which address the sign-in belongs to, so that one of another mailbox opens nothing.`);
  const ask = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code", scope: [...(readOnly ? [READ_ONLY_SCOPE] : SCOPES), ...ADDRESS_SCOPES].join(" "), access_type: "offline", prompt: "consent", login_hint: address, state });
  const code = await consentAt(`https://accounts.google.com/o/oauth2/v2/auth?${ask}`, port, state);

  const tokens = await askGoogle({ client_id: client.client_id, client_secret: client.client_secret, code, redirect_uri: redirect, grant_type: "authorization_code" });
  const got = addressIn(tokens, client.client_id);
  if (!got) throw new SignInError("Google's answer does not say in a valid way which address it belongs to, so nothing was stored and the account stays closed.");
  if (!sameAddress(got, address)) throw new SignInError(`This is the sign-in of ${got}, but gmail-routes.json names ${address} for ${account}. Nothing was stored, and the account stays closed.`);
  if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token) throw new SignInError("Google's answer holds no lasting sign-in, so nothing was stored. Run `gmail auth` again.");
  if (readOnly) assertReadsOnly(tokens.scope, NOT_STORED);
  await writeVault(account, setting, { id: client.client_id, secret: client.client_secret, refresh: tokens.refresh_token });
  const proven = await signInAs(setting, await readVault(account, setting));
  if (readOnly) assertReadsOnly(proven.scope, "It is stored in the vault all the same: do not use it, and tell the owner.");
  return proven.address;
}

export interface AuthClientOptions {
  /** Whether a person is at a terminal; defaults to process.stdin.isTTY. */
  interactive?: boolean;
  /** The account as it was asked for; defaults to GMAIL_OP_UUID. */
  account?: string;
  /** A new consent asks for gmail.readonly alone, and is stored only when Google gave nothing more. */
  readOnly?: boolean;
  /** The caller makes, changes or deletes a draft: a sign-in that only reads stops here. */
  writes?: boolean;
}

/**
 * Create authenticated OAuth2 client.
 *
 * With no saved token this needs browser consent, which it gives only to an interactive process (stdin is a terminal)
 * or one that sets GMAIL_ALLOW_BROWSER_CONSENT=1. Anything else (an agent loop, a bot's subprocess) gets an error
 * naming the account and how the operator completes consent, before any 1Password read or browser launch. A client
 * with an empty client_id or client_secret never reaches a consent URL.
 *
 * An account whose sign-in is in the vault takes it from there or throws: it never reads a file, and never asks for consent.
 */
export async function getAuthClient(options: AuthClientOptions = {}): Promise<OAuth2Client> {
  assertSafeStart();
  const fromVault = await vaultSignIn(options.account ?? getOpUuid());
  if (fromVault) {
    if (options.writes) assertMayWrite(fromVault.scope);
    const client = new auth.OAuth2(fromVault.id, fromVault.secret);
    client.setCredentials({ access_token: fromVault.access, refresh_token: fromVault.refresh, expiry_date: fromVault.until });
    return client;
  }
  const base = getSignIn();
  const savedToken = await loadToken();
  if (options.writes) assertMayWrite(savedToken?.scope);
  const interactive = options.interactive ?? process.stdin.isTTY === true;
  if (!savedToken && !browserConsentAllowed(interactive, process.env)) {
    throw new Error(nonInteractiveConsentMessage(base));
  }

  const credentials = await getCredentialsFrom1Password();
  const { client_id, client_secret } = credentials.installed;

  const port = somePort();
  const redirectUri = `http://localhost:${port}`;

  const oauth2Client = new auth.OAuth2(client_id, client_secret, redirectUri);

  if (savedToken) {
    oauth2Client.setCredentials(savedToken);

    if (savedToken.expiry_date && savedToken.expiry_date < Date.now()) {
      console.error("Token expired, refreshing...");
      const { credentials: newCreds } = await oauth2Client.refreshAccessToken();
      await saveToken(newCreds as SavedToken);
    }

    return oauth2Client;
  }

  // No token - need to authorize via local server. Never with an empty client (Error 400: missing client_id).
  assertConsentableClient(credentials.installed, base);
  // For reading only: no include_granted_scopes, which would add what was granted earlier, and prompt=consent, so
  // that Google issues a new refresh token although the mailbox may know this client already.
  const state = options.readOnly ? crypto.randomUUID() : undefined;
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    ...(state ? { scope: [READ_ONLY_SCOPE], prompt: "consent", state } : { scope: [...SCOPES] }),
  });

  const code = await consentAt(authUrl, port, state);

  const { tokens } = await oauth2Client.getToken(code);
  if (options.readOnly) {
    assertReadsOnly(tokens.scope, NOT_STORED);
    if (!tokens.refresh_token) throw new SignInError("Google's answer holds no lasting sign-in, so nothing was stored. Run the command again.");
  }
  oauth2Client.setCredentials(tokens);
  await saveToken(tokens as SavedToken);

  console.error("Token saved successfully!");
  return oauth2Client;
}
