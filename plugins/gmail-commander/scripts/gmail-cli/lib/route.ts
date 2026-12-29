/**
 * How an account reaches Gmail: `direct` (Gmail's REST API) or `google-mcp` (Google's Gmail MCP server,
 * which Google's terms require of agents on personal accounts from 2027-02-01).
 *
 * The route is a setting, never a guess. ~/.claude/tools/gmail-routes.json (or GMAIL_ROUTES_FILE) maps an
 * account, by the name of its sign-in (GMAIL_OP_UUID, or --account), to a route:
 *
 *   { "my-personal-account": "google-mcp" }
 *
 * No file, or an account it does not name: direct. A file that cannot be read or holds anything else
 * stops every program, because the wrong route could break Google's terms for that account.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getTokensDir } from "./config.ts";

export const ROUTES = ["direct", "google-mcp"] as const;
export type Route = (typeof ROUTES)[number];
export const ROUTES_ENV = "GMAIL_ROUTES_FILE";

export class RouteConfigError extends Error {}

/** The names in the routes file: each is also the name of a sign-in file, so a path or odd sign is a mistake. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/;

/** Whether two account names lead to one sign-in file: ./home and home, on a Mac also HOME and home, or a link. */
function sameSignIn(a: string, b: string): boolean {
  const [x, y] = [a, b].map((name) => resolve(getTokensDir(), `${name}.json`)) as [string, string];
  if (x.toLowerCase() === y.toLowerCase()) return true;
  try {
    return realpathSync(x) === realpathSync(y);
  } catch {
    return false; // one of them does not exist
  }
}

function readRoutes(): Record<string, Route> {
  const set = process.env[ROUTES_ENV];
  const path = set || join(homedir(), ".claude", "tools", "gmail-routes.json");
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !set) return {};
    throw new RouteConfigError(`${path}: the account routes cannot be read; nothing is sent to Gmail until this is fixed`);
  }
  let routes: unknown;
  try {
    routes = JSON.parse(text);
  } catch {
    throw new RouteConfigError(`${path}: is not JSON; nothing is sent to Gmail until this is fixed`);
  }
  if (!routes || typeof routes !== "object" || Array.isArray(routes)) throw new RouteConfigError(`${path}: must be one object that maps accounts to routes`);
  const seen = new Set<string>();
  for (const [account, route] of Object.entries(routes)) {
    if (!PLAIN_NAME.test(account)) throw new RouteConfigError(`${path}: an account is named by letters, digits and _ . @ + - only, without a path`);
    if (seen.has(account.toLowerCase())) throw new RouteConfigError(`${path}: names ${account} twice, with other capitals`);
    seen.add(account.toLowerCase());
    if (!ROUTES.includes(route as Route)) throw new RouteConfigError(`${path}: the route of ${account} must be one of: ${ROUTES.join(", ")}`);
  }
  return routes as Record<string, Route>;
}

export function routeOf(account: string): Route {
  const routes = readRoutes();
  if (Object.hasOwn(routes, account)) return routes[account]!;
  // Written another way, the name would miss the route and still use that account's sign-in.
  const meant = Object.keys(routes).find((a) => routes[a] === "google-mcp" && sameSignIn(a, account));
  if (meant) throw new RouteConfigError(`this is the sign-in of ${meant}, which uses Google's MCP connection: name the account ${meant}`);
  return "direct";
}

/** Whether any account uses Google's MCP server: a tool that was not told the account must then ask for it. */
export const anyGoogleMcp = (): boolean => Object.values(readRoutes()).includes("google-mcp");
