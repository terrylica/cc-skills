#!/usr/bin/env bun
// @ts-nocheck — Bun subprocess APIs (.on() on ReadableStream) not in bun-types
/**
 * Stop hook: Subprocess Session Cleanup
 *
 * Problem: When Claude Code session ends, background processes,PUEUE jobs,
 * and orphaned subprocesses can remain, holding TTY references and causing
 * future session suspension when new Claude Code starts.
 *
 * Solution: On session end, perform comprehensive cleanup:
 * - Kill all PUEUE jobs
 * - Kill all background processes
 * - Kill orphaned (reparented-to-init) processes of this session on its own terminal
 * (It no longer touches /dev/tty itself: see the 2026-11-21 note below.)
 *
 * Coverage: runs on every Stop event (each time Claude finishes a turn, via
 * stop-orchestrator.ts), not once at shutdown, so every action here repeats
 * many times per session.
 *
 * Reference: GitHub Issues #11898, #12507, #13598
 * Note: the former per-tool twin, posttooluse-subprocess-orphan-cleanup.ts, was deleted 2026-09-05 —
 * it was a proven no-op (same broken `ps -o cmd=` call, plus it filtered on its OWN pid as parent).
 */

import { findSessionRoot, parsePs, selectOrphans } from "./stop-subprocess-orphan-select.ts";

/**
 * Kill only PUEUE jobs owned by this session.
 * The wrap guard records task IDs to a session-scoped file.
 * Falls back to killing all jobs only if the log file is missing.
 */
