/**
 * What earlier checks on Google's MCP route found, so that an unchanged conversation is not checked from the start
 * again. One small file for each account, named by a hash of the account, mode 0600, in a folder that git ignores.
 *
 * It holds Gmail's opaque ids, the word "hidden" and dates: no address, subject, text or Message-ID. It is only ever
 * a reason to ask less. A file that is missing, damaged, too old or from another list or other rules counts as empty
 * as a whole, and then every conversation is checked in full.
 *
 * - `clear`: the check ended in clear while the conversation held exactly these messages and no draft. Google never
 *   changes a received message under its id, so what its hidden headers said still holds.
 * - `hidden`: the conversation was private, or holds a file below mail from before a cut-off. Both last. Used for
 *   lists only, and only to leave it out.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PrivateAddresses } from "./private-addresses.ts";
import { RULES_VERSION } from "./rules-version.ts";

export interface ClearEntry {
  /** The ids of all its messages, sorted. */
  ids: string[];
  /** The conversations its reply links lead to, each with the messages and drafts it held. */
  links: Array<[thread: string, held: string]>;
  /** The messages whose reply links leave the conversation. */
  readers: string[];
}
export type Entry = "hidden" | ClearEntry;

export const KEEP_DAYS = 30;
/** The newest entries that are kept. */
export const KEEP_ENTRIES = 3000;
const DAY_MS = 86_400_000;

const ID = /^[\w-]{1,64}$/;
const HELD = /^[\w-]{1,64}(?:[ \n][\w-]{1,64})*$/;
const allIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && ID.test(x));
const isEntry = (v: unknown): v is Entry => {
  if (v === "hidden") return true;
  const e = v as Partial<ClearEntry> | null;
  return typeof e === "object" && e !== null && allIds(e.ids) && e.ids.length > 0 && allIds(e.readers) && e.readers.every((r) => e.ids!.includes(r)) && Array.isArray(e.links) && e.links.every((l) => Array.isArray(l) && l.length === 2 && ID.test(String(l[0])) && typeof l[1] === "string" && HELD.test(l[1]));
};
type Dated = Record<string, [day: number, entry: Entry]>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const verdictFolder = () => join(homedir(), ".claude", "tools", "gmail-mcp-verdicts");

export class VerdictStore {
  readonly #path: string;
  readonly #key: string;
  readonly #known: Dated;
  readonly #news = new Map<string, [day: number, entry: Entry] | undefined>();

  constructor(
    account: string,
    list: PrivateAddresses,
    private readonly now: () => number = Date.now,
    private readonly dir = verdictFolder(),
  ) {
    this.#path = join(dir, `${sha(account).slice(0, 32)}.json`);
    this.#key = sha(JSON.stringify([RULES_VERSION, list]));
    this.#known = this.#read();
  }

  /** The entries on disk that still count; none when anything about the file is not as it was written. */
  #read(): Dated {
    try {
      const { key, sum, threads } = JSON.parse(readFileSync(this.#path, "utf-8")) as { key?: unknown; sum?: unknown; threads?: unknown };
      if (key !== this.#key || typeof threads !== "object" || threads === null || sum !== sha(JSON.stringify(threads))) return {};
      const all = Object.entries(threads as Dated);
      if (all.some(([id, v]) => !ID.test(id) || !Array.isArray(v) || !Number.isInteger(v[0]) || !isEntry(v[1]))) return {};
      return Object.fromEntries(all.filter(([, v]) => this.#counts(v)));
    } catch {
      return {};
    }
  }
  #today = () => Math.floor(this.now() / DAY_MS);

  /** By the clock of now: not 30 days old, and not from a day still to come. */
  #counts = ([day]: Dated[string]) => day <= this.#today() && this.#today() - day < KEEP_DAYS;

  get(threadId: string): Entry | undefined {
    const v = this.#news.has(threadId) ? this.#news.get(threadId) : Object.hasOwn(this.#known, threadId) ? this.#known[threadId] : undefined;
    return v && this.#counts(v) ? v[1] : undefined;
  }
  /** Remember what a full check found, or forget the conversation. The date is that of the full check. */
  set(threadId: string, entry: Entry | undefined): void {
    this.#news.set(threadId, ID.test(threadId) && isEntry(entry) ? [this.#today(), entry] : undefined);
  }

  /** Write what this run found. A run that ends at the same moment can win; its loss only costs requests. */
  save(): void {
    if (this.#news.size === 0) return;
    const threads = this.#read();
    for (const [id, e] of this.#news) {
      delete threads[id];
      if (e) threads[id] = e;
    }
    this.#news.forEach((e, id) => (e ? (this.#known[id] = e) : delete this.#known[id]));
    this.#news.clear();
    const kept = Object.fromEntries(Object.entries(threads).toSorted((a, b) => a[1][0] - b[1][0]).slice(-KEEP_ENTRIES));
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir, ".gitignore"), "*\n", { mode: 0o600 });
      const mine = `${this.#path}.${process.pid}`;
      writeFileSync(mine, JSON.stringify({ key: this.#key, sum: sha(JSON.stringify(kept)), threads: kept }), { mode: 0o600 });
      renameSync(mine, this.#path);
    } catch {
      // Without a store the next run asks for everything again.
    }
  }
}
