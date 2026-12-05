/**
 * Where the OAuth client (client_id, client_secret) comes from, and how the consent page is opened.
 *
 * The 1Password item named by GMAIL_OP_UUID stays the default. Two explicit sources come first, so a machine
 * without 1Password (a Linux host has no 1Password desktop app; `op` there needs a service-account token) can supply
 * the client from whatever secret store it has, for example `vault run <scope> -- gmail list`:
 *
 *   1. GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET, both set.
 *   2. GMAIL_OAUTH_CLIENT_FILE: the client JSON Google Cloud Console downloads ({"installed": {...}} or
 *      {"web": {...}}), or a bare {"client_id": ..., "client_secret": ...}.
 *
 * Neither is written to disk. Pure functions only; auth.ts does the I/O.
 */

export interface OAuthClient {
  client_id: string;
  client_secret: string;
}

export type ClientSource =
  | { kind: "client"; client: OAuthClient; source: "env" | "file" }
  | { kind: "none" }
  | { kind: "error"; reason: string };

type Env = Record<string, string | undefined>;

export const ENV_CLIENT_ID = "GMAIL_OAUTH_CLIENT_ID";
export const ENV_CLIENT_SECRET = "GMAIL_OAUTH_CLIENT_SECRET";
export const ENV_CLIENT_FILE = "GMAIL_OAUTH_CLIENT_FILE";

/** The client from the environment: both variables, one of them (an error), or neither. */
export function clientFromEnv(env: Env): ClientSource {
  const id = env[ENV_CLIENT_ID]?.trim();
  const secret = env[ENV_CLIENT_SECRET]?.trim();
  if (id && secret) return { kind: "client", client: { client_id: id, client_secret: secret }, source: "env" };
  if (id || secret) {
    return { kind: "error", reason: `${ENV_CLIENT_ID} and ${ENV_CLIENT_SECRET} must be set together` };
  }
  return { kind: "none" };
}

/** The client from the text of a client JSON file. */
export function clientFromJsonText(text: string, path: string): ClientSource {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { kind: "error", reason: `${ENV_CLIENT_FILE} ${path} is not JSON` };
  }
  const root = (data ?? {}) as Record<string, unknown>;
  const inner = (root.installed ?? root.web ?? root) as Record<string, unknown>;
  const id = typeof inner.client_id === "string" ? inner.client_id.trim() : "";
  const secret = typeof inner.client_secret === "string" ? inner.client_secret.trim() : "";
  if (!id || !secret) {
    return { kind: "error", reason: `${ENV_CLIENT_FILE} ${path} has no client_id and client_secret` };
  }
  return { kind: "client", client: { client_id: id, client_secret: secret }, source: "file" };
}

/** What to tell someone whose 1Password lookup could not run, naming every other source. */
export function noOnePasswordHint(platform: NodeJS.Platform = process.platform): string {
  const op =
    platform === "darwin"
      ? "install the 1Password CLI (brew install 1password-cli) and sign in, or export OP_SERVICE_ACCOUNT_TOKEN"
      : "install the 1Password CLI and export OP_SERVICE_ACCOUNT_TOKEN (there is no 1Password desktop app here to sign it in)";
  return (
    `Supply the OAuth client one of three ways: set ${ENV_CLIENT_ID} and ${ENV_CLIENT_SECRET} ` +
    `(e.g. from your own secret store: vault run <scope> -- gmail ...), set ${ENV_CLIENT_FILE} to the client JSON ` +
    `Google Cloud Console downloads, or ${op}.`
  );
}

/**
 * The command that opens a URL in this machine's browser, or undefined when there is none to open it in
 * (Linux without a graphical session, or without xdg-open). macOS keeps `open`.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform,
  env: Env,
  which: (cmd: string) => string | null | undefined,
): string[] | undefined {
  if (platform === "darwin") return ["open", url];
  // Not Windows: `cmd /c start` would cut a consent URL at its first `&`.
  if (platform !== "linux" && !platform.endsWith("bsd")) return undefined;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined;
  const opener = which("xdg-open");
  return opener ? [opener, url] : undefined;
}

/** How to finish consent from another machine when this one cannot show a browser (an SSH session). */
export function remoteConsentHint(port: number): string {
  return (
    `If no browser opened here (an SSH session), open the URL above on your own computer after forwarding the callback port: ` +
    `ssh -L ${port}:localhost:${port} <this-host>, then keep that session open until the CLI says the token is saved.`
  );
}

