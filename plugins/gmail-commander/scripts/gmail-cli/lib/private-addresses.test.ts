/**
 * Private addresses: offline tests for every read path. No network, no token, no real address.
 *
 * A fake Gmail client records every call, so each test can prove both that private mail is left out
 * or refused AND that its body or snippet was never fetched, and that ordinary mail still comes
 * through unchanged.
 *
 * Run: `bun test` inside scripts/gmail-cli/
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { gmail_v1 } from "@googleapis/gmail";

import {
  PRIVATE_ADDRESSES_ENV,
  PRIVATE_EXIT,
  PRIVATE_LIST_EXIT,
  PrivateListError,
  PrivateMessageError,
  headersArePrivate,
  loadPrivateAddresses,
  parsePrivateAddresses,
  restThreadSource,
  textIsPrivate,
  threadIsPrivate,
  withheldLine,
} from "./private-addresses.ts";
import { exportEmails, listEmails, readEmail, searchEmails } from "./gmail.ts";
import { readEmailWithImages } from "./gmail-images.ts";
import { createDraft, listDrafts } from "./gmail-drafts.ts";

const OWNER_ONLY = "owner@example.com";
const list = parsePrivateAddresses(`# private\n\n  ${OWNER_ONLY.toUpperCase()}  \n`);

// ── the fake mailbox ─────────────────────────────────────────────────────────────────────────────

interface FakeMsg {
  id: string;
  threadId: string;
  headers: Record<string, string>;
  snippet?: string;
  body?: string;
  draftId?: string;
}

interface Call {
  api: string;
  id?: string;
  format?: string;
  fields?: string;
}

function fakeClient(msgs: FakeMsg[]) {
  const calls: Call[] = [];
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const headerList = (m: FakeMsg, only?: string[]) =>
    Object.entries(m.headers)
      .filter(([n]) => !only || only.some((o) => o.toLowerCase() === n.toLowerCase()))
      .map(([name, value]) => ({ name, value }));
  const shape = (m: FakeMsg, format: string, fields?: string, only?: string[]): gmail_v1.Schema$Message => {
    const wantSnippet = !fields || fields.includes("snippet");
    const out: gmail_v1.Schema$Message = { id: m.id, threadId: m.threadId };
    if (wantSnippet) out.snippet = m.snippet ?? "";
    if (format === "metadata") out.payload = { headers: headerList(m, only) };
    if (format === "full") {
      out.payload = {
        headers: headerList(m),
        mimeType: "text/plain",
        body: { data: Buffer.from(m.body ?? "").toString("base64url") },
      };
    }
    if (fields && !fields.includes("payload")) delete out.payload;
    return out;
  };
  const client = {
    users: {
      messages: {
        list: async () => {
          calls.push({ api: "messages.list" });
          return { data: { messages: msgs.filter((m) => !m.draftId).map((m) => ({ id: m.id, threadId: m.threadId })) } };
        },
        get: async (p: { id: string; format: string; fields?: string; metadataHeaders?: string[] }) => {
          calls.push({ api: "messages.get", id: p.id, format: p.format, ...(p.fields ? { fields: p.fields } : {}) });
          const m = byId.get(p.id);
          if (!m) throw new Error("404");
          return { data: shape(m, p.format, p.fields, p.metadataHeaders) };
        },
        attachments: {
          get: async (p: { messageId: string }) => {
            calls.push({ api: "attachments.get", id: p.messageId });
            return { data: { data: "" } };
          },
        },
      },
      threads: {
        get: async (p: { id: string; format: string; fields?: string; metadataHeaders?: string[] }) => {
          calls.push({ api: "threads.get", id: p.id, format: p.format, ...(p.fields ? { fields: p.fields } : {}) });
          return { data: { messages: msgs.filter((m) => m.threadId === p.id).map((m) => shape(m, p.format, p.fields, p.metadataHeaders)) } };
        },
      },
      drafts: {
        list: async () => {
          calls.push({ api: "drafts.list" });
          return { data: { drafts: msgs.filter((m) => m.draftId).map((m) => ({ id: m.draftId, message: { id: m.id, threadId: m.threadId } })) } };
        },
        get: async (p: { id: string; format: string }) => {
          calls.push({ api: "drafts.get", id: p.id, format: p.format });
          const m = msgs.find((x) => x.draftId === p.id)!;
          return { data: { id: p.id, message: shape(m, "metadata") } };
        },
        create: async () => {
          calls.push({ api: "drafts.create" });
          return { data: { id: "r1", message: { id: "new", threadId: "t-new" } } };
        },
      },
      getProfile: async () => ({ data: { emailAddress: "me@example.org" } }),
      settings: { sendAs: { list: async () => ({ data: { sendAs: [{ sendAsEmail: "me@example.org" }] } }) } },
    },
  };
  return { client: client as unknown as gmail_v1.Gmail, calls };
}

/** Two threads: t-plain is ordinary; t-priv holds one ordinary reply and one message from the owner-only address. */
const mailbox = (): FakeMsg[] => [
  { id: "m1", threadId: "t-plain", headers: { From: "Ann <ann@example.net>", To: "me@example.org", Subject: "Lunch" }, snippet: "see you at noon", body: "see you at noon" },
  { id: "m2", threadId: "t-priv", headers: { From: "Bob <bob@example.net>", To: "me@example.org", Subject: "Hello" }, snippet: "plain words", body: "plain words" },
  { id: "m3", threadId: "t-priv", headers: { From: `"O" <${OWNER_ONLY}>`, To: "me@example.org", Subject: "Secret plans" }, snippet: "private words", body: "private words" },
];

