/**
 * The commands of a plain call: every program in it, also inside substitutions, is one of `allowed`.
 *
 * A guard may leave the text of such a call out of its judgement, because none of the allowed programs runs text. An
 * unknown program, a shell, an interpreter, a script, a program held in a variable, or a call that cannot be read to
 * the end gives undefined, and the guard then judges the whole text as before. Nothing is followed or resolved.
 */

import { basename, skipAssignmentsAndWrappers } from "./shell-command-invocation-walker.ts";
import { lexShellCommands, type Word } from "./shell-command-quote-aware-static-lexer.ts";

/** Longer calls are judged whole. */
const MAX_LENGTH = 100_000;
/** Words of the shell itself that stand first in a command and run nothing. */
const SHELL_WORDS = new Set(["for", "done", "fi", "}", "[", "[[", ":"]);

export interface PlainCommand {
  readonly program: string;
  readonly args: readonly Word[];
}

export function plainShellCommands(source: string, allowed: ReadonlySet<string>): PlainCommand[] | undefined {
  if (source.length > MAX_LENGTH) return undefined;
  const { commands, incomplete } = lexShellCommands(source);
  if (incomplete) return undefined;
  const plain: PlainCommand[] = [];
  for (const words of commands) {
    if (SHELL_WORDS.has(words[0]?.value ?? "") || words.every((w) => /^\w+=/.test(w.value))) continue;
    const at = skipAssignmentsAndWrappers(words);
    const program = at < 0 ? "" : basename(words[at].value);
    if (!allowed.has(program)) return undefined;
    plain.push({ program, args: words.slice(at + 1) });
  }
  return plain;
}
