// Types for cwd-deletion-patterns.mjs (plain JS with JSDoc). Lets the .test.ts import it under tsc.
export function detectCwdDeletion(
  command: string,
  cwd: string,
): { detected: boolean; target?: string; isGitOperation: boolean };
export function formatDenial(target: string, cwd: string, isGitOperation: boolean): string;