let dir: string;
const savedEnv = process.env[PRIVATE_ADDRESSES_ENV];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gmail-private-"));
  const file = join(dir, "private.txt");
  writeFileSync(file, `${OWNER_ONLY}\n`);
  process.env[PRIVATE_ADDRESSES_ENV] = file;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[PRIVATE_ADDRESSES_ENV];
  else process.env[PRIVATE_ADDRESSES_ENV] = savedEnv;
});

const fetchedBodyOf = (calls: Call[], id: string) => calls.some((c) => c.api === "messages.get" && c.id === id && c.format !== "minimal");

// ── the list file ────────────────────────────────────────────────────────────────────────────────

describe("the private-address file", () => {
  test("blank lines and # comments are ignored; case and surrounding space do not matter", () => {
    expect(list.entries).toHaveLength(1);
    expect(textIsPrivate("OWNER@EXAMPLE.COM", list)).toBe(true);
  });

  test("absent file: no screening (null)", () => {
    expect(loadPrivateAddresses(join(dir, "nope.txt"))).toBeNull();
  });

  test("a line that is not one bare address refuses, naming the line number but not the line", () => {
    const f = join(dir, "bad.txt");
    writeFileSync(f, `${OWNER_ONLY}\nOwner <owner2@example.com>\n`);
    let err: unknown;
    try {
      loadPrivateAddresses(f);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PrivateListError);
    expect((err as PrivateListError).exitCode).toBe(PRIVATE_LIST_EXIT);
    expect((err as Error).message).toContain("line 2");
    expect((err as Error).message).not.toContain("owner2");
  });

  test("a file that exists but cannot be read refuses", () => {
    expect(() => loadPrivateAddresses(dir)).toThrow(PrivateListError); // a directory: EISDIR
    if (process.getuid?.() !== 0) {
      const f = join(dir, "locked.txt");
      writeFileSync(f, `${OWNER_ONLY}\n`);
      chmodSync(f, 0o000);
      expect(() => loadPrivateAddresses(f)).toThrow(PrivateListError);
      chmodSync(f, 0o600);
    }
  });

  test("an empty list screens nothing", () => {
    const empty = parsePrivateAddresses("# nobody yet\n");
    expect(headersArePrivate([{ name: "From", value: OWNER_ONLY }], empty)).toBe(false);
  });
});

