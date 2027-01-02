#!/usr/bin/env bun
/**
 * gmail-drafts-audit — sweep a mailbox's Drafts folder for drafts that are no longer in play.
 *
 * `gmail-draft.ts` checks each new draft against the folder as it is made. This is the sweep for the
 * moment a batch changes shape: items merged, withdrawn, re-ranked or redrafted, when the drafts in
 * play are known (a manifest of draft ids) and everything else to the same people is suspect.
 *
 * USAGE
 *   bun gmail-drafts-audit.ts --account <tokenbase>
 *     [--keep <draftId>[,<draftId>...]]...  # the drafts still in play; repeatable
 *     [--keep-file <file>]...                # any file; every draft id in it (r123… / r-123…) is kept
 *     [--prune]                              # delete what is flagged, then prove it is gone (not on the google-mcp route)
 *
 * FINDINGS (see lingering-drafts.ts)
 *   superseded   a newer draft repeats it: same sender, a shared recipient, the same subject once
 *                Braille Tally cells, "Re:" and case are ignored
 *   outOfPlay    only with a keep list: same sender and a shared recipient as a kept draft, not kept
 *   missingKept  kept ids that are not in the folder (already sent, deleted or redrafted). --prune
 *                REFUSES while any is missing: a stale keep list would otherwise delete the very
 *                draft that replaced the missing one. Fix the list first.
 *
 * Only To addresses count: a draft whose To shares no address with a kept draft's To is never
 * flagged, even when the same person is copied on both, so unrelated drafts are left alone.
 *
 * PRIVATE ADDRESSES (gmail-cli/lib/private-addresses.ts): a draft to or from a listed address,
 * or in a thread that involves one, is never listed, flagged or pruned; only their number is
 * reported (`withheld`). A list file that exists but cannot be read refuses the run (exit 6).
 *
 * An address on the drop list of the account (gmail-cli/lib/drop-rules.ts) keeps a draft out too; those are `dropped`.
 *
 * OUTPUT: one JSON object {account, scanned, kept, superseded, outOfPlay, missingKept, pruned, withheld}.
 * EXIT: 0 nothing lingers (or everything flagged was pruned and is gone) · 1 usage or failure, or
 * --prune refused because a kept id is missing · 2 could not read or check the whole Drafts folder ·
 * 3 drafts linger (listed; re-run with --prune to delete them) · 6 private-address list unreadable.
 */
import { connect, type Connection } from "./gmail-draft.ts";
import { ArgumentError, atMost, readArguments, type Arguments } from "./gmail-cli/lib/arguments.ts";
import { auditScreened, describe, droppedLine, listDraftMeta, type DraftMeta } from "./lingering-drafts.ts";
import { PRIVATE_LIST_EXIT, READER_LINE, forReader, loadPrivateAddresses, privateThreadsOrThrow, screeningRun, withheldLine, type PrivateAddresses } from "./gmail-cli/lib/private-addresses.ts";
import { SignInError } from "./gmail-cli/lib/sign-in-error.ts";

export const USAGE = "usage: gmail-drafts-audit.ts --account <tokenbase> [--keep <id>[,<id>...]]... [--keep-file <file>]... [--prune]";

const DRAFT_ID = /\br-?\d{12,}\b/g;

export interface AuditArgs {
  account: string;
  keep: string[];
  keepFiles: string[];
  prune: boolean;
}

export function parseAuditArgs(argv: string[]): AuditArgs {
  let given: Arguments;
  try {
    given = readArguments(argv, { account: { value: "a value" }, keep: { value: "a value", many: true }, "keep-file": { value: "a value", many: true }, prune: {} });
    atMost(0, given.words);
  } catch (e) {
    // An ignored draft id would be deleted by --prune.
    throw e instanceof ArgumentError ? new Error(`REFUSED: ${e.message}. Nothing was read or deleted.\n${USAGE}`) : e;
  }
  const account = given.one("account") ?? process.env.GMAIL_DRAFT_ACCOUNT;
  if (!account) throw new Error(USAGE);
  const keep = given.all("keep").flatMap((v) => v.split(",").map((s) => s.trim()).filter(Boolean));
  return { account, keep, keepFiles: given.all("keep-file"), prune: given.has("prune") };
}

/** Every draft id written anywhere in a text (a manifest, a log, a note). */
export function draftIdsIn(text: string): string[] {
  return [...new Set(text.match(DRAFT_ID) ?? [])];
}

