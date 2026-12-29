#!/usr/bin/env bun
/**
 * gmail-accounts — read-only report on the cached Gmail OAuth tokens: which mailbox each token
 * actually owns, which send-as aliases it may use (and which one is the DEFAULT), and when the
 * access token expires. Never prints a token.
 *
 * This is the sanctioned way to look inside ~/.claude/tools/gmail-tokens/. gmail-send-guard denies
 * cat/jq/python reads of that directory, because the files are bearer credentials for whole mailboxes.
 *
 * Why the DEFAULT alias matters: Gmail fills in the From line of any message sent without one from
 * the account's default send-as identity. On 2026-10-08 a raw send went out under the wrong identity
 * on two accounts for exactly that reason. Check the default before staging anything, and pass
 * --from to gmail-draft.ts whenever the default is not the identity you mean.
 *
 * Usage:
 *   bun gmail-accounts.ts                  # every cached account
 *   bun gmail-accounts.ts --account <id>   # one account (token base name)
 *   bun gmail-accounts.ts --json           # machine-readable
 *
 * It does not refresh tokens. An expired access token is reported as such; run any gmail CLI
 * command for that account (or wait for the hourly refresher) and re-run.
 */

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getTokenPath } from "./gmail-cli/lib/config.ts";
import { routeOf, vaultOf, type Route } from "./gmail-cli/lib/route.ts";
import { assertNothingPrints } from "./gmail-cli/lib/start-program.ts";
import { ArgumentError, atMost, readArguments } from "./gmail-cli/lib/arguments.ts";

const TOKENS_DIR = join(homedir(), ".claude", "tools", "gmail-tokens");
const API = "https://gmail.googleapis.com/gmail/v1/users/me";

interface SavedToken {
  access_token?: string;
  scope?: string;
  expiry_date?: number;
}
interface SendAs {
  sendAsEmail: string;
  displayName?: string;
  isDefault?: boolean;
  verificationStatus?: string;
}
interface AccountReport {
  account: string;
  status: "ok" | "expired" | "unreadable" | "error";
  mailbox?: string;
  expiresInMinutes?: number;
  scopes?: string[];
  sendAs?: {
    email: string;
    displayName: string;
    isDefault: boolean;
    verification: string;
  }[];
  error?: string;
}

function parseArgs(argv: string[]): { account?: string; json: boolean } {
  try {
    const given = readArguments(argv, { account: { value: "a token base name" }, json: {}, help: { short: "h" } });
    if (given.has("help")) {
      console.log("usage: gmail-accounts.ts [--account <id>] [--json]");
      process.exit(0);
    }
    atMost(0, given.words);
    const account = given.one("account");
    return { json: given.has("json"), ...(account ? { account } : {}) };
  } catch (e) {
    if (!(e instanceof ArgumentError)) throw e;
    console.error(e.message);
    process.exit(2);
  }
}

/** Token base names: <id>.json, excluding app credentials and backups. */
function listAccounts(): string[] {
  let names: string[];
  try {
    names = readdirSync(TOKENS_DIR);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json") && !n.endsWith(".app-credentials.json"))
    .map((n) => n.slice(0, -".json".length))
    .toSorted();
}

async function getJson<T>(url: string, token: string): Promise<T> {
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url.replace(API, "")}`);
  return (await r.json()) as T;
}

async function report(account: string): Promise<AccountReport> {
  let tok: SavedToken;
  let route: Route;
  try {
    route = routeOf(account);
    const vault = vaultOf(account);
    // Only the setting is shown: asking the vault here, for one account after the other, could mean one prompt each.
    if (vault) return { account, status: "unreadable", error: `its sign-in is in the scope ${vault.scope} of the vault, for ${vault.address}; the owner proves it with \`gmail auth\` in a terminal` };
    tok = JSON.parse(
      readFileSync(getTokenPath(account), "utf8"),
    ) as SavedToken;
  } catch (e) {
    return { account, status: "unreadable", error: (e as Error).message };
  }
  const scopes = (tok.scope ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s.replace("https://www.googleapis.com/auth/", ""));
  const expiresInMinutes = tok.expiry_date
    ? Math.round((tok.expiry_date - Date.now()) / 60_000)
    : undefined;
  if (
    !tok.access_token ||
    (expiresInMinutes !== undefined && expiresInMinutes <= 0)
  ) {
    return { account, status: "expired", scopes, expiresInMinutes };
  }
  if (route === "google-mcp") {
    // Google's MCP server names neither the mailbox nor its sender addresses, and this account's agents may use nothing else.
    return { account, status: "ok", scopes, expiresInMinutes, error: "uses Google's MCP connection, which does not tell the mailbox or its sender addresses; every draft is made from the mailbox's own address" };
  }
  try {
    const profile = await getJson<{ emailAddress: string }>(
      `${API}/profile`,
      tok.access_token,
    );
    const base: AccountReport = {
      account,
      status: "ok",
      mailbox: profile.emailAddress,
      scopes,
      expiresInMinutes,
    };
    try {
      const sa = await getJson<{ sendAs?: SendAs[] }>(
        `${API}/settings/sendAs`,
        tok.access_token,
      );
      base.sendAs = (sa.sendAs ?? []).map((s) => ({
        email: s.sendAsEmail,
        displayName: s.displayName ?? "",
        isDefault: Boolean(s.isDefault),
        verification:
          s.verificationStatus ??
          (s.sendAsEmail === profile.emailAddress ? "primary" : "unknown"),
      }));
    } catch (e) {
      base.error = `send-as list unavailable: ${(e as Error).message}`;
    }
    return base;
  } catch (e) {
    return {
      account,
      status: "error",
      scopes,
      expiresInMinutes,
      error: (e as Error).message,
    };
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  try {
    assertNothingPrints();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const accounts = args.account ? [args.account] : listAccounts();
  if (accounts.length === 0) {
    console.error(`no cached Gmail tokens in ${TOKENS_DIR}`);
    process.exit(1);
  }
  const reports = await Promise.all(accounts.map(report));
  if (args.json) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }
  for (const r of reports) {
    const exp =
      r.expiresInMinutes === undefined
        ? ""
        : ` (access token ${r.expiresInMinutes > 0 ? `expires in ${r.expiresInMinutes} min` : "expired"})`;
    console.log(`${r.account} → ${r.mailbox ?? r.status}${exp}`);
    if (r.scopes?.length) console.log(`  scopes: ${r.scopes.join(", ")}`);
    for (const s of r.sendAs ?? []) {
      const name = s.displayName ? `"${s.displayName}" ` : "";
      console.log(
        `  send-as: ${name}<${s.email}>  ${s.verification}${s.isDefault ? "  DEFAULT (used when no From line is set)" : ""}`,
      );
    }
    if (r.error) console.log(`  note: ${r.error}`);
  }
}

await main();