// ── matching ─────────────────────────────────────────────────────────────────────────────────────

describe("matching a message's headers", () => {
  const SCREENED = [
    "To",
    "Cc",
    "Bcc",
    "Delivered-To",
    "X-Original-To",
    "X-Gm-Original-To",
    "X-Forwarded-To",
    "X-Forwarded-For",
    "Reply-To",
    "From",
    "Sender",
    "Return-Path",
    "Resent-From",
    "Resent-To",
    "X-Original-Sender",
  ];
  for (const name of SCREENED) {
    test(`${name} naming the address is private`, () => {
      expect(headersArePrivate([{ name, value: `Someone <${OWNER_ONLY}>` }], list)).toBe(true);
    });
  }

  test("header names are matched case-insensitively", () => {
    expect(headersArePrivate([{ name: "x-gm-original-to", value: OWNER_ONLY }], list)).toBe(true);
  });

  test("plus-addressing matches the listed base address", () => {
    expect(headersArePrivate([{ name: "To", value: "owner+receipts@Example.com" }], list)).toBe(true);
  });

  test("a listed +tag matches only itself", () => {
    const tagged = parsePrivateAddresses("owner+x@example.com\n");
    expect(textIsPrivate("owner+x@example.com", tagged)).toBe(true);
    expect(textIsPrivate("owner@example.com", tagged)).toBe(false);
    expect(textIsPrivate("owner+y@example.com", tagged)).toBe(false);
  });

  test("gmail.com ignores dots in the local part, so does the screen", () => {
    const g = parsePrivateAddresses("no.such.person.example@gmail.com\n");
    expect(textIsPrivate("NoSuchPersonExample+x@googlemail.com", g)).toBe(true);
  });

  test("an address another address merely contains does not match", () => {
    expect(textIsPrivate("coowner@example.com, owner@example.community", list)).toBe(false);
  });

  test("quoted forward: the address shown inside a display name matches", () => {
    expect(headersArePrivate([{ name: "From", value: `"${OWNER_ONLY} via Team" <team@example.org>` }], list)).toBe(true);
  });

  test("an RFC 2047 encoded display name carrying the address matches", () => {
    const encoded = `=?UTF-8?B?${Buffer.from(`Owner ${OWNER_ONLY}`).toString("base64")}?= <relay@example.org>`;
    expect(headersArePrivate([{ name: "From", value: encoded }], list)).toBe(true);
  });

  test("a forward's subject naming the address matches", () => {
    expect(headersArePrivate([{ name: "Subject", value: `Fwd: note from ${OWNER_ONLY}` }], list)).toBe(true);
  });

  test("an unscreened header is ignored", () => {
    expect(headersArePrivate([{ name: "X-Mailer", value: OWNER_ONLY }], list)).toBe(false);
  });

  test("ordinary mail is not private", () => {
    expect(headersArePrivate([{ name: "From", value: "Ann <ann@example.net>" }, { name: "To", value: "me@example.org" }], list)).toBe(false);
  });

  test("an HTML-escaped snippet still matches", () => {
    expect(textIsPrivate(`From: O &lt;${OWNER_ONLY}&gt;`, list)).toBe(true);
  });

  test("the count line names neither subject nor sender", () => {
    expect(withheldLine(2)).toBe("2 messages left out: to, from or forwarded from a private address (only the owner reads them).");
  });
});

// ── thread screening ─────────────────────────────────────────────────────────────────────────────

