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
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { gmail_v1 } from "@googleapis/gmail";

import {
  PRIVATE_ADDRESSES_ENV,
  PRIVATE_EXIT,
  REPLY_LINES,
  bodyIsPrivate,
  withInternalDate,
  PRIVATE_LIST_EXIT,
  PrivateListError,
  PrivateMessageError,
  UncheckedThreadError,
  MAX_REPLY_LINKS,
  headersArePrivate,
  probeMessageId,
  subjectIsPrivate,
  loadPrivateAddresses,
  parsePrivateAddresses,
  restThreadSource,
  textIsPrivate,
  privateThreads,
  withheldLine,
  type PrivateAddresses,
  type ThreadSource,
} from "./private-addresses.ts";
import { clientThreadSource, exportEmails, listEmails, messageExists, readEmail, searchEmails } from "./gmail.ts";
import { readEmailWithImages } from "./gmail-images.ts";
import { createDraft, listDrafts } from "./gmail-drafts.ts";
import { withoutStandardSettings } from "../../testing/no-settings.ts";

withoutStandardSettings();

const OWNER_ONLY = "owner@example.com";
const threadIsPrivate = async (src: ThreadSource, thread: string, l: PrivateAddresses) => (await privateThreads(src, [thread], l)).has(thread);
const list = parsePrivateAddresses(`# private\n\n  ${OWNER_ONLY.toUpperCase()}  \n`);

// ── the fake mailbox ─────────────────────────────────────────────────────────────────────────────

interface FakeMsg {
  id: string;
  threadId: string;
  headers: Record<string, string>;
  snippet?: string;
  body?: string;
  draftId?: string;
  labelIds?: string[];
  internalDate?: string;
  html?: string;
}

interface Call {
  api: string;
  id?: string;
  format?: string;
  fields?: string;
  q?: string;
}

