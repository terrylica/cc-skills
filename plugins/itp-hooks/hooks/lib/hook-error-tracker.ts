#!/usr/bin/env bun
/**
 * hook-error-tracker.ts - Smart error tracking for Claude Code hooks
 *
 * Replaces console.error() in fail-open paths to eliminate spurious
 * "hook error" UI messages. Hooks should NEVER write to stderr on exit 0
 * (per official Claude Code docs and examples).
 *
 * Behavior:
 * - All errors logged to JSONL file silently
 * - First 2 errors per hook per session: silent (file only)
 * - 3rd error from same hook: ONE stderr escalation line
 * - 4th+ errors: silent again (no more stderr)
 *
 * Storage:
 * - Log: ~/.claude/logs/hook-errors.jsonl (append-only JSONL)
 * - Counts: /tmp/.claude-hook-error-counts-{uid}.json
 * - Both move into $ITP_HOOKS_ERROR_LOG_DIR when that is set. Test runs set it (bunfig.toml preload,
 *   the two suite runners), because fixtures raise errors on purpose: in the week to 2026-11-11, 272 of
 *   531 entries in the live log were fixture errors (terrylica/cc-skills#78). Nothing sets it in production.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

// --- Paths ---

/** Names the directory that holds the log and the counts instead of the live locations. */
export const HOOK_ERROR_LOG_DIR_ENV = "ITP_HOOKS_ERROR_LOG_DIR";

export interface HookErrorPaths {
  logDir: string;
  logFile: string;
  countsFile: string;
}

/** Where errors are recorded for the given environment: the override directory when it is set, else the live files. */
export function resolveHookErrorPaths(
  env: Record<string, string | undefined> = process.env,
): HookErrorPaths {
  const override = env[HOOK_ERROR_LOG_DIR_ENV];
  if (override) {
    return {
      logDir: override,
      logFile: `${override}/hook-errors.jsonl`,
      countsFile: `${override}/hook-error-counts.json`,
    };
  }
  const logDir = `${env.HOME}/.claude/logs`;
  return {
    logDir,
    logFile: `${logDir}/hook-errors.jsonl`,
    countsFile: `/tmp/.claude-hook-error-counts-${process.getuid?.() ?? "unknown"}.json`,
  };
}

function getLogDir(): string {
  return resolveHookErrorPaths().logDir;
}

function getLogFile(): string {
  return resolveHookErrorPaths().logFile;
}

function getCountsFile(): string {
  return resolveHookErrorPaths().countsFile;
}

// --- Types ---

export interface HookErrorEntry {
  ts: string;
  hook: string;
  message: string;
  /** null when the hook had no session id (unparseable stdin, for example). Never shown in a summary. */
  session_id: string | null;
}

interface ErrorCounts {
  [sessionHookKey: string]: number;
}

// --- Session ID ---

/**
 * The session this hook process serves. One hook process handles one event, so one value is enough, in-process
 * orchestrators included.
 */
let currentSessionId: string | null = null;

/**
 * Hand over the hook's parsed stdin JSON, whose `session_id` names the session for every later trackHookError().
 * Every hook calls this right after it parses its input; `parseStdinOrAllow()` does it for its callers
 * (hook-session-handover.test.ts fails for a registered hook that forgets).
 *
 * The tracker takes the parsed value and never reads stdin: a second read would leave the hook with an empty one.
 * Until 2027-01 the session came from CLAUDE_SESSION_ID, which Claude Code does not set for hooks, or else from the
 * parent process id, which sessions share over time, so a summary could show another session's old errors.
 */
export function rememberHookSession(input: unknown): void {
  currentSessionId = sessionIdOf(input);
}

/** The non-empty string `session_id` of a hook input, or null. */
export function sessionIdOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const id = (input as { session_id?: unknown }).session_id;
  return typeof id === "string" && id !== "" ? id : null;
}

// --- Core ---

const ESCALATION_THRESHOLD = 3;

/**
 * Track a hook error silently, with threshold-based stderr escalation.
 *
 * @param hookName - Short identifier (e.g., "posttooluse-reminder")
 * @param message - Error message to log
 * @param sessionId - Optional session ID override (for testing); default: the one handed to rememberHookSession()
 */
export function trackHookError(
  hookName: string,
  message: string,
  sessionId?: string,
): void {
  const sid = sessionId ?? currentSessionId;

  // 1. Always log to JSONL file
  logToFile(hookName, message, sid);

  // Without a session there is no "this session" to count in: the log entry is the whole record.
  if (sid === null) return;

  // 2. Increment count and check threshold
  const count = incrementCount(hookName, sid);

  // 3. Escalate on exactly the threshold (one-shot)
  if (count === ESCALATION_THRESHOLD) {
    console.error(
      `[hooks] ${hookName} has failed ${count} times this session — check ~/.claude/logs/hook-errors.jsonl`,
    );
  }
}

/**
 * Append error entry to JSONL log file.
 */
function logToFile(hook: string, message: string, sessionId: string | null): void {
  try {
    const logDir = getLogDir();
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true, mode: 0o755 });
    }

    const entry: HookErrorEntry = {
      ts: new Date().toISOString(),
      hook,
      message,
      session_id: sessionId,
    };

    appendFileSync(getLogFile(), JSON.stringify(entry) + "\n");
  } catch {
    // Graceful degradation - tracking failure must not crash hook
  }
}

/**
 * Increment and return the error count for a hook in this session.
 */
function incrementCount(hookName: string, sessionId: string): number {
  const key = `${sessionId}:${hookName}`;
  const countsFile = getCountsFile();

  try {
    let counts: ErrorCounts = {};

    if (existsSync(countsFile)) {
      const raw = readFileSync(countsFile, "utf8");
      counts = JSON.parse(raw);
    }

    counts[key] = (counts[key] || 0) + 1;
    writeFileSync(countsFile, JSON.stringify(counts));

    return counts[key];
  } catch {
    // If counts file is corrupted, start fresh
    try {
      const fresh: ErrorCounts = { [key]: 1 };
      writeFileSync(countsFile, JSON.stringify(fresh));
      return 1;
    } catch {
      // Total failure - return 1 (silent, no escalation)
      return 1;
    }
  }
}

// --- Query (for Stop hook summary) ---

/**
 * Read all errors for a given session from the JSONL log.
 * Returns entries grouped by hook name. Entries without a session id, and old ones that carry a parent
 * process id ("ppid-123"), match no session.
 */
export function getSessionErrors(
  sessionId: string,
): Map<string, HookErrorEntry[]> {
  const result = new Map<string, HookErrorEntry[]>();

  try {
    const logFile = getLogFile();
    if (!existsSync(logFile)) return result;

    const lines = readFileSync(logFile, "utf8").trim().split("\n");

    for (const line of lines) {
      if (!line) continue;
      try {
        const entry: HookErrorEntry = JSON.parse(line);
        if (entry.session_id === sessionId) {
          const existing = result.get(entry.hook) || [];
          existing.push(entry);
          result.set(entry.hook, existing);
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // Graceful degradation
  }

  return result;
}