describe("thread screening", () => {
  test("headers are asked for without a snippet, and a header match skips the snippet call", async () => {
    const asked: string[] = [];
    const src = restThreadSource(async (path) => {
      asked.push(path);
      return { messages: [{ payload: { headers: [{ name: "From", value: OWNER_ONLY }] } }] };
    });
    expect(await threadIsPrivate(src, "t1", list)).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("format=metadata");
    expect(decodeURIComponent(asked[0]!)).toContain("fields=messages(id,payload/headers)");
    expect(asked[0]).not.toContain("snippet");
  });

  test("a forwarded copy shown only in a snippet makes the thread private", async () => {
    const src = restThreadSource(async (path) =>
      path.includes("snippet")
        ? { messages: [{ snippet: `---------- Forwarded message --------- From: O &lt;${OWNER_ONLY}&gt;` }] }
        : { messages: [{ payload: { headers: [{ name: "From", value: "relay@example.org" }] } }] },
    );
    expect(await threadIsPrivate(src, "t1", list)).toBe(true);
  });
});

// ── the gmail CLI library ────────────────────────────────────────────────────────────────────────

describe("list and search", () => {
  test("a thread holding one private message is left out whole, with a count and no snippet fetched", async () => {
    const { client, calls } = fakeClient(mailbox());
    let withheld = -1;
    const emails = await listEmails(client, { maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id)).toEqual(["m1"]);
    expect(withheld).toBe(2);
    expect(fetchedBodyOf(calls, "m2")).toBe(false);
    expect(fetchedBodyOf(calls, "m3")).toBe(false);
    // The private thread was decided on headers alone: its snippets were never asked for.
    expect(calls.some((c) => c.api === "threads.get" && c.id === "t-priv" && c.fields?.includes("snippet"))).toBe(false);
  });

  test("search leaves the private thread out the same way", async () => {
    const { client } = fakeClient(mailbox());
    let withheld = -1;
    const emails = await searchEmails(client, { query: "anything", maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.subject)).toEqual(["Lunch"]);
    expect(withheld).toBe(2);
  });

  test("ordinary mail comes through unchanged, with its snippet", async () => {
    const { client } = fakeClient(mailbox());
    const [m1] = await listEmails(client, { maxResults: 10, onWithheld: () => {} });
    expect(m1).toMatchObject({ id: "m1", from: "Ann <ann@example.net>", subject: "Lunch", snippet: "see you at noon" });
  });

  test("no list file: behaves as before, without a single screening call", async () => {
    process.env[PRIVATE_ADDRESSES_ENV] = join(dir, "absent.txt");
    const { client, calls } = fakeClient(mailbox());
    const emails = await listEmails(client, { maxResults: 10, onWithheld: () => {} });
    expect(emails.map((e) => e.id)).toEqual(["m1", "m2", "m3"]);
    expect(calls.some((c) => c.api === "threads.get")).toBe(false);
  });

  test("an unreadable list refuses before Gmail is asked anything", async () => {
    writeFileSync(process.env[PRIVATE_ADDRESSES_ENV]!, "not an address\n");
    const { client, calls } = fakeClient(mailbox());
    await expect(listEmails(client, { maxResults: 10 })).rejects.toBeInstanceOf(PrivateListError);
    expect(calls).toHaveLength(0);
  });
});

describe("read", () => {
  test("a message in a private thread is refused, and its body is never fetched", async () => {
    const { client, calls } = fakeClient(mailbox());
    const err = await readEmail(client, "m2").catch((e) => e);
    expect(err).toBeInstanceOf(PrivateMessageError);
    expect((err as PrivateMessageError).exitCode).toBe(PRIVATE_EXIT);
    expect((err as Error).message).not.toContain("Hello");
    expect(fetchedBodyOf(calls, "m2")).toBe(false);
  });

  test("a forwarded copy inside the body is refused", async () => {
    const msgs = mailbox();
    msgs[0]!.body = `FYI\n\n---------- Forwarded message ---------\nFrom: O <${OWNER_ONLY}>\n`;
    const { client } = fakeClient(msgs);
    await expect(readEmail(client, "m1")).rejects.toBeInstanceOf(PrivateMessageError);
  });

  test("images and attachments: nothing is downloaded from a private message", async () => {
    const { client, calls } = fakeClient(mailbox());
    await expect(readEmailWithImages(client, "m3", { saveImages: true, outputDir: dir })).rejects.toBeInstanceOf(PrivateMessageError);
    expect(calls.some((c) => c.api === "attachments.get")).toBe(false);
  });

  test("ordinary mail reads as before", async () => {
    const { client } = fakeClient(mailbox());
    const email = await readEmail(client, "m1");
    expect(email?.body).toBe("see you at noon");
  });
});

