/**
 * How the bot starts Claude: the one place for the options that every `query()` of the Agent SDK needs.
 *
 * WHY A FOLDER: Claude Code counts the files of its working folder each time it starts (its own ripgrep, `--files --hidden`),
 * also with no tools and no settings. A background service usually runs in `/`, so there it lists the whole disk, and macOS
 * asks the person at the screen whether the service may see Photos, Documents and the data of other apps. The program that runs
 * the bot therefore says where Claude starts, and with which variables: buildBot({ claudeStart }). Without it nothing changes.
 *
 * It is asked before each start, so it can check its folder each time. When it throws, no Claude is started.
 */
import type { Options } from "@anthropic-ai/claude-agent-sdk";

export interface ClaudePlace {
  /** The working folder: best an empty one that belongs to the service. */
  cwd: string;
  /** ALL variables that Claude gets; nothing of this process is added. */
  env: Record<string, string>;
}
export type ClaudeStart = () => ClaudePlace;

let start: ClaudeStart | undefined;
export function setClaudeStart(s: ClaudeStart | undefined): void {
  start = s;
}

/** For every `query()`. scripts/claude-start.test.ts fails when one is made without it. */
export function claudeOptions(): Pick<Options, "cwd" | "env" | "pathToClaudeCodeExecutable"> {
  const place = start?.();
  return {
    // When the bot is BUNDLED into one file (`bun build`), the SDK can no longer locate its own vendored CLI: it looks for it
    // relative to its package folder. The symptom is a bare "claude code process exited with code 1" although `claude -p` works
    // from the same shell. Pointing the SDK at an explicit binary is the supported way out. Harmless when unset.
    ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
    ...(place ? { cwd: place.cwd, env: place.env } : {}),
  };
}