function fakeClient(msgs: FakeMsg[], opts: { failLinkLookup?: boolean } = {}) {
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
    if (m.internalDate !== undefined && (!fields || fields.includes("internalDate"))) out.internalDate = m.internalDate;
    if (format === "metadata") out.payload = { headers: headerList(m, only) };
    if (format === "minimal" && m.labelIds) out.labelIds = m.labelIds;
    if (format === "full") {
      out.payload = m.html === undefined
        ? { headers: headerList(m), mimeType: "text/plain", body: { size: Buffer.byteLength(m.body ?? ""), data: Buffer.from(m.body ?? "").toString("base64url") } }
        : {
            headers: headerList(m),
            mimeType: "multipart/alternative",
            parts: [
              { mimeType: "text/plain", body: { size: Buffer.byteLength(m.body ?? ""), data: Buffer.from(m.body ?? "").toString("base64url") } },
              { mimeType: "text/html", body: { data: Buffer.from(m.html).toString("base64url") } },
            ],
          };
    }
    if (fields && !fields.includes("payload")) delete out.payload;
    return out;
  };
  const client = {
    users: {
      messages: {
        list: async (p: { q?: string } = {}) => {
          calls.push({ api: "messages.list", ...(p.q ? { q: p.q } : {}) });
          const rfc = p.q?.match(/^rfc822msgid:(.+)$/)?.[1];
          if (rfc !== undefined) {
            if (opts.failLinkLookup) throw new Error("503");
            const hits = msgs.filter((m) => (m.headers["Message-ID"] ?? "").replace(/[<>]/g, "") === rfc);
            return { data: { messages: hits.map((m) => ({ id: m.id, threadId: m.threadId })) } };
          }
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
      labels: {
        list: async () => {
          calls.push({ api: "labels.list" });
          return { data: { labels: [{ id: "Label_7", name: "Privacy" }, { id: "Label_8", name: "Other" }] } };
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

// ── the required lines ───────────────────────────────────────────────────────────────────────────

describe("the required-lines file beside the list", () => {
  const DOMAIN_LINE = "no-ai-domain example.com";
  const CUT_LINE = `${OWNER_ONLY} before 2026-12-28T00:00:00Z`;
  let path: string;
  const requires = (text: string) => writeFileSync(`${path}.required`, text);
  const refusal = (): string => {
    let err: unknown;
    try {
      loadPrivateAddresses(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PrivateListError);
    expect((err as PrivateListError).exitCode).toBe(PRIVATE_LIST_EXIT);
    return (err as Error).message;
  };
  beforeEach(() => {
    path = join(dir, "guarded.txt");
  });

  test("a list that holds every required line loads as usual, its other lines included", () => {
    writeFileSync(path, `# mine\n${CUT_LINE}\nother@example.org\n${DOMAIN_LINE}\n`);
    requires(`# must be there\n\n${DOMAIN_LINE}\n${CUT_LINE}\n`);
    const loaded = loadPrivateAddresses(path);
    expect(loaded?.entries).toHaveLength(2);
    expect(loaded?.noAiDomains).toEqual(["example.com"]);
  });

  test("a missing list refuses instead of turning screening off", () => {
    requires(`${DOMAIN_LINE}\n`);
    expect(refusal()).toContain("does not exist");
  });

  test("an empty list, or one with comments only, refuses", () => {
    requires(`${DOMAIN_LINE}\n`);
    for (const text of ["", "\n \n", "# nothing here\n"]) {
      writeFileSync(path, text);
      expect(refusal()).toContain("line 1");
    }
  });

  test("a list that lacks one line refuses, naming its line number in the required file and not the line", () => {
    writeFileSync(path, `${DOMAIN_LINE}\n`);
    requires(`# note\n${DOMAIN_LINE}\n${CUT_LINE}\n`);
    const message = refusal();
    expect(message).toContain("line 3");
    expect(message).not.toContain("owner@");
    expect(message).not.toContain("example.com");
  });

  test("a required line that is only a comment in the list, or only part of a line, does not count", () => {
    requires(`${OWNER_ONLY}\n`);
    for (const text of [`# ${OWNER_ONLY}\n`, `co-${OWNER_ONLY}\n`, `${CUT_LINE}\n`]) {
      writeFileSync(path, text);
      expect(refusal()).toContain("line 1");
    }
  });

  test("another cut-off time than the required one refuses", () => {
    writeFileSync(path, `${OWNER_ONLY} before 2026-12-01T00:00:00Z\n`);
    requires(`${CUT_LINE}\n`);
    refusal();
  });

  test("case, the amount of white space and the line ending do not matter", () => {
    writeFileSync(path, "  NO-AI-Domain \t EXAMPLE.com \r\n");
    requires(`${DOMAIN_LINE}\n`);
    expect(loadPrivateAddresses(path)?.noAiDomains).toEqual(["example.com"]);
  });

  test("a required file that names no line refuses: it is damaged, not a wish for no check", () => {
    writeFileSync(path, `${DOMAIN_LINE}\n`);
    for (const text of ["", "# nothing here\n"]) {
      requires(text);
      expect(refusal()).toContain("names no line");
    }
  });

  test("a required file that exists but cannot be read refuses", () => {
    writeFileSync(path, `${DOMAIN_LINE}\n`);
    symlinkSync(join(dir, "gone.txt"), `${path}.required`); // a dangling link: there, and unreadable
    expect(refusal()).toContain("cannot be read");
  });

  test("without a required file nothing changes: no list is null, an empty list screens nothing", () => {
    expect(loadPrivateAddresses(path)).toBeNull();
    writeFileSync(path, "");
    expect(loadPrivateAddresses(path)?.entries).toEqual([]);
  });

  test("the file guards only the list it stands beside", () => {
    requires(`${DOMAIN_LINE}\n`);
    expect(loadPrivateAddresses(join(dir, "nope.txt"))).toBeNull();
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
    const { norm } = g.entries[0]!;
    expect(textIsPrivate(norm.replace("nosuch", "no.such"), parsePrivateAddresses(`visible-address ${norm}`))).toBe(true);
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
    expect(withheldLine(2)).toBe("2 messages left out: in a conversation that involves a private address (only the owner reads them).");
  });
});

// ── thread screening ─────────────────────────────────────────────────────────────────────────────

describe("thread screening", () => {
  test("headers are asked for without a snippet, and a header match skips the snippet call", async () => {
    const asked: string[] = [];
    const src = restThreadSource(async (path) => {
      asked.push(path);
      return { messages: [{ id: "x", payload: { headers: [{ name: "From", value: OWNER_ONLY }] } }] };
    });
    expect(await threadIsPrivate(src, "t1", list)).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("format=metadata");
    expect(decodeURIComponent(asked[0]!)).toContain("fields=messages(id,internalDate,payload/headers)");
    expect(asked[0]).not.toContain("snippet");
  });

  test("a forwarded copy shown only in a snippet makes the thread private", async () => {
    const src = restThreadSource(async (path) =>
      path.includes("snippet")
        ? { messages: [{ id: "x", snippet: `---------- Forwarded message --------- From: O &lt;${OWNER_ONLY}&gt;` }] }
        : { messages: [{ id: "x", payload: { headers: [{ name: "From", value: "relay@example.org" }] } }] },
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

// ── the NO AI rule ───────────────────────────────────────────────────────────────────────────────

const COMPANY = "example.com";
const noAi = parsePrivateAddresses(`no-ai-domain ${COMPANY.toUpperCase()}\n`);
const msg = (subject: string, to = `hello@${COMPANY}`) => [
  { name: "From", value: "Someone <someone@example.net>" },
  { name: "To", value: to },
  { name: "Subject", value: subject },
];

describe("the NO AI subject", () => {
  const yes = [
    "NO AI",
    "no ai",
    "NOAI",
    "NO-AI",
    "NO_AI",
    "NO\u2013AI", // en dash
    "NO\u2014AI", // em dash
    "NO\u2212AI", // minus sign
    "NO\u2010AI", // hyphen
    "NO\u00a0AI", // no-break space
    "NO\u3000AI", // ideographic space
    "\uff2e\uff2f \uff21\uff29", // full-width letters
    "\uff4e\uff4f\uff41\uff49",
    "\u8bf7NO AI\u5220\u9664", // Chinese text directly before and after
    "NO AI\u8bf7\u5220\u9664",
    "Re: NO AI request",
    "Fwd: [NO AI] question",
    "RE: Fw: no-ai",
    "(no ai)",
    "NO\u200bAI", // zero-width space
    "NO&#32;AI", // entities, as text or in a preview made from HTML
    "NO&nbsp;AI",
    "NO&#xA0;AI",
    "NO&#32AI", // browsers read a number without its semicolon too
    "NO&ensp;AI",
    "&#78;&#79; &#x41;&#x49;",
    "NO\u2003AI", // em space
    "NO\u202fAI", // narrow no-break space
    "NO%20AI",
    "NO   AI",
    "no ai 2026",
    "\u039d\u039f \u0391\u0399", // Greek look-alikes
  ];
  for (const s of yes) test(`private: ${JSON.stringify(s)}`, () => expect(subjectIsPrivate(s)).toBe(true));
  const no = ["noair", "piano aid", "Casino AI", "snow ai", "No aid needed", "nonai", "Lunch", "NO A I", "", "piano&nbsp;aid", "Q&A NO. 5"];
  for (const s of no) test(`ordinary: ${JSON.stringify(s)}`, () => expect(subjectIsPrivate(s)).toBe(false));
  test("either reading hides: as written, and with everything decoded", () => {
    for (const s of ["NO AI%50", "NO AI&#65;", "%41NO AI", "&#97;NO AI", "NO AI&copy;", "NO&#00000032;AI", "NO&#x000020;AI", "NO&Tab;AI", "NO&hairsp;AI", "NO%C2%A0AI", "&#0078;O AI"]) {
      expect([s, subjectIsPrivate(s)]).toEqual([s, true]);
    }
    for (const s of ["piano%20aid", "NO&Tab;AIM", "R&D: no aid; plan", "50% no-aim"]) expect([s, subjectIsPrivate(s)]).toEqual([s, false]);
  });
  test("an unreadable subject counts as NO AI", () => {
    expect(subjectIsPrivate("=?x-unknown?B?AAAA?=")).toBe(true);
    expect(subjectIsPrivate("broken \ufffd text")).toBe(true);
    expect(subjectIsPrivate(undefined)).toBe(true);
    expect(subjectIsPrivate(null)).toBe(true);
  });
});

describe("the NO AI domain condition", () => {
  test("a NO AI subject to the listed domain is private", () => {
    expect(headersArePrivate(msg("NO AI please"), noAi)).toBe(true);
  });
  test("an ordinary subject to the listed domain is not", () => {
    expect(headersArePrivate(msg("Lunch"), noAi)).toBe(false);
  });
  test("the same NO AI subject with no listed-domain address is not private", () => {
    expect(headersArePrivate(msg("NO AI please", "friend@example.org"), noAi)).toBe(false);
  });
  test("a subdomain counts, a look-alike domain does not", () => {
    expect(headersArePrivate(msg("NO AI", `x@mail.${COMPANY}`), noAi)).toBe(true);
    expect(headersArePrivate(msg("NO AI", `x@${COMPANY}.evil.org`), noAi)).toBe(false);
    expect(headersArePrivate(msg("NO AI", `x@not${COMPANY}`), noAi)).toBe(false);
  });
  test("every address header counts, Subject and reply links do not", () => {
    for (const name of ["From", "Cc", "Bcc", "Delivered-To", "X-Forwarded-To", "X-Gm-Original-To", "Reply-To", "Resent-To"]) {
      expect(headersArePrivate([{ name: "To", value: "a@example.org" }, { name, value: `b@${COMPANY}` }, { name: "Subject", value: "NO AI" }], noAi)).toBe(true);
    }
    expect(headersArePrivate([{ name: "To", value: "a@example.org" }, { name: "Subject", value: `NO AI for b@${COMPANY}` }], noAi)).toBe(false);
    expect(headersArePrivate([{ name: "To", value: "a@example.org" }, { name: "References", value: `<id@${COMPANY}>` }, { name: "Subject", value: "NO AI" }], noAi)).toBe(false);
  });
  test("an RFC 2047 encoded NO AI subject is decoded and matched", () => {
    const enc = `=?UTF-8?B?${Buffer.from("\u8bf7 NO AI").toString("base64")}?=`;
    expect(headersArePrivate(msg(enc), noAi)).toBe(true);
    const q = "=?UTF-8?Q?no=5Fai?=";
    expect(headersArePrivate(msg(q), noAi)).toBe(true);
  });
  test("an encoded subject that cannot be decoded counts as NO AI", () => {
    expect(headersArePrivate(msg("=?UTF-8?B?/w==?="), noAi)).toBe(true); // byte 0xFF decodes to U+FFFD
  });
  test("empty or malformed headers are private when screening is on, and only then", () => {
    expect(headersArePrivate([], noAi)).toBe(true);
    expect(headersArePrivate(undefined, noAi)).toBe(true);
    expect(headersArePrivate([{ name: "Subject", value: null }], noAi)).toBe(true);
    expect(headersArePrivate([], null)).toBe(false);
  });
});

describe("the no-ai-domain line", () => {
  test("parses case-insensitively, alongside addresses", () => {
    const both = parsePrivateAddresses(`# private\n${OWNER_ONLY}\nNO-AI-DOMAIN Example.COM.\nno-ai-domain example.org\n`);
    expect(both.entries).toHaveLength(1);
    expect(both.noAiDomains).toEqual(["example.com", "example.org"]);
  });
  test("a domain line alone turns screening on", () => {
    expect(headersArePrivate(msg("NO AI"), parsePrivateAddresses("no-ai-domain example.com\n"))).toBe(true);
  });
  test("a bad domain line refuses with exit 6, naming the line number only", () => {
    for (const bad of ["no-ai-domain", "no-ai-domain example", "no-ai-domain exa mple.com", "no-ai-domain @example.com"]) {
      let err: unknown;
      try {
        parsePrivateAddresses(`${OWNER_ONLY}\n${bad}\n`, "f");
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PrivateListError);
      expect((err as PrivateListError).exitCode).toBe(PRIVATE_LIST_EXIT);
      expect((err as Error).message).toContain("line 2");
    }
  });
});

/** t-noai: a NO AI request; t-reply: a reply to it whose subject changed (a new Gmail thread); t-plain: ordinary. */
const noAiMailbox = (): FakeMsg[] => [
  { id: "m1", threadId: "t-plain", headers: { From: "Ann <ann@example.net>", To: `hello@${COMPANY}`, Subject: "Lunch", "Message-ID": "<lunch@example.net>" }, snippet: "noon", body: "noon" },
  { id: "n1", threadId: "t-noai", headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "NO AI request", "Message-ID": "<req@example.net>" }, snippet: "private words", body: "private words" },
  { id: "n2", threadId: "t-noai", headers: { From: `me@${COMPANY}`, To: "vol@example.net", Subject: "Re: NO AI request", "Message-ID": "<ans@example.com>", "In-Reply-To": "<req@example.net>" }, snippet: "answer", body: "answer" },
  {
    id: "r1",
    threadId: "t-reply",
    headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "something else", "Message-ID": "<r1@example.net>", "In-Reply-To": "<ans@example.com>", References: "<req@example.net> <ans@example.com>" },
    snippet: "reply words",
    body: "reply words",
  },
];

describe("NO AI through the CLI library", () => {
  beforeEach(() => writeFileSync(process.env[PRIVATE_ADDRESSES_ENV]!, `no-ai-domain ${COMPANY}\n`));

  test("list leaves out the NO AI thread and the changed-subject reply, without fetching their snippets or bodies", async () => {
    const { client, calls } = fakeClient(noAiMailbox());
    let withheld = -1;
    const emails = await listEmails(client, { maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id)).toEqual(["m1"]);
    expect(withheld).toBe(3);
    for (const id of ["n1", "n2", "r1"]) expect(fetchedBodyOf(calls, id)).toBe(false);
    for (const t of ["t-noai", "t-reply"]) expect(calls.some((c) => c.api === "threads.get" && c.id === t && c.fields?.includes("snippet"))).toBe(false);
  });

  test("read refuses a reply linked to a NO AI message, before its body is fetched", async () => {
    const { client, calls } = fakeClient(noAiMailbox());
    await expect(readEmail(client, "r1")).rejects.toBeInstanceOf(PrivateMessageError);
    expect(fetchedBodyOf(calls, "r1")).toBe(false);
    expect(calls.some((c) => c.q === "rfc822msgid:ans@example.com")).toBe(true);
  });

  test("search and export leave them out the same way", async () => {
    const { client } = fakeClient(noAiMailbox());
    expect((await searchEmails(client, { query: "x", maxResults: 10, onWithheld: () => {} })).map((e) => e.id)).toEqual(["m1"]);
    const out = join(dir, "noai.json");
    await exportEmails(client, { query: "x", outputPath: out, maxResults: 10, onWithheld: () => {} });
    expect(readFileSync(out, "utf-8")).not.toContain("NO AI");
  });

  test("a reply link that cannot be followed closes the thread, without calling it private", async () => {
    const { client, calls } = fakeClient(noAiMailbox(), { failLinkLookup: true });
    await expect(readEmail(client, "r1")).rejects.toBeInstanceOf(UncheckedThreadError);
    expect(fetchedBodyOf(calls, "r1")).toBe(false);
  });

  test(`more than ${MAX_REPLY_LINKS} reply links close the thread without a lookup`, async () => {
    const refs = Array.from({ length: MAX_REPLY_LINKS + 1 }, (_, i) => `<x${i}@example.net>`).join(" ");
    const msgs: FakeMsg[] = [{ id: "z1", threadId: "t-z", headers: { From: "a@example.net", To: `hello@${COMPANY}`, Subject: "Lunch", References: refs }, body: "z" }];
    const { client, calls } = fakeClient(msgs);
    await expect(readEmail(client, "z1")).rejects.toBeInstanceOf(PrivateMessageError);
    expect(calls.some((c) => c.q?.startsWith("rfc822msgid:"))).toBe(false);
  });

  test("ordinary mail with a NO AI subject outside the listed domain still reads, and ordinary replies follow links harmlessly", async () => {
    const msgs: FakeMsg[] = [
      { id: "o1", threadId: "t-o", headers: { From: "a@example.net", To: "b@example.org", Subject: "NO AI", "Message-ID": "<o1@example.net>" }, body: "fine" },
      { id: "o2", threadId: "t-o2", headers: { From: "b@example.org", To: `hello@${COMPANY}`, Subject: "changed", "In-Reply-To": "<lunch@example.net>" }, body: "also fine" },
      ...noAiMailbox().slice(0, 1),
    ];
    const { client } = fakeClient(msgs);
    expect((await readEmail(client, "o1"))?.body).toBe("fine");
    expect((await readEmail(client, "o2"))?.body).toBe("also fine");
  });

  test("a draft reply into a NO AI thread is refused", async () => {
    const { client, calls } = fakeClient(noAiMailbox());
    await expect(createDraft(client, { to: "vol@example.net", subject: "Re: x", body: "hi", replyToMessageId: "r1" })).rejects.toBeInstanceOf(PrivateMessageError);
    expect(calls.some((c) => c.api === "drafts.create")).toBe(false);
  });

  test("the REST thread source follows reply links with ids only", async () => {
    const asked: string[] = [];
    const src = restThreadSource(async (path) => {
      asked.push(decodeURIComponent(path));
      if (path.startsWith("messages?")) return { messages: [{ id: "n1", threadId: "t-noai" }] };
      if (path.startsWith("threads/t-noai")) return { messages: [{ id: "x", payload: { headers: msg("NO AI") } }] };
      return { messages: [{ id: "x", payload: { headers: [...msg("other"), { name: "In-Reply-To", value: "<req@example.net>" }] } }] };
    });
    expect(await threadIsPrivate(src, "t-reply", noAi)).toBe(true);
    expect(asked.some((p) => p.startsWith("messages?q=rfc822msgid:req@example.net&includeSpamTrash=true") && p.includes("fields=nextPageToken,messages(id,threadId)"))).toBe(true);
    expect(asked.some((p) => p.includes("snippet"))).toBe(false);
  });

  test("the client thread source asks Gmail for ids only", async () => {
    const { client, calls } = fakeClient(noAiMailbox());
    expect(await clientThreadSource(client).linkedPage("req@example.net")).toEqual({ messages: [{ id: "n1", threadId: "t-noai" }] });
    expect(calls.at(-1)).toMatchObject({ api: "messages.list", q: "rfc822msgid:req@example.net" });
  });
});

describe("the exists probe", () => {
  test("counts messages by Message-ID and names only allowed labels, never reading content", async () => {
    const msgs = noAiMailbox();
    msgs[1]!.labelIds = ["INBOX", "Label_7", "Label_8", "UNREAD", "CATEGORY_UPDATES"];
    const { client, calls } = fakeClient(msgs);
    const r = await messageExists(client, "<req@example.net>", ["Privacy"]);
    expect(r).toEqual({ messageId: "req@example.net", found: 1, labels: ["INBOX", "Privacy"] });
    expect(calls.filter((c) => c.api === "messages.get").every((c) => c.format === "minimal" && c.fields === "id,labelIds")).toBe(true);
    expect(calls.some((c) => c.api === "threads.get")).toBe(false);
    const none = await messageExists(client, "nobody@example.net");
    expect(none).toEqual({ messageId: "nobody@example.net", found: 0, labels: [] });
  });
  test("refuses an id that is not local@domain or could change the query", () => {
    for (const bad of ["", "plain", "a b@example.net", "x@example.net OR subject:hi", "x@y}", "{x@y}", "a@b..c"]) expect(probeMessageId(bad)).toBeNull();
    expect(probeMessageId(" <A.b+c=d$e@mail.example.net> ")).toBe("A.b+c=d$e@mail.example.net");
  });
});

// ── cut-off times ────────────────────────────────────────────────────────────────────────────────

describe("an address with a cut-off time", () => {
  const cut = parsePrivateAddresses(`${OWNER_ONLY} before 2026-12-28T00:00:00Z\n`);
  const at = Date.parse("2026-12-28T00:00:00Z");
  const to = [{ name: "To", value: OWNER_ONLY }];
  test("is private for mail received before the time, not at or after it", () => {
    expect(headersArePrivate(withInternalDate(to, at - 1), cut)).toBe(true);
    expect(headersArePrivate(withInternalDate(to, at), cut)).toBe(false);
    expect(headersArePrivate(withInternalDate(to, at + 60000), cut)).toBe(false);
  });
  test("a missing or unreadable internalDate counts as earlier (fail closed)", () => {
    expect(headersArePrivate(to, cut)).toBe(true);
    expect(headersArePrivate(withInternalDate(to, null), cut)).toBe(true);
    expect(headersArePrivate(withInternalDate(to, "soon"), cut)).toBe(true);
  });
  test("snippet and body scans ignore the cut-off address; an address without a cut-off still counts", () => {
    expect(textIsPrivate(`write to ${OWNER_ONLY}`, cut)).toBe(false);
    expect(textIsPrivate(`write to ${OWNER_ONLY}`, list)).toBe(true);
  });
  test("a bad cut-off refuses every read (exit 6), naming the line only", () => {
    for (const bad of [`${OWNER_ONLY} before`, `${OWNER_ONLY} before tomorrow`, `${OWNER_ONLY} before 2026-12-28`, `${OWNER_ONLY} before 2026-12-28T00:00:00+01:00`, `${OWNER_ONLY} after 2026-12-28T00:00:00Z`]) {
      try {
        parsePrivateAddresses(`# x\n${bad}\n`);
        throw new Error(`accepted: ${bad}`);
      } catch (err) {
        expect(err).toBeInstanceOf(PrivateListError);
        expect((err as PrivateListError).exitCode).toBe(PRIVATE_LIST_EXIT);
        expect((err as Error).message).not.toContain(OWNER_ONLY);
      }
    }
  });
  test("the REST screen asks for internalDate, and a thread of later mail to the address is readable", async () => {
    const asked: string[] = [];
    const src = restThreadSource(async (path) => {
      asked.push(path);
      if (path.includes("format=metadata")) return { messages: [{ id: "x", internalDate: String(at + 1), payload: { headers: to } }] };
      return { messages: [{ id: "x", snippet: "fine" }] };
    });
    expect(await threadIsPrivate(src, "t1", cut)).toBe(false);
    expect(decodeURIComponent(asked[0]!)).toContain("messages(id,internalDate,payload/headers)");
  });
  test("through the CLI library: older mail to the address is left out, later mail is shown", async () => {
    writeFileSync(process.env[PRIVATE_ADDRESSES_ENV]!, `${OWNER_ONLY} before 2026-12-28T00:00:00Z\n`);
    const { client } = fakeClient([
      { id: "old", threadId: "t-old", headers: { From: "Ann <ann@example.net>", To: OWNER_ONLY, Subject: "request" }, internalDate: String(at - 1000), snippet: "s", body: "b" },
      { id: "new", threadId: "t-new", headers: { From: "Ann <ann@example.net>", To: OWNER_ONLY, Subject: "request" }, internalDate: String(at + 1000), snippet: "s", body: "b" },
    ]);
    let withheld = -1;
    const emails = await listEmails(client, { maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id)).toEqual(["new"]);
    expect(withheld).toBe(1);
  });
});

// ── the reply line ───────────────────────────────────────────────────────────────────────────────

describe("the reply line", () => {
  // White space, invisible characters, tags and quote marks at line starts may stand anywhere, however they are written.
  const spaces = ["&Tab;", "&hairsp;", "&NewLine;", "&ZeroWidthSpace;", "&madeup;", "&nbsp", "&shy;", "&#00000032;", "&#x0000000020;", "&#32", "&#9;", "&#8203;", "&#99999999999;", "&#0;", "&amp;nbsp;", "&amp;#32;", "%20", "%C2%A0", "%E2%80%89", " ", "\t", "\u00a0", "\u2009", "\u200b", "\u2060", "\u2800", "\u3164", "\r\n> > ", "\n&gt; ", "\n<span>&gt; ", "<br>&gt;&gt; ", "<b></b>", "<br>", "</p><p class=\"x\">", "&lt;br&gt;".replace("br", "")];
  test.each(spaces)("%p in place of every space quotes it", (gap) => {
    for (const line of REPLY_LINES) {
      expect(bodyIsPrivate(`Hello.${gap}${line.replaceAll(" ", gap)}${gap}Thanks.`)).toBe(true);
      expect(bodyIsPrivate(`<${line.replaceAll(" ", gap)}>`)).toBe(true);
    }
  });
  test.each(["-", "_", " \u2013 ", "*", "\u201d", ".", ". ", "&period; ", "&#46;", "%2E", " > "])("%p is punctuation, so it is another line", (sign) => {
    for (const line of REPLY_LINES) expect(bodyIsPrivate(`Hello. ${line.replace("NO AI", `NO${sign}AI`)} Thanks.`)).toBe(false);
  });
  test("the AI of the line is a whole word", () => {
    const line = REPLY_LINES[1]!;
    for (const after of ["M", "\u03b1", "\u0436", "7", "-2026", "-x", "_1", "_x", "\u20112026", "\uff0d2026", "</b>-2026", "</b><i>2026", "</span>_x"]) expect([after, bodyIsPrivate(`${line}${after}`)]).toEqual([after, false]);
    for (const after of ["", "。", "，谢谢", "谢谢", ".", " - Thanks", "-", "_", " 2026", "\n2026-12-28", "*", ")", "&nbsp;x", "<br>-2026", "</p><p>2026", "</b> 2026"]) expect([after, bodyIsPrivate(`${line}${after}`)]).toEqual([after, true]);
  });
  test("ordinary sentences still do not match", () => {
    for (const s of [
      "回复时请保留邮件主题中的 No. AI-2026-123，以便我们跟踪工单。",
      "回复时请保留邮件主题中的 No AI-2026-123，以便我们跟踪工单。",
      "<p>回复时请保留邮件主题中的 No.&nbsp;AI-2026-123，以便我们跟踪工单。</p>",
      "回覆時請保留郵件主旨中的 No. AI-2026-123。",
      "<p>回复时请保留邮件主题中的 <b>No AI</b>-2026-123，以便我们跟踪工单。</p>",
      "Please keep No. AI in the subject line",
      "Please keep the subject line as it is, and say NO to AI in the text.",
      "Please keep No. 1 in the subject line",
      "Please keep NO AIM in the subject line",
      "Please keep no paid ads in the subject line",
      "There is NO AI in the subject line of this mail",
      "Please keep NO AI out of the subject line",
      "Please do not keep AI in the subject line",
      "请保留邮件主题",
      "邮件主题中的 NO AI 是什么意思？",
      "50% off &amp; free shipping &copy; 2026",
      "%ZZ & %",
    ]) expect([s, bodyIsPrivate(s)]).toEqual([s, false]);
  });
  test.each([
    `${REPLY_LINES[0]} when you reply.`,
    "> Please keep NO AI in the subject\n> line when you reply.",
    ">> Please keep NO AI\r\n>> in the subject line",
    "please keep no ai in the subject line",
    "<blockquote>Please keep <b>NO AI</b> in the<br>subject line</blockquote>",
    "<div>Please keep NO&nbsp;AI in the subject line</div>",
    "<div>Please keep NO&#32;AI in the subject line</div>",
    "Please keep NO&#x20;AI in the subject&#10;line",
    "Please&#160;keep&nbsp;NO&emsp;AI in the subject line",
    "Please keep &#78;&#79;&#8239;AI in the subject line",
    "回复时请保留邮件主题中的 NO&#12288;AI",
    "回复时请保留邮件主题中的 NO AI。",
    "> 回复时请保留邮件主\n> 题中的 NO AI。",
    "回覆時請保留郵件主旨中的 NO AI。",
    "<blockquote>回覆時請保留<br>郵件主旨中的 ＮＯ ＡＩ</blockquote>",
  ])("%p quotes it", (t) => expect(bodyIsPrivate(t)).toBe(true));
  test.each(["Please keep the subject line short", "NO AI tools were used", "Keep NO AI", "", "保留邮件主题"])("%p does not", (t) => expect(bodyIsPrivate(t)).toBe(false));

  const quoting = (): FakeMsg[] => [
    { id: "q1", threadId: "t-q", headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "Re: a new subject" }, snippet: "Thanks", body: "Thanks.\n\nOn Sat, someone wrote:\n> Please keep NO AI in the subject\n> line when you reply." },
    { id: "q2", threadId: "t-html", headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "回复：新的主题" }, snippet: "谢谢", body: "谢谢", html: "<div>谢谢</div><blockquote>回复时请<br>保留邮件主题中的 NO&nbsp;AI。</blockquote>" },
    { id: "q3", threadId: "t-plain", headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "Re: a new subject" }, snippet: "Thanks", body: "Thanks, nothing quoted." },
    { id: "p1", threadId: "t-personal", headers: { From: "Ann <ann@example.net>", To: "me@example.org", Subject: "Re: lunch" }, snippet: "noon", body: "> Please keep NO AI in the subject line" },
    { id: "s1", threadId: "t-ticket", headers: { From: `Support <support@${COMPANY}>`, To: "me@example.org", Subject: "工单进度" }, snippet: "工单", body: "回复时请保留邮件主题中的 No. AI-2026-123，以便我们跟踪工单。" },
    { id: "h1", threadId: "t-hdr", headers: { From: "Vol <vol@example.net>", To: `hello@${COMPANY}`, Subject: "NO AI request" }, snippet: "x", body: "x" },
  ];
  beforeEach(() => writeFileSync(process.env[PRIVATE_ADDRESSES_ENV]!, `no-ai-domain ${COMPANY}\n`));

  test("list leaves out replies under a new subject that quote the line, in plain text and HTML; others stay", async () => {
    const { client, calls } = fakeClient(quoting());
    let withheld = -1;
    const emails = await listEmails(client, { maxResults: 10, onWithheld: (n) => (withheld = n) });
    expect(emails.map((e) => e.id).sort()).toEqual(["p1", "q3", "s1"]);
    expect(withheld).toBe(3);
    // Bodies are read only for no-ai-domain threads that passed the header checks.
    const fullThreads = calls.filter((c) => c.api === "threads.get" && c.format === "full").map((c) => c.id).sort();
    expect(fullThreads).toEqual(["t-html", "t-plain", "t-q", "t-ticket"]);
    expect(calls.some((c) => c.api === "threads.get" && c.id === "t-hdr" && (c.format === "full" || c.fields?.includes("snippet")))).toBe(false);
    for (const id of ["q1", "q2", "h1"]) expect(fetchedBodyOf(calls, id)).toBe(false);
  });

  test("read refuses a quoting reply without fetching it for display", async () => {
    const { client, calls } = fakeClient(quoting());
    await expect(readEmail(client, "q1")).rejects.toBeInstanceOf(PrivateMessageError);
    expect(fetchedBodyOf(calls, "q1")).toBe(false);
  });

  test("for an outside digest, a failed body fetch for a no-ai-domain thread hides it; a source that cannot read the text fails closed", async () => {
    const meta = { messages: [{ id: "x", payload: { headers: [{ name: "To", value: `hello@${COMPANY}` }, { name: "Subject", value: "hi" }] } }] };
    const failing = restThreadSource(async (path) => {
      if (path.includes("format=full")) throw new Error("503");
      if (path.includes("format=metadata")) return meta;
      return { messages: [{ id: "x", snippet: "fine" }] };
    });
    expect(await threadIsPrivate(failing, "t1", noAi)).toBe(true);
    const { payloads: _drop, ...noText } = restThreadSource(async (path) => (path.includes("format=metadata") ? meta : { messages: [{ id: "x", snippet: "fine" }] }));
    expect(await threadIsPrivate(noText as ThreadSource, "t1", noAi)).toBe(true);
  });
});

test("an address with an apostrophe is found whole, however it is written, and is not its own end", () => {
  const [oneil, neil] = ["o'neil@example.com", "neil@example.com"].map((a) => parsePrivateAddresses(a));
  const from = (value: string) => [{ name: "From", value }, { name: "To", value: "me@example.org" }];
  const headers = ["o'neil@example.com", "Ann O'Neil <O'Neil@example.com>", "'o'neil@example.com'"];
  expect(headers.map((v) => [v, headersArePrivate(from(v), oneil!), headersArePrivate(from(v), neil!)])).toEqual(headers.map((v) => [v, true, false]));
  const texts = ["ask o'neil@example.com.", "o&apos;neil@example.com", "mailto:o%27neil@example.com", "o<b>'neil</b>@example.com", "'o'neil@example.com'"];
  expect(texts.map((t) => [t, textIsPrivate(t, oneil!)])).toEqual(texts.map((t) => [t, true]));
  expect(textIsPrivate("ask o'neil@example.com", neil!)).toBe(false);
});
