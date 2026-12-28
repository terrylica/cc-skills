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
 * Imports only Node built-ins, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ROUTES = ["direct", "google-mcp"] as const;
export type Route = (typeof ROUTES)[number];
export const ROUTES_ENV = "GMAIL_ROUTES_FILE";

export class RouteConfigError extends Error {}

/**
 * An account's name, which is also the name of its sign-in file. Another way to write the same file (./home,
 * x/../home) would miss the account's route and still use its sign-in, so only a plain name is accepted.
 */
export function plainAccount(name: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/.test(name)) throw new RouteConfigError("an account is named by letters, digits and _ . @ + - only, without a path; nothing is sent to Gmail");
  return name;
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
  for (const [account, route] of Object.entries(routes)) {
    plainAccount(account);
    if (!ROUTES.includes(route as Route)) throw new RouteConfigError(`${path}: the route of ${account} must be one of: ${ROUTES.join(", ")}`);
  }
  return routes as Record<string, Route>;
}

export function routeOf(account: string): Route {
  const routes = readRoutes();
  if (Object.hasOwn(routes, plainAccount(account))) return routes[account]!;
  // The file system of a Mac takes HOME.json for home.json.
  if (Object.keys(routes).some((a) => a.toLowerCase() === account.toLowerCase())) throw new RouteConfigError("the account routes write this account's name with other capitals; use the same name in both places");
  return "direct";
}

/** Whether any account uses Google's MCP server: a tool that was not told the account must then ask for it. */
export const anyGoogleMcp = (): boolean => Object.values(readRoutes()).includes("google-mcp");