describe("export", () => {
  test("a forwarded copy found in one body leaves its whole thread out of the file", async () => {
    const msgs = mailbox().slice(0, 1);
    msgs.push(
      { id: "m5", threadId: "t-fwd2", headers: { From: "relay@example.org", Subject: "Fwd" }, snippet: "fyi", body: `From: ${OWNER_ONLY}` },
      { id: "m6", threadId: "t-fwd2", headers: { From: "relay@example.org", Subject: "Re: Fwd" }, snippet: "thanks", body: "thanks" },
    );
    const { client } = fakeClient(msgs);
    let withheld = -1;
    const emails = await exportEmails(client, { query: "x", outputPath: join(dir, "e2.json"), maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id)).toEqual(["m1"]);
    expect(withheld).toBe(2);
  });

  test("the file holds only ordinary mail, and a forwarded copy in a body is left out too", async () => {
    const msgs = mailbox();
    msgs.push({ id: "m4", threadId: "t-fwd", headers: { From: "relay@example.org", Subject: "Fwd" }, snippet: "fyi", body: `From: ${OWNER_ONLY}` });
    const { client } = fakeClient(msgs);
    const out = join(dir, "export.json");
    let withheld = -1;
    const emails = await exportEmails(client, { query: "x", outputPath: out, maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id)).toEqual(["m1"]);
    expect(withheld).toBe(3);
    const written = readFileSync(out, "utf-8");
    expect(written).not.toContain("Secret plans");
    expect(written).not.toContain(OWNER_ONLY);
  });
});

describe("drafts", () => {
  test("a draft in a private thread is left out before its metadata is fetched", async () => {
    const msgs: FakeMsg[] = [
      { id: "d1m", threadId: "t-plain", draftId: "r-plain", headers: { From: "me@example.org", To: "ann@example.net", Subject: "Re: Lunch" }, snippet: "yes" },
      { id: "d2m", threadId: "t-priv", draftId: "r-priv", headers: { From: "me@example.org", To: OWNER_ONLY, Subject: "Re: Secret" }, snippet: "private" },
    ];
    const { client, calls } = fakeClient(msgs);
    let withheld = -1;
    const drafts = await listDrafts(client, 20, (n) => (withheld = n));
    expect(drafts.map((d) => d.draftId)).toEqual(["r-plain"]);
    expect(withheld).toBe(1);
    expect(calls.some((c) => c.api === "drafts.get" && c.id === "r-priv")).toBe(false);
  });

  test("replying into a private thread is refused before the parent's headers are read or a draft is made", async () => {
    const { client, calls } = fakeClient(mailbox());
    await expect(createDraft(client, { to: "bob@example.net", subject: "Re: Hello", body: "hi", replyToMessageId: "m2" })).rejects.toBeInstanceOf(
      PrivateMessageError,
    );
    expect(calls.some((c) => c.api === "messages.get" && c.format === "metadata")).toBe(false);
    expect(calls.some((c) => c.api === "drafts.create")).toBe(false);
  });

  test("replying to ordinary mail still makes a draft", async () => {
    const { client, calls } = fakeClient(mailbox());
    const r = await createDraft(client, { to: "ann@example.net", subject: "Re: Lunch", body: "yes", replyToMessageId: "m1" });
    expect(r.draftId).toBe("r1");
    expect(calls.some((c) => c.api === "drafts.create")).toBe(true);
  });
});
