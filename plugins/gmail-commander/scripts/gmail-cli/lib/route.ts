/**
 * How an account reaches Gmail: `direct` (Gmail's REST API) or `google-mcp` (Google's Gmail MCP server,
 * which Google's terms require of AI agents from 2027-02-01, on personal and company accounts; docs/google-mcp-route.md).
 *
 * The route is a setting, never a guess. ~/.claude/tools/gmail-routes.json maps an
 * account, by the name of its sign-in (GMAIL_OP_UUID, or --account), to a route:
 *
 *   { "my-personal-account": "google-mcp" }
 *
 * An account on `google-mcp` can also carry the limit of its Google Cloud project, which has to be a project of its own:
 *
 *   { "my-personal-account": { "route": "google-mcp", "requests_a_day": 50000 } }
 *
 * and says what kind of mailbox it is, "personal" or "workspace", because Google can leave out mail of a Workspace
 * account without a sign of it (docs/google-mcp-route.md). An account that does not say it counts as one where that
 * can happen:
 *
 *   { "my-personal-account": { "route": "google-mcp", "mailbox": "personal" } }
 *
 * A list of a Workspace account counts as complete only while a person says so, up to a date:
 *
 *   { "my-work-account": { "route": "google-mcp", "mailbox": "workspace", "lists_complete_until": "2027-03-29" } }
 *
 * Either route can carry closed labels: a conversation with one of them is never shown (closed-labels.ts):
 *
 *   { "my-work-account": { "route": "direct", "closed_labels": ["Owner only", "Projects/Quiet"] } }
 *
 * and folders: then the programs work for it only when they are started inside one of them, by the real path:
 *
 *   { "my-work-account": { "route": "direct", "folders": ["~/projects/office"] } }
 *
 * and drop rules: single messages from or to these addresses are left out, and counted (drop-rules.ts):
 *
 *   { "my-work-account": { "route": "direct", "drop": { "from": ["news@example.com"], "to": ["team@example.org"] } } }
 *
 * and, on google-mcp, the owner's own addresses. Mail with a file from somebody who also stands in a conversation that a
 * `visible-address` line closes stays closed (google-mcp.ts), and the owner stands in all of them:
 *
 *   { "my-personal-account": { "route": "google-mcp", "own_addresses": ["me@example.com", "my.alias@example.com"] } }
 *
 * and a scope of the owner's `vault` command that holds the sign-in, with the address that it must belong to. Such an
 * account has no sign-in file (vault-sign-in.ts), and only the standard file can say so:
 *
 *   { "my-work-account": { "route": "direct", "sign_in_from": "gmail-work", "address": "me@example.com" } }
 *
 * An entry can also be a READER: it has no sign-in of its own, uses that of the account it names, and sees only the
 * conversations in which one of its addresses can be read. They stand on `visible-address` lines of the private-address
 * list, so for that account the same conversations are closed (`forReader`, private-addresses.ts):
 *
 *   { "work-reader": { "sign_in": "my-work-account", "reads_visible": ["desk@example.com"], "folders": ["~/a/bot"] } }
 *
 * All settings of the account count for its reader, but for the folders: a reader has to name its own. Only the standard
 * file can hold a reader, and for it the route and the kind of mailbox count as they stand there.
 *
 * GMAIL_ROUTES_FILE names a further file, for a deployment. For an account that both name, its route and its limit count
 * there, and what closes mail counts from both: no variable switches off a protection of the standard file.
 *
 * No file, or an account it does not name: direct. A file that cannot be read or holds anything else
 * stops every program, because the wrong route could break Google's terms for that account.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { getTokenPath } from "./config.ts";
import type { DropSetting } from "./drop-rules.ts";
import { BARE_ADDRESS } from "./private-addresses.ts";
import { nothingAt, standardFile } from "./standard-folder.ts";

export const ROUTES = ["direct", "google-mcp"] as const;
export type Route = (typeof ROUTES)[number];
export const ROUTES_ENV = "GMAIL_ROUTES_FILE";

export class RouteConfigError extends Error {}

/** What Google allows a project a day when nothing is set, and the least that can be set. */
export const DAY_LIMIT = 5000;
const LEAST_LIMIT = 1000;
/** Where the vault keeps the sign-in of an account, and the address that it must belong to. */
export interface VaultSetting {
  scope: string;
  address: string;
}
interface Setting {
  route: Route;
  /** Google's limit for the project of this account. */
  limit: number;
  /** Names of labels, as Gmail writes them. */
  closed: readonly string[];
  /** Addresses whose single messages are left out. */
  drop?: DropSetting | undefined;
  /** The folders that the account is limited to; none: it works everywhere. */
  folders?: readonly string[] | undefined;
  /** On google-mcp: what the account says it is. */
  kind?: MailboxKind | undefined;
  /** On google-mcp: the addresses that the owner writes from. */
  own?: readonly string[] | undefined;
  /** On google-mcp: the address from which Google makes every draft, the default sender of the mailbox. */
  draftsFrom?: string | undefined;
  /** Set for a reader: whose sign-in it uses, and the addresses whose conversations it sees. */
  reader?: { signIn: string; reads: readonly string[] } | undefined;
  /** The last day, in UTC, on which the lists of a Workspace account count as complete. */
  completeUntil?: string | undefined;
  /** Set when the sign-in is in the vault, and never on the disk. */
  vault?: VaultSetting | undefined;
}
/** Google: "Saved permissions expire automatically after 90 days" (mcp-elicitation guide, read 2026-12-29). */
export const PERMISSION_DAYS = 90;
const DAY_MS = 86_400_000;
const KINDS = ["personal", "workspace"] as const;
/** A personal Google account, or one of a Workspace organisation. */
export type MailboxKind = (typeof KINDS)[number];

