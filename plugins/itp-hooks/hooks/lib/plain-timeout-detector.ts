/**
 * Finds `timeout` / `gtimeout` invocations that run WITHOUT `--foreground`.
 *
 * Why it matters: a plain `timeout` runs its child in a new process group, so an interrupt (Ctrl-C,
 * or the harness cancelling a command) reaches `timeout` but no longer the child, which keeps
 * running. `timeout --foreground` leaves the child in the caller's group. (GNU coreutils has only the
 * long `--foreground`; the uutils rewrite also accepts `-f`, so both are honoured.)
 *
 * Parsing goes through the shared invocation walker, so `timeout` named inside a quoted argument, a
 * comment, a `gh` body, an `echo`/`printf`/`grep` argument or a heredoc written to a file is never
 * an invocation. Not flagged, on purpose:
 *   - a command (list or pipeline) backgrounded with `&`: the caller holds its PID and can kill it;
 *   - `timeout` inside `pueue add …` (pueue owns the process group) or an `ssh host '…'` command.
 *
 * Pure: no I/O, never throws on malformed input.
 */

import { basename, walkShellInvocations, type Word } from "./shell-command-invocation-walker.ts";

export interface PlainTimeoutFinding {
  /** The invocation as written, from the `timeout` word on (trimmed to 80 characters). */
  readonly asWritten: string;
}

const TIMEOUT_PROGRAM = /^g?timeout$/;
const MENTIONS_TIMEOUT = /timeout/;
/** Options that take a separate value word. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set(["-s", "-k", "--signal", "--kill-after"]);

/** True when the options after a `timeout` word (up to the duration) include `--foreground` / `-f`. */
function hasForeground(words: readonly Word[], from: number, to: number): boolean {
  for (let j = from; j < to; j++) {
    const o = words[j]!.value;
    if (o === "--" || !o.startsWith("-")) return false;
    if (o.startsWith("--")) {
      // getopt_long accepts any unambiguous prefix; `--f…` can only be --foreground.
      const name = o.split("=")[0]!;
      if (name.length >= 3 && "--foreground".startsWith(name)) return true;
      if (VALUE_OPTIONS.has(name) && !o.includes("=")) j++;
      continue;
    }
    // A short cluster: letters up to the first value-taking one (-s, -k).
    for (let li = 1; li < o.length; li++) {
      const letter = o[li]!;
      if (letter === "f") return true;
      if (letter === "s" || letter === "k") {
        if (li === o.length - 1) j++;
        break;
      }
    }
  }
  return false;
}

export function findPlainTimeouts(command: string): PlainTimeoutFinding[] {
  const found: PlainTimeoutFinding[] = [];
  walkShellInvocations(command, MENTIONS_TIMEOUT, (inv) => {
    if (inv.backgrounded) return;
    if (inv.context === "pueue task" || inv.context === "ssh remote command") return;
    const programIndex = inv.commandWords.length - inv.args.length - 1;
    for (let t = 0; t < programIndex; t++) {
      if (!TIMEOUT_PROGRAM.test(basename(inv.commandWords[t]!.value))) continue;
      if (hasForeground(inv.commandWords, t + 1, programIndex)) continue;
      const text = inv.commandWords.slice(t).map((w) => w.raw).join(" ");
      found.push({ asWritten: text.length > 80 ? `${text.slice(0, 77)}...` : text });
    }
  });
  return found;
}
