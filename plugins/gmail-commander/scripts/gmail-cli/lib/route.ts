/**
 * How an account reaches Gmail: `direct` (Gmail's REST API) or `google-mcp` (Google's Gmail MCP server,
 * which Google's terms require of agents on personal accounts from 2027-02-01).
 *
 * The route is a setting, never a guess. ~/.claude/tools/gmail-routes.json (or GMAIL_ROUTES_FILE) maps an
 * account, by the name of its sign-in (GMAIL_OP_UUID, or --account), to a route:
 *
 *   { "my-personal-account": "google-mcp" }
 *
 * An account on `google-mcp` can also carry the limit of its Google Cloud project, which has to be a project of its own:
 *
 *   { "my-personal-account": { "route": "google-mcp", "requests_a_day": 50000 } }
 *
 * No file, or an account it does not name: direct. A file that cannot be read or holds anything else
 * stops every program, because the wrong route could break Google's terms for that account.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getTokenPath } from "./config.ts";

export const ROUTES = ["direct", "google-mcp"] as const;
export type Route = (typeof ROUTES)[number];
export const ROUTES_ENV = "GMAIL_ROUTES_FILE";

export class RouteConfigError extends Error {}

/** What Google allows a project a day when nothing is set, and the least that can be set. */
export const DAY_LIMIT = 5000;
const LEAST_LIMIT = 1000;
interface Setting {
  route: Route;
  /** Google's limit for the project of this account. */
  limit: number;
}

/** The names in the routes file: each is also the name of a sign-in file, so a path or odd sign is a mistake. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/;

/** Whether two account names lead to one sign-in file: ./home or /home and home, on a Mac also HOME and home, or a link. */
function sameSignIn(a: string, b: string): boolean {
  const [x, y] = [getTokenPath(a), getTokenPath(b)];
  if (x.toLowerCase() === y.toLowerCase()) return true;
  try {
    return realpathSync(x) === realpathSync(y);
  } catch {
    return false; // one of them does not exist
  }
}

function settingOf(v: unknown): Setting | undefined {
  if (ROUTES.includes(v as Route)) return { route: v as Route, limit: DAY_LIMIT };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const { route, requests_a_day: limit, ...more } = v as { route?: unknown; requests_a_day?: unknown };
  if (route !== "google-mcp" || !Number.isSafeInteger(limit) || (limit as number) < LEAST_LIMIT || Object.keys(more).length > 0) return undefined;
  return { route, limit: limit as number };
}

function readRoutes(): Record<string, Setting> {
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
  const out = Object.create(null) as Record<string, Setting>; // no name can mean anything else here
  for (const [account, route] of Object.entries(routes)) {
    if (!PLAIN_NAME.test(account)) throw new RouteConfigError(`${path}: an account is named by letters, digits and _ . @ + - only, without a path`);
    if (seen.has(account.toLowerCase())) throw new RouteConfigError(`${path}: names ${account} twice, with other capitals`);
    seen.add(account.toLowerCase());
    const setting = settingOf(route);
    if (!setting) throw new RouteConfigError(`${path}: the route of ${account} must be one of: ${ROUTES.join(", ")}; or {"route": "google-mcp", "requests_a_day": N} with a whole number from ${LEAST_LIMIT} up`);
    out[account] = setting;
  }
  return out;
}

export function routeOf(account: string): Route {
  const routes = readRoutes();
  if (Object.hasOwn(routes, account)) return routes[account]!.route;
  // Written another way, the name would miss the route and still use that account's sign-in.
  const meant = Object.keys(routes).find((a) => routes[a]!.route === "google-mcp" && sameSignIn(a, account));
  if (meant) throw new RouteConfigError(`this is the sign-in of ${meant}, which uses Google's MCP connection: name the account ${meant}`);
  return "direct";
}

/** Whether any account uses Google's MCP server: a tool that was not told the account must then ask for it. */
export const anyGoogleMcp = (): boolean => Object.values(readRoutes()).some((s) => s.route === "google-mcp");

/** The requests a day that Google allows the project of this account. */
export function dayLimitOf(account: string): number {
  const routes = readRoutes();
  return Object.hasOwn(routes, account) ? routes[account]!.limit : DAY_LIMIT;
}
