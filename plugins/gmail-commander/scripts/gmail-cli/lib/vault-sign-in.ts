/**
 * A sign-in that never lies on the disk: `sign_in_from` in gmail-routes.json names a scope of the `vault` command, and
 * every run takes the OAuth client and the refresh token from there. docs/vault-sign-in.md.
 *
 * THE LIMIT. This keeps the sign-in out of files. It does not stop another program of the same user, which can ask the
 * vault for the same scope when that opens without a prompt.
 *
 * - `vault run <scope> -- <command>` gives a command every value of the scope in its environment. So that command is one
 *   line of shell that prints three of them, by fixed names, into a pipe to this process. It lives for a moment; neither
 *   this process nor anything it starts holds the values in its environment, and no argument ever holds one.
 * - The vault is asked once in a run, whatever happens. A prompt or its storm breaker must never meet a second try.
 * - Google's answer to the refresh token names the address of the account (`openid email` in the consent). It is compared
 *   with the setting in every run, on both routes: a sign-in of another mailbox opens nothing.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getTokenPath } from "./config.ts";
import { RunStoppedError } from "./private-addresses.ts";
import { signInOf, vaultOf, type VaultSetting } from "./route.ts";

export const VAULT_NAMES = ["GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_OAUTH_REFRESH_TOKEN"] as const;
/** The code with which the vault's storm breaker refuses. */
const STORM = 75;
/** Longer than the vault waits for a person. */
const VAULT_WAIT_MS = 180_000;
const GOOGLE_WAIT_MS = 15_000;
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** The sign-in of the account cannot be used, so nothing is asked. One sentence, without any value. */
export class SignInError extends RunStoppedError {
  constructor(
    message: string,
    readonly exitCode = 1,
    /** Google refused it, or it is of another address: only a new consent helps. */
    readonly needsConsent = false,
  ) {
    super(message);
    this.name = "SignInError";
  }
}

/** Always the owner's own command, never another one of that name on PATH. */
const vaultPath = () => join(homedir(), ".local", "bin", "vault");
const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Before the vault is asked: it is here, and no older sign-in lies on the disk, where nobody would notice it. */
export function assertVaultOnly(account: string): void {
  const file = getTokenPath(signInOf(account));
  const left = [file, join(dirname(file), `${signInOf(account)}.app-credentials.json`)].find(isThere);
  if (left) throw new SignInError(`Not signed in: this account takes its sign-in from the vault, but an older one lies on the disk. The owner must remove this file: ${left}`);
  if (!isThere(vaultPath())) throw new SignInError("Not signed in: this account takes its sign-in from the vault, and this computer has no vault command (~/.local/bin/vault).");
}

/** Without the three values, which could stand in for ones that the scope lacks, and without what leads to another vault. */
function vaultEnv(why: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, VAULT_WHY: why };
  for (const name of [...VAULT_NAMES, "VAULT_DATA_DIR", "VAULT_EXTRA_DATA_DIRS", "VAULT_SOPS_CONFIG"]) delete env[name];
  return env;
}

/** Runs the vault once. What it says to a person goes to stderr as it is; its answer comes back through a pipe. */
async function vault(args: string[], why: string, input?: string): Promise<{ code: number; out: string }> {
  const p = Bun.spawn([vaultPath(), ...args], { env: vaultEnv(why), stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "inherit" });
  const timer = setTimeout(() => p.kill(), VAULT_WAIT_MS);
  try {
    const out = await new Response(p.stdout).text();
    return { code: await p.exited, out };
  } finally {
    clearTimeout(timer);
  }
}
const failed = (code: number, scope: string) =>
  code === STORM
    ? new SignInError("Not signed in: the vault refuses for now, because it was asked too often (its storm breaker). Do not try again; tell the owner.", STORM)
    : new SignInError(`Not signed in: the vault did not give the scope ${scope} (it ended with code ${code}). Nothing was tried again.`);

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
/** The three values, each empty when the scope lacks it. `printf` is a part of the shell, so none becomes an argument. */
export async function readVault(account: string, { scope }: VaultSetting): Promise<VaultValues> {
  const { code, out } = await vault(["run", scope, "--", "/bin/sh", "-c", `printf '%s\\n' ${VAULT_NAMES.map((n) => `"$${n}"`).join(" ")}`], `sign in to Gmail as ${account}`);
  if (code !== 0) throw failed(code, scope);
  const lines = out.split("\n");
  if (lines.length !== VAULT_NAMES.length + 1) throw new SignInError(`Not signed in: the vault's answer for the scope ${scope} has another form than expected.`);
  const [id = "", secret = "", refresh = ""] = lines.map((l) => l.trim());
  return { id, secret, refresh };
}
/** Hands the three values to the vault, all or none. False: it did not confirm that they are stored. */
export async function writeVault({ scope }: VaultSetting, v: VaultValues): Promise<boolean> {
  const [id, secret, refresh] = VAULT_NAMES;
  return (await vault(["set", "--stdin", "--json", scope], "store a Gmail sign-in", JSON.stringify({ [id]: v.id, [secret]: v.secret, [refresh]: v.refresh }))).code === 0;
}

interface GoogleTokens {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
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

/** The address in Google's ID token. It came straight from Google over TLS, so its signature needs no check. */
export function addressIn(tokens: GoogleTokens): string | undefined {
  try {
    const { email } = JSON.parse(Buffer.from(String(tokens.id_token).split(".")[1] ?? "", "base64url").toString("utf-8")) as { email?: unknown };
    return typeof email === "string" && email.includes("@") ? email : undefined;
  } catch {
    return undefined;
  }
}
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export interface SignedIn extends VaultValues {
  access: string;
  /** When the access token ends, in ms. */
  until: number;
  address: string;
}
/** Signs in with these values, and only as the address of the setting. */
export async function signInWith(v: VaultValues, setting: VaultSetting): Promise<SignedIn> {
  const missing = VAULT_NAMES.filter((_n, i) => ![v.id, v.secret, v.refresh][i]);
  if (missing.length > 0) throw new SignInError(`Not signed in: the scope ${setting.scope} holds no ${missing.join(" and no ")}. The owner has to run \`gmail auth\` for this account in a terminal.`, 1, true);
  const tokens = await askGoogle({ client_id: v.id, client_secret: v.secret, refresh_token: v.refresh, grant_type: "refresh_token" });
  if (typeof tokens.access_token !== "string" || !tokens.access_token) throw new SignInError("Not signed in: Google's answer to the sign-in holds no access. Try again later.");
  const address = addressIn(tokens);
  if (!address) throw new SignInError("Not signed in: the sign-in in the vault does not say which address it belongs to. The owner has to run `gmail auth` for this account in a terminal.", 1, true);
  if (!sameAddress(address, setting.address)) throw new SignInError("Not signed in: the sign-in in the vault belongs to another address than gmail-routes.json names for this account.", 1, true);
  return { ...v, access: tokens.access_token, until: Date.now() + (Number(tokens.expires_in) || 0) * 1000, address };
}

const runs = new Map<string, Promise<SignedIn>>();
/** The sign-in of an account from the vault, once in a run; undefined for an account that has it on the disk. */
export function vaultSignIn(account: string): Promise<SignedIn> | undefined {
  const setting = vaultOf(account);
  if (!setting) return undefined;
  const known = runs.get(account);
  if (known) return known;
  const run = (async () => {
    assertVaultOnly(account);
    return signInWith(await readVault(account, setting), setting);
  })();
  runs.set(account, run); // a failed one too: it is never tried again
  return run;
}