const brief = (d: DraftMeta) => ({ id: d.id, to: d.to, subject: d.subject, date: d.date ? new Date(d.date).toISOString() : null });

if (import.meta.main) {
  let args: AuditArgs;
  const keep = new Set<string>();
  try {
    args = parseAuditArgs(process.argv.slice(2));
    for (const id of args.keep) keep.add(id);
    for (const f of args.keepFiles) for (const id of draftIdsIn(await Bun.file(f).text())) keep.add(id);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  let privateList: PrivateAddresses | null;
  try {
    privateList = loadPrivateAddresses();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(PRIVATE_LIST_EXIT);
  }
  let drafts: DraftMeta[];
  let connection: Connection;
  try {
    connection = await connect(args.account, privateList, args.prune);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(e instanceof SignInError ? e.exitCode : 1);
  }
  const { call, source, mailbox } = connection;
  privateList = forReader(privateList, source.reads);
  if (args.prune && mailbox) {
    console.error("REFUSED --prune: this account uses Google's MCP connection, which cannot delete a draft. Run without --prune; the owner deletes the flagged drafts in Gmail.");
    process.exit(1);
  }
  try {
    drafts = await listDraftMeta(call, 8, privateList, source.drops);
  } catch (e) {
    console.error(`could not read the Drafts folder: ${(e as Error).message}`);
    process.exit(2);
  }
  // Private addresses: a private draft is neither compared, listed nor pruned; only the count is reported.
  let found: Awaited<ReturnType<typeof auditScreened>>;
  try {
    const checks = screeningRun(); // one time budget for both screenings
    found = await auditScreened(drafts, keep, (refs) => privateThreadsOrThrow(source, refs, privateList, checks), !!source.reads);
  } catch (e) {
    console.error(`could not check the Drafts folder, nothing was listed or deleted: ${(e as Error).message}`);
    process.exit(2);
  }
  const { withheld } = found;
  // A reader is told nothing about other drafts, so it gets no counts.
  const { reads } = source;
  if (reads) console.error(READER_LINE);
  else if (withheld > 0) console.error(withheldLine(withheld, "draft", !!source.closed));
  const dropped = drafts.filter((d) => d.dropped).length;
  if (dropped > 0 && !reads) console.error(droppedLine(dropped));
  const flagged = [...found.superseded.map((s) => s.draft), ...found.outOfPlay];
  const pruned: string[] = [];
  let lingering = flagged;
  if (args.prune && found.missingKept.length > 0) {
    console.error(
      `REFUSED --prune: ${found.missingKept.length} kept id(s) are not ${source.reads ? "among the drafts of this reader" : "in the Drafts folder"} (${found.missingKept.join(", ")}). ` +
        `If one was redrafted, its replacement is among the flagged drafts below and would be deleted. Correct the keep list, then re-run. Nothing was deleted.`,
    );
    for (const d of flagged) console.error(`flagged     ${describe(d)}`);
    process.exit(1);
  }
  if (args.prune && flagged.length > 0) {
    for (const d of flagged) {
      await call(`drafts/${d.id}`, "DELETE");
      pruned.push(d.id);
    }
    const left = new Set((await listDraftMeta(call, 8, privateList, source.drops)).map((d) => d.id));
    lingering = flagged.filter((d) => left.has(d.id));
  }
  for (const s of found.superseded) console.error(`superseded  ${describe(s.draft)}\n            by ${describe(s.by)}`);
  for (const d of found.outOfPlay) console.error(`out of play ${describe(d)}`);
  for (const id of found.missingKept) console.error(`kept but not ${source.reads ? "among the drafts of this reader" : "in the folder"}: ${id}`);
  if (pruned.length > 0) console.error(`pruned ${pruned.length}: ${pruned.join(", ")}`);
  console.log(
    JSON.stringify({
      account: args.account,
      ...(reads ? {} : { scanned: drafts.length }),
      kept: [...keep],
      superseded: found.superseded.map((s) => ({ ...brief(s.draft), by: s.by.id })),
      outOfPlay: found.outOfPlay.map(brief),
      missingKept: found.missingKept,
      pruned,
      ...(reads ? {} : { withheld }),
      ...(source.drops && !reads ? { dropped } : {}),
    }),
  );
  process.exit(lingering.length > 0 ? 3 : 0);
}
