/**
 * Message-id arguments for the tg-cli commands that act on several messages (delete, forward, relink, pin).
 *
 * Ids may be given as separate arguments, comma-separated, or both: `1 2`, `1,2` and `1, 2` all mean [1, 2]. Every id
 * is checked before anything is sent to Telegram, so one bad id stops the whole command (exit 2) instead of acting on
 * the ids before it. Before 2026-12-15 `delete <chat> 1 2` read only the first argument and deleted message 1 alone.
 */

/** Raised for a caller-fixable id problem; tg-cli maps it to its UsageError (exit 2). */
export class MessageIdError extends Error {}

/** Every id in `args`, in order. Throws on an empty list, an empty piece, a non-numeric id or a repeated id. */
export function parseMessageIds(args: readonly string[], name = "message_ids"): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const arg of args) {
    for (const raw of arg.split(",")) {
      const piece = raw.trim();
      if (!/^\d+$/.test(piece)) {
        throw new MessageIdError(
          piece === ""
            ? `${name}: empty id in "${arg}" (separate ids with spaces or single commas)`
            : `${name}: "${piece}" is not a message id (a positive whole number); nothing was done`,
        );
      }
      const id = Number(piece);
      if (id < 1 || !Number.isSafeInteger(id)) {
        throw new MessageIdError(`${name}: "${piece}" is not a message id (a positive whole number); nothing was done`);
      }
      if (seen.has(id)) {
        throw new MessageIdError(`${name}: id ${id} is given twice; nothing was done`);
      }
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    throw new MessageIdError(`missing required argument: ${name}`);
  }
  return ids;
}

/** `forward <from> <ids...> <to>`: the ids sit between the source chat and the last argument, the destination. */
export function splitForwardArgs(pos: readonly string[]): { from: string; ids: number[]; to: string } {
  if (pos.length < 3) {
    const missing = ["from_chat", "message_ids", "to_chat"][pos.length] ?? "to_chat";
    throw new MessageIdError(`missing required argument: ${missing} (forward <from> <ids...> <to>)`);
  }
  return { from: pos[0] as string, ids: parseMessageIds(pos.slice(1, -1)), to: pos[pos.length - 1] as string };
}

/** At most one id (pin): 0 when none is given. More than one is refused rather than ignored. */
export function parseOptionalId(args: readonly string[], command: string): number {
  if (args.length === 0) {
    return 0;
  }
  const ids = parseMessageIds(args, "message_id");
  if (ids.length > 1) {
    throw new MessageIdError(`${command} takes one message id, got ${ids.length} (${ids.join(", ")}); nothing was done`);
  }
  return ids[0] as number;
}

export interface CountReport {
  readonly text: string;
  readonly ok: boolean;
}

/**
 * The delete outcome, judged by reading the messages before and after: `present` are the asked ids that existed before
 * the delete, `remaining` the asked ids still readable after it. Deleted = present and no longer readable. `ok` only
 * when every asked id was deleted.
 */
export function deleteReport(
  asked: readonly number[],
  present: ReadonlySet<number>,
  remaining: ReadonlySet<number>,
  head: string,
): CountReport {
  const missing = asked.filter((id) => !present.has(id));
  const kept = asked.filter((id) => present.has(id) && remaining.has(id));
  const deleted = asked.length - missing.length - kept.length;
  const lines = [`${head}: deleted ${deleted} of ${asked.length} message(s) asked`];
  if (missing.length > 0) {
    lines.push(`  not found before the delete: ${missing.join(", ")}`);
  }
  if (kept.length > 0) {
    lines.push(`  still there after the delete: ${kept.join(", ")}`);
  }
  return { text: lines.join("\n"), ok: deleted === asked.length };
}

/** The forward outcome: `forwarded` is how many messages Telegram returned as sent to the destination. */
export function forwardReport(asked: readonly number[], forwarded: number, head: string): CountReport {
  const lines = [`${head}: forwarded ${forwarded} of ${asked.length} message(s) asked`];
  if (forwarded !== asked.length) {
    lines.push(`  asked ids: ${asked.join(", ")} (a missing or protected message is not forwarded)`);
    lines.push("  read the destination before forwarding again: a second forward duplicates what did arrive");
  }
  return { text: lines.join("\n"), ok: forwarded === asked.length };
}
