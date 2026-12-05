/**
 * Pure selection logic for stop-subprocess-session-cleanup.ts (kept free of I/O so tests can feed
 * it hand-built process tables).
 *
 * Two rules, both strict:
 *
 *   1. ROOT. The session root is the NEAREST ancestor of the hook that IS the claude CLI, judged by
 *      the executable alone (argv[0], or argv[1] when argv[0] is node/bun running the CLI entry
 *      point). Words later in the command line never count, so a launcher or IDE provider wrapper
 *      that merely carries `-- /path/to/claude` as an argument is never the root.
 *
 *   2. VICTIMS. Only genuinely orphaned processes of THIS session: reparented to init (ppid 1) and
 *      holding the root's controlling terminal. A live, parented process
 *      is never a victim, wherever it sits and whatever its command line says (a pytest-xdist
 *      worker runs `python -c 'exec(eval(sys.stdin.readline()))'`; the word "stdin" in argv is not
 *      evidence of anything). A root with no controlling terminal has no TTY to be held, so
 *      nothing is selected.
 */

export interface Proc {
  pid: number;
  ppid: number;
  tty: string; // as printed by ps: "pts/3", "ttys004", or "?" / "??" for none
  args: string;
}

/** Parse `ps -eo pid=,ppid=,tty=,args=` output. Unparseable lines are skipped. */
export function parsePs(text: string): Map<number, Proc> {
  const table = new Map<number, Proc>();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    table.set(pid, { pid, ppid: Number(m[2]), tty: m[3], args: m[4] });
  }
  return table;
}

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/** True when this process IS the claude CLI (native binary, or node/bun running its entry point). */
export function isClaudeCli(args: string): boolean {
  const [argv0 = "", argv1 = ""] = args.trim().split(/\s+/);
  const exe = baseName(argv0);
  if (exe === "claude") return true;
  if (exe === "node" || exe === "bun") {
    return /(^|\/)claude-code\/(cli|bin\/claude)(\.[cm]?js)?$/.test(argv1) || baseName(argv1) === "claude";
  }
  return false;
}

/** Nearest ancestor of `selfPid` that is the claude CLI, or null (then nothing may be killed). */
export function findSessionRoot(table: Map<number, Proc>, selfPid: number): number | null {
  const seen = new Set<number>();
  let cursor: number | undefined = table.get(selfPid)?.ppid;
  while (cursor && cursor > 1 && !seen.has(cursor)) {
    seen.add(cursor);
    const p = table.get(cursor);
    if (!p) return null;
    if (isClaudeCli(p.args)) return cursor;
    cursor = p.ppid;
  }
  return null;
}

const hasTty = (tty: string): boolean => tty !== "" && tty !== "?" && tty !== "??" && tty !== "-";

/**
 * Orphans of the root's session: reparented to init and on the root's controlling tty.
 *
 * Why no session-id column: a terminal is the controlling terminal of exactly one session, so
 * "same controlling tty" already means "same session", and `pid,ppid,tty,args` are the same four
 * keywords on Linux (procps) and macOS (BSD ps), giving ONE parsing path. BSD ps has no `sid`
 * keyword (its `sess` is a kernel pointer, not a comparable id), which is why asking for `sid=`
 * made the macOS snapshot fail and the hook kill nothing. The tty strings differ by platform
 * (`pts/3` vs `ttys004`, none is `?` vs `??`) but are only ever compared with each other.
 */
export function selectOrphans(table: Map<number, Proc>, root: number, selfPid: number): number[] {
  const r = table.get(root);
  if (!r || !hasTty(r.tty)) return [];
  const out: number[] = [];
  for (const p of table.values()) {
    if (p.pid === root || p.pid === selfPid || p.pid <= 1) continue;
    if (p.ppid === 1 && p.sid === r.sid && p.tty === r.tty) out.push(p.pid);
  }
  return out;
}
