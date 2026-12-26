// msg-id.ts — put each sent message's own Telegram ID at the end of its footer line (owner decision 2026-12-06).
//
// Telegram assigns a message's ID only once it exists, so the sender sends as before, reads each message back, and edits it
// once: the stored text plus ` · #<id>`, with every entity kept as stored (the footer's italic grows over the suffix, so the
// suffix reads as part of the footer). Then it reads the message back again and fails loudly when the stored text or
// entities differ from that, or the footer does not end with the ID. A failed edit never loses the message: it was sent,
// and the outcome names it.
//
// The ID is Telegram's number for the message in that chat: per chat in supergroups and channels, per account in private
// chats and basic groups. Every stamped message shows Telegram's "edited" mark.

import { Api } from "./vendor/telegram.js";
import { editableEntities, inputUserFromPeer } from "./link-entities.ts";
import { endsWithFooter, footerMsgId, msgIdSuffix } from "./session-footer.ts";

type Entity = Api.TypeMessageEntity;

/** The part of a GramJS client this module uses, so a test can script it. */
export interface StampClient {
  getMessages(peer: any, params: { ids: number[] }): Promise<any[]>;
  editMessage(peer: any, params: any): Promise<unknown>;
  getInputEntity(peer: any): Promise<unknown>;
}

/** A message as read back: its id, raw text, entities and media. */
export interface StoredMessage {
  readonly id: number;
  readonly message?: string;
  readonly entities?: readonly Entity[] | null;
  readonly media?: unknown;
}

// Styles that may cover the footer line; one ending where the text ends is the footer's own and grows over the suffix.
const STYLES = new Set([
  "MessageEntityItalic",
  "MessageEntityBold",
  "MessageEntityUnderline",
  "MessageEntityStrike",
  "MessageEntitySpoiler",
]);

/** The text and entities a stamped message must have: the stored ones plus ` · #<id>`, its trailing styles grown over it. */
export function stampedContent(msg: StoredMessage): { readonly text: string; readonly entities: Entity[] } {
  const raw = msg.message ?? "";
  const suffix = msgIdSuffix(msg.id);
  const entities = (msg.entities ?? []).map((e) => {
    if (STYLES.has(e.className) && e.offset + e.length === raw.length) {
      const Ctor = (Api as any)[e.className];
      return new Ctor({ offset: e.offset, length: e.length + suffix.length }) as Entity;
    }
    return e;
  });
  return { text: raw + suffix, entities };
}

/** One entity as a comparable string: its kind, span, and target (url or user). */
export function entityKey(e: Entity): string {
  const any = e as any;
  const target = any.url ?? (any.userId !== undefined ? `user:${String(any.userId?.userId ?? any.userId)}` : "");
  return `${e.className}@${e.offset}+${e.length}${target ? ` ${target}` : ""}`;
}

/** What is wrong with a stamped message as read back, or undefined when it is exactly what was meant. */
export function stampProblem(after: StoredMessage | undefined, expected: { text: string; entities: readonly Entity[] }, id: number): string | undefined {
  if (!after) {
    return "it could not be read back after the edit";
  }
  const raw = after.message ?? "";
  if (footerMsgId(raw) !== id) {
    return `its stored footer does not end with '${msgIdSuffix(id).trim()}'`;
  }
  if (raw !== expected.text) {
    return "its stored text differs from the sent text plus the ID";
  }
  const want = expected.entities.map(entityKey).join("\n");
  const got = (after.entities ?? []).map(entityKey).join("\n");
  if (want !== got) {
    return `its stored entities changed in the edit (expected [${want.replace(/\n/g, ", ")}], got [${got.replace(/\n/g, ", ")}])`;
  }
  return undefined;
}

/** The outcome for one sent message: stamped, or the reason it was not (the message itself was sent either way). */
export interface StampOutcome {
  readonly id: number;
  readonly ok: boolean;
  readonly problem?: string;
}

/**
 * Edit each sent message once so its footer ends with ` · #<id>`, then read every edited message back and check it. Never
 * throws for one message's failure: each outcome says whether that message was stamped.
 */
export async function stampMessageIds(client: StampClient, peer: unknown, ids: readonly number[]): Promise<StampOutcome[]> {
  const outcomes = new Map<number, StampOutcome>();
  const expected = new Map<number, { text: string; entities: Entity[] }>();
  let before: any[] = [];
  try {
    before = await client.getMessages(peer, { ids: [...ids] });
  } catch (e) {
    return ids.map((id) => ({ id, ok: false, problem: `it could not be read back to learn its ID: ${(e as Error).message}` }));
  }
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i] as number;
    const msg: StoredMessage | undefined = before[i] && before[i].className !== "MessageEmpty" ? before[i] : undefined;
    if (!msg) {
      outcomes.set(id, { id, ok: false, problem: "it could not be read back to learn its ID" });
      continue;
    }
    const raw = msg.message ?? "";
    if (!endsWithFooter(raw)) {
      outcomes.set(id, { id, ok: false, problem: "its stored text does not end with a footer line" });
      continue;
    }
    if (footerMsgId(raw) !== null) {
      outcomes.set(id, { id, ok: false, problem: "its stored footer already ends with a message ID" });
      continue;
    }
    const want = stampedContent({ ...msg, id });
    try {
      // Read-back mentions must go out as InputMessageEntityMentionName, or the edit drops them (link-entities.ts).
      const sendable = await editableEntities(want.entities, async (userId) =>
        inputUserFromPeer(await client.getInputEntity(userId as any)),
      );
      const isText = msg.media === undefined || msg.media === null || msg.media instanceof Api.MessageMediaWebPage;
      await client.editMessage(peer, {
        message: id,
        text: want.text,
        formattingEntities: sendable,
        // A text message keeps its link preview, or its lack of one; a caption leaves the media alone.
        ...(isText ? { linkPreview: msg.media instanceof Api.MessageMediaWebPage } : {}),
      });
      expected.set(id, want);
    } catch (e) {
      outcomes.set(id, { id, ok: false, problem: `the edit that adds its ID failed: ${(e as Error).message}` });
    }
  }
  const edited = [...expected.keys()];
  if (edited.length > 0) {
    let after: any[] = [];
    let readError = "";
    try {
      after = await client.getMessages(peer, { ids: edited });
    } catch (e) {
      readError = (e as Error).message;
    }
    edited.forEach((id, i) => {
      const problem = readError
        ? `it could not be read back after the edit: ${readError}`
        : stampProblem(after[i] ?? undefined, expected.get(id) as { text: string; entities: Entity[] }, id);
      outcomes.set(id, problem === undefined ? { id, ok: true } : { id, ok: false, problem });
    });
  }
  return ids.map((id) => outcomes.get(id) as StampOutcome);
}

/** The stderr lines for the messages that were sent but not stamped, or undefined when all were. */
export function describeStampFailures(outcomes: readonly StampOutcome[], peer: unknown): string | undefined {
  const bad = outcomes.filter((o) => !o.ok);
  if (bad.length === 0) {
    return undefined;
  }
  return bad.map((o) => `  message ${o.id} in ${String(peer)} was sent, but ${o.problem}`).join("\n");
}
