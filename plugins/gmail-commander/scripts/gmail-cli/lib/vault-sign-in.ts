/**
 * A sign-in that never lies on the disk: `sign_in_from` in gmail-routes.json names a scope of the `vault` command, and
 * every run takes the OAuth client and the refresh token from there. docs/vault-sign-in.md.
 *
 * THE LIMIT. This keeps the sign-in out of files. It does not stop another program of the same user, which can ask the
 * vault for the same scope when that opens without a prompt.
 *
 * - `vault run <scope> -- <command>` gives a command every value of the scope in its environment. So that command is an
 *   `awk` that prints three of them, by fixed names, into a pipe to this process: no shell, which a variable can make print
 *   more. It lives for a moment; neither this process nor anything it starts holds the values in its environment, and no
 *   argument ever holds one. What the vault or that command writes to stderr is neither read nor shown.
 * - The vault is asked once in a run for each scope, whatever happens, and not at all once its storm breaker has refused.
 * - Google's answer to the refresh token names the address of the account (`openid email` in the consent). It is compared
 *   with the setting in every run, on both routes: a sign-in of another mailbox opens nothing.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getTokenPath } from "./config.ts";
import { signInOf, vaultOf, type VaultSetting } from "./route.ts";
import { SignInError } from "./sign-in-error.ts";
import { assertSafeStart, startProgram } from "./start-program.ts";

export const VAULT_NAMES = ["GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_OAUTH_REFRESH_TOKEN"] as const;
/** The code with which the vault's storm breaker refuses. */
const STORM = 75;
/** Longer than the vault waits for a person. */
const VAULT_WAIT_MS = 180_000;
/** When the vault takes longer than this, a person is probably being asked. */
const TELL_AFTER_MS = 3_000;
const GOOGLE_WAIT_MS = 15_000;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/**
 * The variables that the vault reads and that only say who asks, or how a person wants to be asked. Without the first
 * ones an agent would count as a person. Those that lead to other files, to another broker or to a weaker storm breaker
 * are left out on purpose.
 */
const VAULT_NEEDS = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "ORCA_AGENT_SESSION_ID", "ORCA_STRUCTURED_SESSION", "SSH_AUTH_SOCK", "PROTO_HOME", "VAULT_BROKER", "VAULT_PHONE", "VAULT_PHONE_ONLY", "VAULT_PHONE_AFTER_S"];

/** Always the owner's own command, never another one of that name on PATH. */
const vaultPath = () => join(homedir(), ".local", "bin", "vault");
const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Before the vault is asked: it is here, and no older sign-in lies on the disk, where nobody would notice it. */
export function assertVaultOnly(account: string): void {
  assertSafeStart();
  const file = getTokenPath(signInOf(account));
  const left = [file, join(dirname(file), `${signInOf(account)}.app-credentials.json`)].find(isThere);
  if (left) throw new SignInError(`Not signed in: this account takes its sign-in from the vault, but an older one lies on the disk. The owner must remove this file: ${left}`);
  if (!isThere(vaultPath())) throw new SignInError("Not signed in: this account takes its sign-in from the vault, and this computer has no vault command (~/.local/bin/vault).");
}

const refusedByStorm = () => new SignInError("Not signed in: the vault refuses for now, because it was asked too often (its storm breaker). Do not try again; tell the owner.", STORM);
let stormed = false;
/** Runs the vault once. Only its code and its answer count; its own words are not shown, because nobody checked them. */
async function vault(args: string[], why: string, input?: string): Promise<{ code: number; out: string }> {
  if (stormed) throw refusedByStorm();
  const p = startProgram([vaultPath(), ...args], { needs: VAULT_NEEDS, set: { VAULT_WHY: why }, cwd: "/", stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "ignore" });
  const telling = setTimeout(() => console.error("Waiting for the vault. It may be asking for a touch or an approval."), TELL_AFTER_MS);
  const ending = setTimeout(() => p.kill(), VAULT_WAIT_MS);
  try {
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    if (code === STORM) stormed = true;
    return { code, out };
  } finally {
    clearTimeout(telling);
    clearTimeout(ending);
  }
}
const failed = (code: number, scope: string) => (code === STORM ? refusedByStorm() : new SignInError(`Not signed in: the vault did not give the scope ${scope} (it ended with code ${code}). Nothing was tried again.`));

/** Whether the vault has this scope. It lists names only and opens nothing. */
export async function scopeExists(scope: string): Promise<boolean> {
  const { code, out } = await vault(["list"], "whether the scope for a Gmail sign-in exists");
  if (code !== 0) throw failed(code, scope);
  return out.split("\n").some((line) => /^\[([^\]]+)\]/.exec(line)?.[1] === scope);
}

