/**
 * What earlier checks on Google's MCP route found, so that an unchanged conversation is not checked from the start
 * again. One small file for each account, named by a hash of the account, mode 0600, in a folder that git ignores.
 *
 * It holds Gmail's opaque ids, the words "hidden" and "unseen", and dates: no address, subject, text or Message-ID. It is only ever
 * a reason to ask less. A file that is missing, damaged, too old or from another list or other rules counts as empty
 * as a whole, and then every conversation is checked in full.
 *
 * The folder carries a CACHEDIR.TAG, so that backup programs which know it (restic with --exclude-caches) leave it out.
 *
 * - `clear`: the check ended in clear while the conversation held exactly these messages and no draft. Google never
 *   changes a received message under its id, so what its hidden headers said still holds.
 *   With `other` it ended in "not this reader's mail" instead. A reader has a file of its own, by its own name, and the
 *   key of the file covers its addresses, so that it and the account never use each other's verdicts.
 * - `hidden`: the conversation was private. `unseen`: it holds a file below mail from before a cut-off, so it cannot be
 *   checked, and a list without it is not complete. Both last. Used for lists only, and only to leave it out.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  /**
   * It answers a mail that was not found, which can lie in Spam, where Google's search does not look. Every run searches
   * for it again; this verdict ends with the day (UTC) all the same.
   */
  gone?: true;
  /** For a reader: the check ended in "not its mail", and holds as long as a clear one would. */
  other?: true;
  /**
   * The messages whose headers Google hides, by conversation: its own, and those of the conversations that it answers. Who
   * sent them is asked about in every run (`#bySender`, google-mcp.ts). Only Google's ids: no address is kept.
   */
  files?: Array<[thread: string, ids: string[]]>;
}
export type Entry = "hidden" | "unseen" | ClearEntry;

export const KEEP_DAYS = 30;
/** The newest entries that are kept. */
export const KEEP_ENTRIES = 3000;
const DAY_MS = 86_400_000;
/** The first 43 bytes that make a CACHEDIR.TAG valid (https://bford.info/cachedir/). */
const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

const ID = /^[\w-]{1,64}$/;
const HELD = /^[\w-]{1,64}(?:[ \n][\w-]{1,64})*$/;
const allIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && ID.test(x));
const isEntry = (v: unknown): v is Entry => {
  if (v === "hidden" || v === "unseen") return true;
  const e = v as Partial<ClearEntry> | null;
  return typeof e === "object" && e !== null && allIds(e.ids) && e.ids.length > 0 && allIds(e.readers) && (e.gone === undefined || e.gone === true) && (e.other === undefined || e.other === true) && (e.files === undefined || (Array.isArray(e.files) && e.files.every((f) => Array.isArray(f) && f.length === 2 && ID.test(String(f[0])) && allIds(f[1])))) && e.readers.every((r) => e.ids!.includes(r)) && Array.isArray(e.links) && e.links.every((l) => Array.isArray(l) && l.length === 2 && ID.test(String(l[0])) && typeof l[1] === "string" && HELD.test(l[1]));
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
    if (existsSync(dir)) {
      try {
        this.#tag();
      } catch {
        // Tried again before anything is written.
      }
    }
    this.#known = this.#read();
  }
  /** Marks the folder as a cache, unless a valid tag is there. */
  #tag(): void {
    const path = join(this.dir, "CACHEDIR.TAG");
    if (existsSync(path) && readFileSync(path, "latin1").startsWith(CACHE_SIGNATURE)) return;
    writeFileSync(path, `${CACHE_SIGNATURE}\n# Verdicts of earlier checks of gmail-commander. They can be deleted at any time and belong in no backup.\n`, { mode: 0o600 });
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

  /** By the clock of now: not 30 days old, from today for one that did not find a mail it answers, and not from a day still to come. */
  #counts = ([day, entry]: Dated[string]) => day <= this.#today() && this.#today() - day < (typeof entry !== "string" && entry.gone ? 1 : KEEP_DAYS);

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
      this.#tag();
      const mine = `${this.#path}.${process.pid}`;
      writeFileSync(mine, JSON.stringify({ key: this.#key, sum: sha(JSON.stringify(kept)), threads: kept }), { mode: 0o600 });
      renameSync(mine, this.#path);
    } catch {
      // Without a store the next run asks for everything again.
    }
  }
}