/** The names in the routes file: each is also the name of a sign-in file, so a path or odd sign is a mistake. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/;

/** A scope of the vault. It becomes an argument, so it can never look like a flag or a path. */
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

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

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) === v;
const isFilled = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.trim() !== "");
/** In full or with `~/`, and without `..`: that would be worked out before links are followed, and lead beside the folder that was meant. */
const isFolder = (f: string) => (isAbsolute(f) || f.startsWith("~/")) && !f.split(/[\\/]/).includes("..");

/** Whether this program was started inside one of the folders, by real paths only. Throws unless each of them is a folder that exists. */
function startedInside(account: string, folders: readonly string[]): boolean {
  const real = folders.map((f) => {
    try {
      const folder = realpathSync(f.startsWith("~/") ? join(homedir(), f.slice(2)) : f);
      if (statSync(folder).isDirectory()) return folder;
    } catch {
      // Named below.
    }
    throw new RouteConfigError(`${account} is not used: a folder that gmail-routes.json limits the account to does not exist, or cannot be looked into`);
  });
  const here = realpathSync(".");
  return real.some((folder) => {
    const way = relative(folder, here);
    return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
  });
}

function dropOf(v: unknown): DropSetting | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const { from, to, ...more } = v as { from?: unknown; to?: unknown };
  const given = [from, to].filter((x) => x !== undefined);
  if (given.length === 0 || Object.keys(more).length > 0 || !given.every((x) => isFilled(x) && x.every((a) => BARE_ADDRESS.test(a)))) return undefined;
  return { from: (from as string[] | undefined) ?? [], to: (to as string[] | undefined) ?? [] };
}

/** Both or none, each in its form. Undefined when it is anything else. */
const vaultIn = (scope: unknown, address: unknown): VaultSetting | undefined =>
  typeof scope === "string" && SCOPE.test(scope) && typeof address === "string" && BARE_ADDRESS.test(address) ? { scope, address } : undefined;