async function cleanupPueueJobs(): Promise<void> {
  try {
    // Check if pueue daemon is running
    const status_check = Bun.spawnSync(["pueue", "status"], {
      stdout: "ignore",
      stderr: "ignore",
    });

    if (status_check.exitCode !== 0) return;

    console.warn("🧹 Cleaning up PUEUE jobs...");

    // Read session task log — only kill jobs we started
    const sessionId = process.env.CLAUDE_SESSION_ID || String(process.ppid);
    const taskLogPath = `/tmp/claude-pueue-tasks-${sessionId}.txt`;

    let taskIds: string[] = [];
    try {
      const content = await Bun.file(taskLogPath).text();
      taskIds = content.trim().split("\n").filter(Boolean);
    } catch {
      // No task log — nothing to clean
    }

    if (taskIds.length > 0) {
      // Kill only our session's jobs
      for (const id of taskIds) {
        Bun.spawnSync(["pueue", "kill", id], {
          stdout: "ignore",
          stderr: "ignore",
        });
      }
      // Clean completed/killed jobs
      Bun.spawnSync(["pueue", "clean"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      // Remove the session task log
      try { await Bun.write(taskLogPath, ""); } catch { /* ignore */ }
      console.warn(`   ✓ ${taskIds.length} session PUEUE job(s) cleaned`);
    } else {
      console.warn("   ✓ No session PUEUE jobs to clean");
    }
  } catch (e) {
    console.warn("   ⚠️  PUEUE cleanup error:", e);
  }
}

/**
 * Kill all background jobs in the shell
 */
async function cleanupBackgroundJobs(): Promise<void> {
  try {
    console.warn("🧹 Cleaning up background jobs...");

    // Get all background jobs and kill them
    Bun.spawnSync(
      [
        "bash",
        "-c",
        'jobs -l 2>/dev/null | awk \'{print $2}\' | xargs -r kill -9 2>/dev/null; true',
      ],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );

    console.warn("   ✓ Background jobs terminated");
  } catch (e) {
    console.warn("   ⚠️  Background job cleanup error:", e);
  }
}

/**
 * Kill orphaned processes that might hold TTY references — WITHIN THIS SESSION'S
 * OWN PROCESS TREE ONLY.
 *
 * ── 2026-09-12: this function used to be a machine-wide SIGKILL. ────────────
 * It was, verbatim:
 *
 *   ps aux | grep -E "/dev/tty|stdin" | grep -v grep | awk '{print $2}' | xargs -r kill -9
 *
 * That is `kill -9` keyed on a SUBSTRING OF THE COMMAND LINE, across every
 * process on the machine, with no ownership check, no session check, and no
 * check that the match had anything to do with a TTY.
 *
 * It was caught doing exactly what that implies. The `samson-catchup` launchd
 * job's `ssh` carried the word "stdin" inside a shell COMMENT embedded in its
 * remote script, so `ps aux` matched it and this hook killed it mid-install.
 * Evidence: `launchd.err.log` recorded `99746 Killed: 9   ssh -o ConnectTimeout=…`,
 * and joining 1,635 stop-hook runs against 60 upgrade windows gave 3/3 SIGKILLed
 * upgrades overlapping a Stop hook versus 0/57 that did not (p ≈ 3e-5). A member's
 * upgrade was truncated mid-flight, twice, by a hook belonging to an unrelated
 * session.
 *
 * TWO defects, both addressed here:
 *
 *   1. SCOPE — a process this session did not start is never ours to kill. The
 *      kill set is now the descendants of this session's own root, and if that
 *      root cannot be identified we kill NOTHING. Refusing to act beats killing
 *      a stranger.
 *   2. SELECTOR — matching argv text is not evidence that a process holds a TTY
 *      (the victim above held none; it merely quoted the word in a comment). The
 *      heuristic is kept, but only as a filter INSIDE our own subtree, where the
 *      false positives are ours to eat instead of the machine's.
 *
 * This strictly REDUCES the set of processes killed, so it cannot regress any
 * cleanup the old code legitimately performed — it can only stop it reaching
 * bystanders. Sibling precedent: cleanupPueueJobs() above was scoped to the
 * session long ago; this function was simply never given the same treatment.
 *
 * ── 2026-12-05: the selector was still wrong, and killed live work. ────────
 * The root was "the highest ancestor whose command line matches /claude/", which an IDE
 * provider wrapper (`wrapper ... -- /path/to/claude ...`) also matches, so every process the
 * wrapper launched, including other sessions' test runs, counted as ours; and the victim test
 * was still the substring "stdin", which every pytest-xdist worker carries
 * (`python -c 'exec(eval(sys.stdin.readline()))'`). Each turn end SIGKILLed all workers of any
 * gate running under the wrapper. Now (see stop-subprocess-orphan-select.ts): the root is the
 * nearest ancestor that IS the claude CLI by executable, and a victim is only a process that was
 * reparented to init (ppid 1) in the root's session on the root's controlling terminal. A live,
 * parented process is never killed and no command-line text is ever a reason to kill.
 *
 * Set ITP_ORPHAN_CLEANUP_DRY_RUN=1 to report the kill set without killing.
 */
async function cleanupOrphanedProcesses(): Promise<void> {
  try {
    console.warn("🧹 Cleaning up orphaned processes...");

    const snapshot = Bun.spawnSync(["ps", "-eo", "pid=,ppid=,sid=,tty=,args="], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (snapshot.exitCode !== 0) {
      console.warn("   ⚠️  ps snapshot failed — killing nothing");
      return;
    }

    const table = parsePs(snapshot.stdout.toString());
    const sessionRoot = findSessionRoot(table, process.pid);

    if (sessionRoot === null) {
      // We could not establish which tree is ours. The old code would have
      // killed machine-wide here. We kill nothing.
      console.warn("   ✓ No identifiable session root — killing nothing (by design)");
      return;
    }

    const victims = selectOrphans(table, sessionRoot, process.pid);
    const commandOf = (pid: number): string => table.get(pid)?.args ?? "";

    if (victims.length === 0) {
      console.warn("   ✓ No orphaned TTY holders in this session's tree");
      return;
    }

    if (process.env.ITP_ORPHAN_CLEANUP_DRY_RUN === "1") {
      console.warn(`   ⚠️  DRY RUN — would kill ${victims.length} pid(s) under ${sessionRoot}:`);
      for (const pid of victims) console.warn(`        ${pid}  ${commandOf(pid).slice(0, 120)}`);
      return;
    }

    for (const pid of victims) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    console.warn(`   ✓ ${victims.length} orphaned process(es) cleared (session ${sessionRoot} subtree)`);
  } catch (e) {
    console.warn("   ⚠️  Orphan cleanup error:", e);
  }
}

/*
 * ── 2026-11-21: clearTTYReferences() removed. ───────────────────────────────
 * It ran `fuser -k /dev/tty` and `fuser -k /dev/tty.lock` at the end of every
 * turn. /dev/tty is not a file this session owns: it is the alias every process
 * uses for its own controlling terminal, so with psmisc's fuser (Linux) `-k`
 * sends SIGKILL to EVERY process of the user that has /dev/tty open (editors,
 * pagers, ssh and sudo password prompts) in every terminal, not only this
 * session's subtree. Where several terminals run as one Linux user (a shared
 * host where all of one person's IDE terminals use a single account), one agent
 * finishing its turn could kill an editor in another terminal. On macOS the call
 * was a silent no-op (Apple's /usr/bin/fuser accepts only -c, -f and -u), so the
 * "TTY references cleared" line it printed was never true there either.
 * /dev/tty.lock is not a standard path on either system (absent on macOS 26).
 * The commit that added it (564592b7d)
 * cites no incident it fixed; the TTY suspensions it names were fixed by the
 * pueue wrapping of backgrounded commands. A process of ours that holds a TTY is
 * the orphan cleanup's job above, which stays inside this session's subtree.
 */

/**
 * Final verification
 */
async function verifyCleanup(): Promise<void> {
  try {
    console.warn("🧹 Final verification...");

    // Check for remaining child processes.
    // `comm=`, NOT `cmd=`: `cmd` is a Linux/procps keyword that BSD/macOS `ps` rejects outright —
    // `ps -o ppid=,pid=,cmd=` exits 1 with "ps: cmd: keyword not found" and prints nothing, so the
    // whole verification silently degraded to inspecting an empty string. `comm=` is the portable
    // spelling and exits 0.
    const ps_output = await new Promise<string>((resolve) => {
      const proc = Bun.spawn(["bash", "-c", "ps -o ppid=,pid=,comm= | grep ^1"], {
        stdout: "pipe",
        stderr: "ignore",
      });

      let output = "";
      proc.stdout?.on("data", (chunk) => {
        output += chunk.toString();
      });

      proc.on("close", () => resolve(output));
    });

    // Guard the empty case before splitting: "".split("\n") returns [""], whose length is 1, so a
    // naive `.trim().split("\n").length` reports "1 process(es) still running" even when nothing is.
    const trimmed_ps_output = ps_output.trim();
    const remaining_count =
      trimmed_ps_output === "" ? 0 : trimmed_ps_output.split("\n").length;
    if (remaining_count > 0) {
      console.warn(`   ⚠️  ${remaining_count} process(es) still running`);
    } else {
      console.warn("   ✓ All processes cleaned");
    }
  } catch (e) {
    console.warn("   ⚠️  Verification error:", e);
  }
}

async function main() {
  try {
    console.warn(
      "╔════════════════════════════════════════════════════════════╗",
    );
    console.warn(
      "║  Session Cleanup: Terminating all subprocess references   ║",
    );
    console.warn(
      "╚════════════════════════════════════════════════════════════╝",
    );

    await cleanupPueueJobs();
    await cleanupBackgroundJobs();
    await cleanupOrphanedProcesses();
    await verifyCleanup();

    console.warn(
      "╔════════════════════════════════════════════════════════════╗",
    );
    console.warn(
      "║  ✓ Session cleanup complete - Claude Code ready to exit   ║",
    );
    console.warn(
      "╚════════════════════════════════════════════════════════════╝",
    );
  } catch (e) {
    console.warn("❌ Session cleanup failed:", e);
  }
}

main();