export interface VaultValues {
  id: string;
  secret: string;
  refresh: string;
}
/** The three values, each empty when the scope lacks it. The arguments hold their names only. */
export async function readVault(account: string, { scope }: VaultSetting): Promise<VaultValues> {
  const print = VAULT_NAMES.map((name) => `print ENVIRON["${name}"]`).join("; ");
  const { code, out } = await vault(["run", scope, "--", "/usr/bin/awk", `BEGIN { ${print} }`], `sign in to Gmail as ${account}`);
  if (code !== 0) throw failed(code, scope);
  const lines = out.split("\n");
  if (lines.length !== VAULT_NAMES.length + 1) throw new SignInError(`Not signed in: the vault's answer for the scope ${scope} has another form than expected.`);
  const [id = "", secret = "", refresh = ""] = lines.map((l) => l.trim());
  return { id, secret, refresh };
}
/** Hands the three values to the vault. It can also fail after it has stored them, so a failure never says that it did not. */
export async function writeVault(account: string, { scope }: VaultSetting, v: VaultValues): Promise<void> {
  const [id, secret, refresh] = VAULT_NAMES;
  const { code } = await vault(["set", "--stdin", "--json", scope], "store a Gmail sign-in", JSON.stringify({ [id]: v.id, [secret]: v.secret, [refresh]: v.refresh }));
  if (code === 0) return;
  const unsure = `It is not certain whether the sign-in was stored in the scope ${scope}`;
  if (code === STORM) throw new SignInError(`${unsure}: the vault refuses for now, because it was asked too often (its storm breaker). Stop here: do not repeat the consent, do not try again, and tell the owner.`, STORM);
  throw new SignInError(`${unsure}: the vault ended with code ${code}. Nothing is asked again by itself. One command shows whether the scope holds a sign-in that works: GMAIL_OP_UUID=${account} gmail list -n 1`);
}

interface GoogleTokens {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
  scope?: unknown;
}
/** One request to Google's token endpoint. Google's own words can repeat what was sent, so none is passed on. */
export async function askGoogle(params: Record<string, string>): Promise<GoogleTokens> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: String(new URLSearchParams(params)), signal: AbortSignal.timeout(GOOGLE_WAIT_MS) });
  } catch {
    throw new SignInError("Not signed in: Google could not be reached. This says nothing about the sign-in itself. Try again later.");
  }
  if (res.status === 400 || res.status === 401) throw new SignInError("Not signed in: Google refuses the sign-in. The owner has to run `gmail auth` for this account in a terminal.", 1, true);
  if (!res.ok) throw new SignInError(`Not signed in: Google answered HTTP ${res.status} to the sign-in. This says nothing about the sign-in itself. Try again later.`);
  return (await res.json().catch(() => ({}))) as GoogleTokens;
}

const ISSUERS: unknown[] = ["https://accounts.google.com", "accounts.google.com"];
/**
 * The address in Google's ID token, when the token is a valid one for this client: from Google, not expired, and with an
 * address that Google has verified. It came straight from Google over TLS, so its signature needs no check (OpenID
 * Connect Core 1.0, 3.1.3.7, point 6).
 */
export function addressIn(tokens: GoogleTokens, clientId: string): string | undefined {
  const parts = typeof tokens.id_token === "string" ? tokens.id_token.split(".") : [];
  if (parts.length !== 3) return undefined;
  try {
    const { iss, aud, exp, email, email_verified: verified } = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8")) as Record<string, unknown>;
    const valid = ISSUERS.includes(iss) && aud === clientId && typeof exp === "number" && exp * 1000 > Date.now() && verified === true;
    return valid && typeof email === "string" && email.includes("@") ? email : undefined;
  } catch {
    return undefined;
  }
}
/** Only capitals may differ. Google delivers mail for other spellings too (dots, googlemail.com); those are refused. */
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export interface SignedIn extends VaultValues {
  access: string;
  /** When the access token ends, in ms. */
  until: number;
  address: string;
  /** The permission names in Google's answer. */
  scope: unknown;
}
/** Signs in with these values. Whether it is the right mailbox, `onlyAs` decides. */
async function signInWith(v: VaultValues, scope: string): Promise<SignedIn> {
  const missing = VAULT_NAMES.filter((_n, i) => ![v.id, v.secret, v.refresh][i]);
  if (missing.length > 0) throw new SignInError(`Not signed in: the scope ${scope} holds no ${missing.join(" and no ")}. The owner has to run \`gmail auth\` for this account in a terminal.`, 1, true);
  const tokens = await askGoogle({ client_id: v.id, client_secret: v.secret, refresh_token: v.refresh, grant_type: "refresh_token" });
  if (typeof tokens.access_token !== "string" || !tokens.access_token) throw new SignInError("Not signed in: Google's answer to the sign-in holds no access. Try again later.");
  const address = addressIn(tokens, v.id);
  if (!address) throw new SignInError("Not signed in: Google's answer does not say in a valid way which address the sign-in in the vault belongs to. The owner has to run `gmail auth` for this account in a terminal.", 1, true);
  return { ...v, access: tokens.access_token, until: Date.now() + (Number(tokens.expires_in) || 0) * 1000, address, scope: tokens.scope };
}
function onlyAs(setting: VaultSetting, got: SignedIn): SignedIn {
  if (!sameAddress(got.address, setting.address)) throw new SignInError("Not signed in: the sign-in in the vault belongs to another address than gmail-routes.json names for this account.", 1, true);
  return got;
}
/** Signs in with these values, and only as the address of the setting. */
export const signInAs = async (setting: VaultSetting, v: VaultValues): Promise<SignedIn> => onlyAs(setting, await signInWith(v, setting.scope));

/** By scope, not by account: a reader and its account, or two entries for one scope, ask once together. */
const runs = new Map<string, Promise<SignedIn>>();
/** The sign-in of an account from the vault, once in a run; undefined for an account that has it on the disk. */
export async function vaultSignIn(account: string): Promise<SignedIn | undefined> {
  const setting = vaultOf(account);
  if (!setting) return undefined;
  assertVaultOnly(account);
  let run = runs.get(setting.scope);
  if (!run) {
    run = readVault(account, setting).then((v) => signInWith(v, setting.scope));
    runs.set(setting.scope, run); // a failed one too: it is never tried again
  }
  return onlyAs(setting, await run);
}