function settingOf(v: unknown): Setting | undefined {
  if (ROUTES.includes(v as Route)) return { route: v as Route, limit: DAY_LIMIT, closed: [] };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const { route, requests_a_day: limit, closed_labels: closed, mailbox: kind, folders, drop: dropped, own_addresses: own, drafts_from: draftsFrom, lists_complete_until: until, sign_in_from: scope, address, ...more } = v as { drafts_from?: unknown; sign_in_from?: unknown; address?: unknown; own_addresses?: unknown; mailbox?: unknown; lists_complete_until?: unknown; drop?: unknown; folders?: unknown; route?: unknown; requests_a_day?: unknown; closed_labels?: unknown };
  if (!ROUTES.includes(route as Route) || [limit, closed, kind, folders, dropped, own, draftsFrom, scope].every((x) => x === undefined) || Object.keys(more).length > 0) return undefined;
  if (limit !== undefined && (route !== "google-mcp" || !Number.isSafeInteger(limit) || (limit as number) < LEAST_LIMIT)) return undefined;
  if (kind !== undefined && (route !== "google-mcp" || !KINDS.includes(kind as MailboxKind))) return undefined;
  if (closed !== undefined && !isFilled(closed)) return undefined;
  if (own !== undefined && !(route === "google-mcp" && isFilled(own) && own.every((a) => BARE_ADDRESS.test(a)))) return undefined;
  if (folders !== undefined && !(isFilled(folders) && folders.every(isFolder))) return undefined;
  if (draftsFrom !== undefined && !(route === "google-mcp" && typeof draftsFrom === "string" && BARE_ADDRESS.test(draftsFrom))) return undefined;
  if (until !== undefined && (kind !== "workspace" || !isDay(until))) return undefined;
  const drop = dropOf(dropped);
  if (dropped !== undefined && !drop) return undefined;
  const vault = vaultIn(scope, address);
  if ((scope !== undefined || address !== undefined) && !vault) return undefined;
  return { route: route as Route, vault, own: own as string[] | undefined, draftsFrom: draftsFrom as string | undefined, drop, limit: (limit as number | undefined) ?? DAY_LIMIT, closed: (closed as string[] | undefined) ?? [], kind: kind as MailboxKind | undefined, completeUntil: until as string | undefined, folders: folders as string[] | undefined };
}

const READER_FORM = '{"sign_in": "name of an account", "reads_visible": ["desk@example.com"], "folders": ["/a/folder"]}, all three and nothing else';
/** A reader's entry, by the words that only it has. Undefined when it is not whole. */
function readerIn(v: object): Setting | undefined {
  const { sign_in: signIn, reads_visible: reads, folders, ...more } = v as { sign_in?: unknown; reads_visible?: unknown; folders?: unknown };
  if (Object.keys(more).length > 0 || typeof signIn !== "string" || !PLAIN_NAME.test(signIn)) return undefined;
  if (!isFilled(reads) || !reads.every((a) => BARE_ADDRESS.test(a)) || !isFilled(folders) || !folders.every(isFolder)) return undefined;
  return { route: "direct", limit: DAY_LIMIT, closed: [], folders, reader: { signIn, reads } };
}
const looksLikeReader = (v: unknown): v is object => typeof v === "object" && v !== null && (Object.hasOwn(v, "sign_in") || Object.hasOwn(v, "reads_visible"));