/**
 * A cached or stored client pair, or null unless both client_id and client_secret are non-empty strings.
 *
 * Why (2026-12-05): two token bases held a 2-byte app-credentials cache, `{}`, written when their 1Password item had
 * no client_id or client_secret fields. The cache was returned because `{}` is truthy, client_id was undefined, and
 * the CLI opened a consent URL with no client_id ("Error 400: invalid_request, Missing required parameter: client_id")
 * in the owner's own Chrome, from a non-interactive agent loop.
 */
export function validClientPair(data: unknown): OAuthClient | null {
  if (!data || typeof data !== "object") return null;
  const { client_id, client_secret } = data as Record<string, unknown>;
  if (typeof client_id !== "string" || typeof client_secret !== "string") return null;
  const id = client_id.trim();
  const secret = client_secret.trim();
  return id && secret ? { client_id: id, client_secret: secret } : null;
}

/** The labels a 1Password item must carry, with non-empty values, to yield an OAuth client. */
export const REQUIRED_OP_FIELDS = ["client_id", "client_secret"] as const;

export type OpItemClient =
  | { kind: "client"; client: OAuthClient; fields: Record<string, string> }
  | { kind: "error"; reason: string };

/**
 * The OAuth client from the JSON of `op item get <uuid> --format json`. A missing or empty client_id or client_secret
 * is an error naming the item and the missing labels, never a client: the caller must not cache or use it. The error
 * names labels only, never a value.
 */
export function clientFromOpItem(item: unknown, uuid: string): OpItemClient {
  const fields: Record<string, string> = {};
  const list = (item as { fields?: unknown } | null)?.fields;
  for (const field of Array.isArray(list) ? list : []) {
    const f = field as { label?: unknown; id?: unknown; value?: unknown };
    const key = typeof f.label === "string" && f.label ? f.label : typeof f.id === "string" ? f.id : "";
    if (key && typeof f.value === "string" && f.value.trim()) fields[key] = f.value.trim();
  }
  const missing = REQUIRED_OP_FIELDS.filter((label) => !fields[label]);
  if (missing.length > 0) {
    return {
      kind: "error",
      reason:
        `1Password item ${uuid} has no usable ${missing.join(" or ")} (missing or empty field${missing.length > 1 ? "s" : ""}: ` +
        `${missing.join(", ")}). Add the OAuth client's ${missing.join(" and ")} to that item, or supply the client another way. ` +
        `Nothing was cached.`,
    };
  }
  return { kind: "client", client: { client_id: fields.client_id!, client_secret: fields.client_secret! }, fields };
}

/** The opt-in that lets a non-interactive process open a consent page anyway. */
export const ENV_ALLOW_BROWSER_CONSENT = "GMAIL_ALLOW_BROWSER_CONSENT";

/** Whether this process may open a browser consent page: a terminal on stdin, or the explicit opt-in set to 1. */
export function browserConsentAllowed(isTTY: boolean | undefined, env: Env): boolean {
  return isTTY === true || env[ENV_ALLOW_BROWSER_CONSENT]?.trim() === "1";
}

/**
 * Why consent was refused in a non-interactive process, and how the operator completes it: the CLI's `auth` command in
 * Orca's floating terminal (orca-tools floating-terminal skill), which is a real TTY the operator can see.
 */
export function nonInteractiveConsentMessage(base: string): string {
  const auth = `env GMAIL_OP_UUID=${base} bun "$(cc-plugin-root gmail-commander)/scripts/gmail-cli/cli.ts" auth`;
  return (
    `Gmail account ${base} has no saved token and needs browser consent, but this process is not interactive ` +
    `(stdin is not a terminal), so no consent page was generated or opened.\n` +
    `  The operator completes it in Orca's floating terminal:\n` +
    `    "$(cc-plugin-root orca-tools)/skills/floating-terminal/scripts/orca-float" run --title "Gmail consent: ${base}" -- ${auth}\n` +
    `  Without Orca, the operator runs this in their own terminal: ${auth}\n` +
    `  To allow consent from a non-interactive process anyway, set ${ENV_ALLOW_BROWSER_CONSENT}=1.`
  );
}

/** Refuses to build a consent URL for a client with an empty client_id or client_secret. Names fields, never values. */
export function assertConsentableClient(client: { client_id?: unknown; client_secret?: unknown }, base: string): void {
  const missing = REQUIRED_OP_FIELDS.filter((k) => typeof client[k] !== "string" || !(client[k] as string).trim());
  if (missing.length > 0) {
    throw new Error(
      `Gmail account ${base}: the OAuth client has an empty ${missing.join(" and ")}, so no consent page was generated or opened.`,
    );
  }
}
