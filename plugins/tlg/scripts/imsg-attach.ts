// imsg-attach.ts — the attachment half of imsg-say (1.3.0): check a --file before the send, find its attachment row in
// chat.db after it, and turn what chat.db shows into a verdict and a ledger record.
//
// Evidence (imsg 0.22.0, openclaw/imsg tag v0.22.0): `imsg send` takes ONE --file (ParsedValues.option() keeps the last
// value), stages a copy under ~/Library/Messages/Attachments/imsg/<uuid>/<basename>, and its AppleScript sends the text
// first and then the file as a separate `send`, so chat.db gets a text row and, after it, an attachment row (text empty,
// message_attachment_join → attachment, transfer_name = the basename; measured on this Mac's chat.db, 2026-12-14).
// imsg reports only the text row's GUID, so nothing ties the attachment row to this send except where and when it is:
// the attachment must be in the text row's own chat, inserted after it (higher ROWID), within ATTACHMENT_WINDOW_S of it,
// with transfer_name exactly the file's name. Two or more such rows are ambiguous, never guessed (exit 3).

import { createHash } from "node:crypto";
import { closeSync, copyFileSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { AttachmentRow, MessageRow } from "./imsg-chatdb.ts";
import type { AttachmentResult, ExitCode, FileRef, Outcome } from "./imsg-ledger.ts";

/** What an attempt came to (imsg-say's Verdict). */
export interface Verdict {
  exit: ExitCode;
  outcome: Outcome;
  reason: string | null;
}

/** How long after the text row its attachment row may be inserted (imsg sends the file right after the text). */
export const ATTACHMENT_WINDOW_S = 60;

/** Where the attachment row must come after: the text row's chat.db position and time. */
export interface After {
  readonly rowid: number | null;
  readonly ns: bigint;
}

/**
 * The attachment row of one sent file: outgoing, named exactly like the file (attachment.transfer_name), inserted after
 * the text row (higher ROWID, date at or after it, within ATTACHMENT_WINDOW_S), and not already claimed by another
 * attempt. `row` is set only when exactly one row qualifies; `candidates` says how many did.
 */
export function pickAttachment(
  rows: readonly AttachmentRow[],
  name: string,
  after: After,
  claimed: ReadonlySet<string> = new Set(),
): { row: AttachmentRow | null; candidates: number } {
  const until = after.ns + BigInt(ATTACHMENT_WINDOW_S) * 1_000_000_000n;
  const matches = rows.filter(
    (a) =>
      a.isFromMe &&
      a.transferName === name &&
      a.date >= after.ns &&
      a.date <= until &&
      (after.rowid === null || a.messageRowid > after.rowid) &&
      !claimed.has(a.attachmentGuid),
  );
  return { row: matches.length === 1 ? matches[0]! : null, candidates: matches.length };
}

/** The ledger's record of one file's attachment row (null fields when chat.db shows none, or several). */
export function attachmentResult(name: string, a: AttachmentRow | null, candidates: number = a ? 1 : 0): AttachmentResult {
  return {
    name,
    rowid: a?.messageRowid ?? null,
    guid: a?.messageGuid ?? null,
    attachment_guid: a?.attachmentGuid ?? null,
    total_bytes: a?.totalBytes ?? null,
    transfer_state: a?.transferState ?? null,
    is_sent: a ? a.isSent : null,
    error: a ? a.error : null,
    candidates,
  };
}

/** Every file's row is settled: found and marked sent, found carrying an error, or ambiguous (it cannot get better). */
export function attachmentsSettled(found: readonly AttachmentResult[]): boolean {
  return found.every((f) => (f.candidates ?? 0) > 1 || (f.rowid !== null && (f.is_sent === true || (f.error ?? 0) !== 0)));
}

/**
 * The verdict once the files are taken into account. A confirmed text part is not enough: each requested file needs
 * exactly one attachment row of its own, marked sent with no error. Anything less is exit 3 (sent_unconfirmed): the text
 * part DID go out, so a failed or missing file is a partial send, and the same request must not simply be sent again
 * (an uncertain outcome blocks the retry until --resend-after-check). `expected` is the number of files requested; fewer
 * results (chat.db could not be read for them) is unconfirmed too.
 */
export function classifyFiles(text: Verdict, textRow: MessageRow | null, found: readonly AttachmentResult[], waitedS: number, expected: number = found.length): Verdict {
  if (text.exit !== 0 || expected === 0) return text;
  const head = `the text part went out as row ${textRow?.rowid ?? "?"}`;
  if (found.length < expected) return { exit: 3, outcome: "sent_unconfirmed", reason: `${head}, but the attachment rows could not be read from chat.db` };
  for (const f of found) {
    if ((f.candidates ?? 0) > 1) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${head}, but ${f.candidates} outgoing attachment rows named ${f.name} follow it; which one is this send's cannot be told` };
    }
    if (f.rowid === null) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${head}, but chat.db shows no outgoing attachment row for ${f.name} within ${waitedS} s` };
    }
    if (f.error !== null && f.error !== 0) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${head}, but the attachment row ${f.rowid} (${f.name}) carries error ${f.error}: a partial send; do not resend before checking` };
    }
    if (!f.is_sent) {
      return { exit: 3, outcome: "sent_unconfirmed", reason: `${head}, but the attachment row ${f.rowid} (${f.name}) is not marked sent (is_sent=0) within ${waitedS} s` };
    }
  }
  return text;
}

/** SHA-256 of a file, read in 1 MiB chunks (memory stays flat whatever the file's size). */
function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * A file the sender may send: it exists, is a regular file (not a directory), is readable and not empty. Its real path
 * is resolved (symlinks and `..` as the filesystem sees them). With `snapshotDir`, the file is first copied there under
 * its own name and the COPY is hashed and returned as `path`, so what is hashed is exactly what imsg sends, even if the
 * original changes while the send waits for the lock. Returns the ledger record (name, size, SHA-256; the content is
 * never kept) with the path to send, or the reason it is refused (naming the file by its name only).
 */
export function checkFile(path: string, snapshotDir: string | null = null): { ok: FileRef & { path: string } } | { problem: string } {
  const name = basename(path);
  let real: string;
  let st: ReturnType<typeof statSync>;
  try {
    real = realpathSync.native(path);
    st = statSync(real);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { problem: `--file ${name}: ${code === "ENOENT" ? "no such file" : `cannot be read (${code ?? "error"})`}` };
  }
  if (st.isDirectory()) return { problem: `--file ${name} is a directory, not a file` };
  if (!st.isFile()) return { problem: `--file ${name} is not a regular file` };
  if (st.size === 0) return { problem: `--file ${name} is empty` };
  let send = real;
  try {
    if (snapshotDir) {
      send = join(snapshotDir, name);
      copyFileSync(real, send);
    }
    const size = statSync(send).size;
    return { ok: { path: send, name, size, sha256: sha256File(send) } };
  } catch (e) {
    return { problem: `--file ${name} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  }
}

/** The sender's argv as the ledger keeps it: each --file value cut to its file name (paths can name private folders). */
export function argvForLedger(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--file" && i + 1 < argv.length) {
      out.push(a, basename(argv[i + 1]!));
      i++;
    } else if (a.startsWith("--file=")) {
      out.push(`--file=${basename(a.slice("--file=".length))}`);
    } else {
      out.push(a);
    }
  }
  return out;
}