type Routes = Record<string, Setting>;
function readFile(path: string, set: boolean): Routes {
  let text: string;
  try {
    if (!set && nothingAt(path)) return {};
    text = readFileSync(path, "utf-8");
  } catch {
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
  const out = Object.create(null) as Routes; // no name can mean anything else here
  for (const [account, route] of Object.entries(routes)) {
    if (!PLAIN_NAME.test(account)) throw new RouteConfigError(`${path}: an account is named by letters, digits and _ . @ + - only, without a path`);
    if (seen.has(account.toLowerCase())) throw new RouteConfigError(`${path}: names ${account} twice, with other capitals`);
    seen.add(account.toLowerCase());
    if (looksLikeReader(route)) {
      if (set) throw new RouteConfigError(`${path}: ${account} is an entry for a reader, which counts only in the standard gmail-routes.json`);
      const reader = readerIn(route);
      if (!reader) throw new RouteConfigError(`${path}: the entry for the reader ${account} must be ${READER_FORM}`);
      out[account] = reader;
      continue;
    }
    const setting = settingOf(route);
    if (!setting) throw new RouteConfigError(`${path}: the route of ${account} must be one of: ${ROUTES.join(", ")}; or {"route": "google-mcp", "requests_a_day": N} with a whole number from ${LEAST_LIMIT} up; or {"route": ..., "closed_labels": ["name of a label", ...]}; or {"route": ..., "drop": {"from": ["a@example.com"], "to": [...]}}; or {"route": ..., "folders": ["/a/folder", "~/another"]}; or {"route": "google-mcp", "mailbox": "personal"}, or "workspace", and then also "lists_complete_until": "YYYY-MM-DD"; or {"route": "google-mcp", "own_addresses": ["me@example.com"]}; or {"route": "google-mcp", "drafts_from": "me@example.com"}; or {"route": ..., "sign_in_from": "scope of the vault", "address": "me@example.com"}, always both`);
    if (set && setting.vault) throw new RouteConfigError(`${path}: ${account} names a scope of the vault (sign_in_from), which counts only in the standard gmail-routes.json`);
    out[account] = setting;
  }
  const readers = Object.keys(out).filter((a) => out[a]!.reader);
  for (const r of readers) {
    if (readers.some((a) => sameSignIn(a, out[r]!.reader!.signIn))) throw new RouteConfigError(`${path}: sign_in of the reader ${r} must name an account, not another reader`);
  }
  return out;
}

/** The settings files in force: the one that GMAIL_ROUTES_FILE names, and always the standard one. */
function readRoutes(): { named: Routes | undefined; standard: Routes } {
  const set = process.env[ROUTES_ENV];
  return { named: set ? readFile(set, true) : undefined, standard: readFile(standardFile("gmail-routes.json"), false) };
}

/** Whether an account differs from one that the file does not name. */
const isSpecial = (s: Setting) => s.route === "google-mcp" || s.reader !== undefined || s.closed.length > 0 || s.folders !== undefined || s.drop !== undefined || s.vault !== undefined;

function settingIn(routes: Routes, account: string): Setting | undefined {
  if (Object.hasOwn(routes, account)) return routes[account];
  // Written another way, the name would miss the setting and still use that account's sign-in.
  const meant = Object.keys(routes).find((a) => isSpecial(routes[a]!) && sameSignIn(a, account));
  if (meant) throw new RouteConfigError(`this is the sign-in of ${meant}, which ${routes[meant]!.route === "google-mcp" ? "uses Google's MCP connection" : "has settings of its own"}: name the account ${meant}`);
  return undefined;
}

function settingFor(account: string): Setting | undefined {
  const { named, standard } = readRoutes();
  const always = settingIn(standard, account);
  if (always?.reader) return settingOfReader(account, always, always.reader, standard, named);
  const first = named && settingIn(named, account);
  for (const s of [always, first]) {
    if (s?.folders && !startedInside(account, s.folders)) throw new RouteConfigError(`${account} is not used here: this program was started outside the folders that gmail-routes.json limits the account to`);
  }
  if (!first || !always) return first ?? always;
  // What the mailbox is decides whether a list may be called complete, and an address that is wrongly called the owner's own
  // would open mail, so the owner's own file says both.
  const drop = first.drop && always.drop ? { from: [...always.drop.from, ...first.drop.from], to: [...always.drop.to, ...first.drop.to] } : (always.drop ?? first.drop);
  return { ...first, drop, closed: [...new Set([...always.closed, ...first.closed])], kind: always.kind, own: always.own, draftsFrom: always.draftsFrom, completeUntil: always.completeUntil, vault: always.vault };
}

/** The settings of the account that a reader uses, with the reader's own folders. A named file can only close more. */
function settingOfReader(name: string, own: Setting, reader: NonNullable<Setting["reader"]>, standard: Routes, named: Routes | undefined): Setting {
  if (Object.keys(named ?? {}).some((a) => sameSignIn(a, name))) throw new RouteConfigError(`${name} is a reader in the standard gmail-routes.json, so the file that ${ROUTES_ENV} names cannot hold an entry for it`);
  const always = settingIn(standard, reader.signIn);
  const more = named && settingIn(named, reader.signIn);
  for (const folders of [own.folders, more?.folders]) {
    if (folders && !startedInside(name, folders)) throw new RouteConfigError(`${name} is not used here: this program was started outside the folders that gmail-routes.json limits it to`);
  }
  const drops = [always?.drop, more?.drop].filter((d) => d !== undefined);
  return {
    ...(always ?? { route: "direct", limit: DAY_LIMIT }),
    closed: [...new Set([...(always?.closed ?? []), ...(more?.closed ?? [])])],
    drop: drops.length > 0 ? { from: drops.flatMap((d) => d.from), to: drops.flatMap((d) => d.to) } : undefined,
    folders: own.folders,
    reader,
  };
}

/** The addresses whose conversations a reader sees; undefined for an ordinary account. */
export const readsOf = (account: string): readonly string[] | undefined => settingFor(account)?.reader?.reads;
/** The account whose sign-in is used: that of a reader's entry, or the account itself. */
export const signInOf = (account: string): string => settingFor(account)?.reader?.signIn ?? account;

/** The scope of the vault that holds the sign-in, for a reader that of its account; undefined when the sign-in is on the disk. */
export const vaultOf = (account: string): VaultSetting | undefined => settingFor(account)?.vault;

export const routeOf =(account: string): Route => settingFor(account)?.route ?? "direct";

/** The labels of this account whose conversations are never shown. */
export const closedLabelsOf = (account: string): readonly string[] => settingFor(account)?.closed ?? [];

/** The addresses whose single messages this account leaves out. */
export const dropsOf = (account: string): DropSetting | undefined => settingFor(account)?.drop;

/** The addresses that the owner of this account writes from; undefined when the setting does not name them. */
export const ownAddressesOf = (account: string): readonly string[] | undefined => settingFor(account)?.own;

/** From which address Google's connection makes the drafts of this account; undefined when the setting does not say it. */
export const draftsFromOf = (account: string): string | undefined => settingFor(account)?.draftsFrom;

/** What kind of mailbox this account says it is; undefined when it does not say it. */
export const mailboxKindOf = (account: string): MailboxKind | undefined => settingFor(account)?.kind;

type ByDate = "yes" | "over" | "too far";
/**
 * Whether the lists count as complete by a day that a person wrote. Not once that day is over in UTC, and not while its
 * end is more than 90 full days away: Google keeps no permission longer. So the furthest day that counts is 89 days ahead.
 */
export function completeOn(until: string, now = Date.now()): ByDate {
  const left = Date.parse(until) + DAY_MS - now;
  return left <= 0 ? "over" : left > PERMISSION_DAYS * DAY_MS ? "too far" : "yes";
}
export function completeByDate(account: string): ByDate | undefined {
  const until = settingFor(account)?.completeUntil;
  return until ? completeOn(until) : undefined;
}

/** Whether any account uses Google's MCP server or has settings that close something: a tool that was not told the account must then ask for it. */
export const anySpecialAccount = (): boolean => Object.values(readRoutes()).some((routes) => Object.values(routes ?? {}).some(isSpecial));

/** The requests a day that Google allows the project of this account. */
export const dayLimitOf = (account: string): number => settingFor(account)?.limit ?? DAY_LIMIT;
