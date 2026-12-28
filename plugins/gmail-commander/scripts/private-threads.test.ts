// One answer per thread on every path. A fake Gmail server on localhost stands behind both clients: the
// vendored Google client (the CLI) and gmail-draft.ts's own api() (the raw REST scripts). Made-up data only.
//
// Run: bun test plugins/gmail-commander/scripts/private-threads.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gmail } from "./gmail-cli/vendor/googleapis-gmail.js";
import { exportEmails, listEmails, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { readEmailWithImages } from "./gmail-cli/lib/gmail-images.ts";
import { createDraft, listDrafts, updateDraft } from "./gmail-cli/lib/gmail-drafts.ts";
import * as P from "./gmail-cli/lib/private-addresses.ts";
import { api } from "./gmail-draft.ts";
import { withoutPrivateThreads } from "./lingering-drafts.ts";

const CUT = "2026-12-20T00:00:00Z";
const AT = Date.parse(CUT);
const OWNER = "owner@example.com"; // listed with the cut-off
const BOSS = "boss@example.com"; // listed without one
const SECRET = "Quiet matter"; // the subject and text no refusal may repeat

interface Msg {
  id: string;
  thread?: string;
  from?: string;
  to?: string;
  date?: number | null;
  body?: string;
  /** An HTML-only message, with a snippet that shows nothing. */
  html?: string;
  refs?: string;
}
interface Failing {
  /** Which requests fail: a reply-link lookup, or a thread fetched in this format. */
  on: "links" | "metadata" | "minimal" | "full" | "message";
  status: number;
  /** How many of them fail; the rest are answered. */
  times?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

let msgs: Msg[] = [];
let failing: Failing | undefined;
let atOnce = Number.POSITIVE_INFINITY;
let failures = 0;
let running = 0;
let peak = 0;
let requests: string[] = [];

const shape = (m: Msg, format: string) => ({
  id: m.id,
  threadId: m.thread ?? "t",
  ...(m.date === null ? {} : { internalDate: String(m.date ?? AT + 5) }),
  snippet: (m.html ? "see below" : (m.body ?? SECRET)).slice(0, 60),
  payload: {
    mimeType: m.html ? "text/html" : "text/plain",
    headers: [
      { name: "From", value: m.from ?? "Ann <ann@example.net>" },
      { name: "To", value: m.to ?? "me@example.net" },
      { name: "Subject", value: SECRET },
      { name: "Message-ID", value: `<${m.id}@mail.example.net>` },
      ...(m.refs ? [{ name: "References", value: m.refs }] : []),
    ],
    ...(format === "full" ? { body: { data: Buffer.from(m.html ?? m.body ?? SECRET).toString("base64url") } } : {}),
  },
});

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.split("/me/")[1] ?? "";
    const format = url.searchParams.get("format") ?? "full";
    const rfc = url.searchParams.get("q")?.match(/^rfc822msgid:(.+)@/)?.[1];
    const [kind, id] = path.split("/");
    const what = rfc ? "links" : kind === "threads" ? format : kind === "messages" && id ? "message" : path;
    requests.push(req.method === "GET" ? what : `${req.method} ${path}`);
    peak = Math.max(peak, ++running);
    try {
      if (running > atOnce || (failing?.on === what && failures < (failing.times ?? Infinity))) {
        failures++;
        if (failing?.status === 204) return new Response(null, { status: 204 });
        const body = failing?.body ?? { error: { code: failing?.status ?? 429, message: "no" } };
        return Response.json(body, { status: failing?.status ?? 429, headers: failing?.headers ?? {} });
      }
      await Bun.sleep(5);
      if (req.method !== "GET") return Response.json({ id: "r2", message: { id: "new", threadId: "t" } });
      if (kind === "drafts") return Response.json(id ? { id, message: shape(msgs[0]!, format) } : { drafts: [{ id: "r1", message: { id: "a", threadId: "t" } }] });
      if (kind === "messages" && !id) {
        const found = msgs.filter((m) => !rfc || m.id === rfc).map((m) => ({ id: m.id, threadId: m.thread ?? "t" }));
        // As Gmail does: a lookup that finds nothing has no content at all, not an empty list.
        return found.length > 0 ? Response.json({ messages: found }) : new Response(null, { status: 204 });
      }
      if (kind === "threads") return Response.json({ messages: msgs.filter((m) => (m.thread ?? "t") === id).map((m) => shape(m, format)) });
      const m = msgs.find((x) => x.id === id);
      return m ? Response.json(shape(m, format)) : Response.json({ error: { code: 404, message: "Not Found" } }, { status: 404 });
    } finally {
      running--;
    }
  },
});
const base = `http://localhost:${server.port}`;
const client = gmail({ version: "v1", rootUrl: `${base}/` } as never) as Parameters<typeof readEmail>[0];

const realFetch = globalThis.fetch;
const savedList = process.env[P.PRIVATE_ADDRESSES_ENV];
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gmail-threads-"));
  writeFileSync(join(dir, "list.txt"), `${OWNER} before ${CUT}\n${BOSS}\nno-ai-domain example.org\n`);
  process.env[P.PRIVATE_ADDRESSES_ENV] = join(dir, "list.txt");
  // api() names Gmail's host itself: send it to the fake server, and let nothing leave this machine.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "gmail.googleapis.com" && url.origin !== base) throw new Error(`blocked ${url.hostname}`);
    return realFetch(`${base}${url.pathname}${url.search}`, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (savedList === undefined) delete process.env[P.PRIVATE_ADDRESSES_ENV];
  else process.env[P.PRIVATE_ADDRESSES_ENV] = savedList;
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const reset = () => {
  failures = running = peak = 0;
  requests = [];
};
beforeEach(() => {
  failing = undefined;
  atOnce = Number.POSITIVE_INFINITY;
  reset();
});

type Answer = "shown" | "private" | "unchecked" | "error";

/** A refusal must not carry the address, the subject or the text. */
const refusal = (e: { exitCode?: number; message: string }): Answer => {
  for (const s of [OWNER, BOSS, SECRET, "ann@example.net", "mail.example.net"]) expect(e.message).not.toContain(s);
  return e.exitCode === 5 ? "private" : e.exitCode === 7 ? "unchecked" : "error";
};
const direct = (run: () => Promise<unknown>) => () => run().then((): Answer => "shown", refusal);
const listing = (run: (left: (n: number, unchecked?: number) => void) => Promise<unknown[]>) => async (): Promise<Answer> => {
  let [withheld, unchecked] = [0, 0];
  const shown = await run((n, u = 0) => ([withheld, unchecked] = [n, u])).catch(refusal);
  if (typeof shown === "string") return shown;
  return shown.length > 0 ? "shown" : unchecked > 0 && withheld === 0 ? "unchecked" : withheld > 0 && unchecked === 0 ? "private" : "error";
};
const rest = () => P.restThreadSource((path) => api("fake", path));

const REST = "REST: gmail-draft.ts --reply-to, attribution-parse.ts --id";
const PATHS: Record<string, () => Promise<Answer>> = {
  read: direct(() => readEmail(client, "a")),
  "read --save-images": direct(() => readEmailWithImages(client, "a", { saveImages: true, outputDir: dir })),
  search: listing((left) => searchEmails(client, { query: "x", maxResults: 20, onWithheld: left })),
  list: listing((left) => listEmails(client, { maxResults: 20, onWithheld: left })),
  export: listing((left) => exportEmails(client, { query: "x", maxResults: 20, outputPath: join(dir, "out.json"), onWithheld: left })),
  drafts: listing((left) => listDrafts(client, 20, left)),
  "gmail draft --reply-to": direct(() => createDraft(client, { to: "ann@example.net", from: "me@example.net", subject: "s", body: "b", replyToMessageId: "a" })),
  [REST]: direct(() => P.assertMessageNotPrivate(rest(), "a", P.loadPrivateAddresses())),
};

const everyPath = async (want: Answer) => {
  const got: Record<string, Answer> = {};
  for (const [name, run] of Object.entries(PATHS)) {
    reset();
    got[name] = await run();
  }
  expect(got).toEqual(Object.fromEntries(Object.keys(PATHS).map((n) => [n, want])));
};

const a: Msg = { id: "a" };
const refs = (n: number) => Array.from({ length: n }, (_, i) => `<old${i}@mail.example.net>`).join(" ");

describe("every path gives the same answer for the same thread", () => {
  const cases: Array<[string, Msg[], Answer]> = [
    ["an ordinary thread", [a, { id: "b" }], "shown"],
    ["a private message first", [{ id: "p", from: BOSS, date: AT + 1 }, a], "private"],
    ["a private message last", [a, { id: "b" }, { id: "p", from: BOSS, date: AT + 9 }], "private"],
    ["a private address in a snippet", [a, { id: "p", body: `Forwarded message From: <${BOSS}>` }], "private"],
    ["the cut-off after every message", [{ ...a, date: AT - 2 }, { id: "p", to: OWNER, date: AT - 1 }], "private"],
    ["the cut-off between, the address before it", [{ id: "p", to: OWNER, date: AT - 1 }, { ...a, date: AT + 1 }], "private"],
    ["the cut-off between, the address after it", [{ ...a, date: AT - 1 }, { id: "p", to: OWNER, date: AT + 1 }], "shown"],
    ["the cut-off before every message", [a, { id: "p", to: OWNER, date: AT }], "shown"],
    ["a missing date on a cut-off address", [a, { id: "p", to: OWNER, date: null }], "private"],
    ["a reply to an older private thread", [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "old", from: BOSS }], "private"],
  ];
  // Search and export list every message, so a linked thread that is private itself is counted there too.
  for (const [name, thread, want] of cases) {
    test(name, async () => {
      msgs = thread;
      await everyPath(want);
    });
  }
});

describe("one mention in the text of another message hides the whole conversation", () => {
  const long = "An ordinary line that fills the snippet and says nothing. ".repeat(4);
  const mentions: Record<string, Partial<Msg>> = {
    "a sentence": { body: `${long}\nPlease ask ${BOSS} about it.` },
    "a quoted line": { body: `${long}\n\nOn Monday, B <${BOSS}> wrote:\n> fine` },
    "a forwarded copy": { body: `${long}\n\n---------- Forwarded message ---------\nFrom: B <${BOSS}>\nTo: x@example.net` },
    "an HTML-only part": { html: `<p>${long}</p><p>Write to <a href="mailto:${BOSS}">us</a></p>` },
    "a signature": { body: `${long}\n\n-- \nB, Example Company\n${BOSS}` },
  };
  for (const [name, m] of Object.entries(mentions)) {
    test(name, async () => {
      msgs = [a, { id: "b" }, { id: "p", ...m }];
      await everyPath("private");
    });
  }

  test("a mention of a cut-off address in the text hides nothing", async () => {
    msgs = [a, { id: "p", date: AT - 9, body: `${long}\nPlease ask ${OWNER} about it.` }];
    await everyPath("shown");
  });

  test("a draft in such a conversation is not compared, listed or pruned", async () => {
    msgs = [a, { id: "p", ...mentions["a sentence"] }, { id: "c", thread: "open" }];
    const drafts = ["t", "open"].map((threadId, i) => ({ id: `r${i}`, threadId, from: "", to: "", cc: "", subject: "", date: 1 }));
    const kept = await withoutPrivateThreads(drafts, (ids) => P.privateThreads(rest(), ids, P.loadPrivateAddresses()));
    expect(kept.map((d) => d.threadId)).toEqual(["open"]);
  });
});

describe("the text is fetched only when a rule needs it, and once", () => {
  test("with only cut-off addresses, the requests are the same as before this rule", async () => {
    const saved = process.env[P.PRIVATE_ADDRESSES_ENV];
    writeFileSync(join(dir, "cut-only.txt"), `${OWNER} before ${CUT}\n`);
    process.env[P.PRIVATE_ADDRESSES_ENV] = join(dir, "cut-only.txt");
    msgs = [{ ...a, refs: refs(1) }, { id: "b" }];
    try {
      for (const [name, want] of [
        ["read", ["message", "metadata", "links", "minimal", "message"]],
        ["search", ["messages", "metadata", "links", "minimal", "message", "message"]],
        [REST, ["message", "metadata", "links", "minimal"]],
      ] as Array<[string, string[]]>) {
        reset();
        await PATHS[name]!();
        expect(requests).toEqual(want);
      }
    } finally {
      process.env[P.PRIVATE_ADDRESSES_ENV] = saved;
    }
  });

  test("with an address without a cut-off, one more request, also when the reply line needs the text", async () => {
    for (const to of ["me@example.net", "info@example.org"]) {
      msgs = [{ ...a, to }, { id: "b" }];
      reset();
      expect(await PATHS[REST]!()).toBe("shown");
      expect(requests).toEqual(["message", "metadata", "minimal", "full"]);
    }
  });

  test("a thread its headers or snippets hide never has its text fetched", async () => {
    for (const p of [{ id: "p", from: BOSS }, { id: "p", body: BOSS }]) {
      msgs = [a, p];
      reset();
      expect(await PATHS.read!()).toBe("private");
      expect(requests).not.toContain("full");
    }
  });

  test("a failed text fetch is unchecked for an address without a cut-off too", async () => {
    msgs = [a];
    failing = { on: "full", status: 403 };
    await everyPath("unchecked");
  });

  test("the answer names the kind of rule", async () => {
    for (const [thread, rule] of [
      [[a, { id: "p", from: BOSS }], "headers"],
      [[{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "old", from: BOSS }], "links"],
      [[a, { id: "p", body: BOSS }], "snippets"],
      [[a, { id: "p", html: BOSS }], "text"],
      [[{ ...a, to: "info@example.org", body: "Please keep NO AI in the subject line" }], "reply line"],
    ] as Array<[Msg[], string]>) {
      msgs = thread;
      await expect(readEmail(client, "a")).rejects.toMatchObject({ rule });
    }
  });
});

describe("a reply link to a message this mailbox does not hold (Gmail answers 204) hides nothing", () => {
  test("on all lookups", async () => {
    msgs = [{ ...a, refs: refs(3) }];
    await everyPath("shown");
    expect(requests.filter((r) => r === "links")).toHaveLength(3); // an answer, so never asked again
  });

  test("on some lookups", async () => {
    msgs = [{ ...a, refs: `${refs(3)} <b@mail.example.net>` }, { id: "b", thread: "older" }];
    await everyPath("shown");
  });

  test("beside a link to a private thread, that thread decides", async () => {
    msgs = [{ ...a, refs: `${refs(3)} <p@mail.example.net>` }, { id: "p", thread: "old", from: BOSS }];
    await everyPath("private");
  });
});

describe("a passing failure is retried by one rule, so it changes no answer", () => {
  for (const [name, f] of [
    ["one 429 on a reply link", { on: "links", status: 429, times: 1 }],
    ["one 503 on a reply link", { on: "links", status: 503, times: 1 }],
    ["one 403 that names a rate limit", { on: "links", status: 403, times: 1, body: { error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] } } }],
    ["one 429 on the thread itself", { on: "metadata", status: 429, times: 1 }],
    ["one 429 on the body fetch of a no-ai-domain thread", { on: "full", status: 429, times: 1 }],
  ] as Array<[string, Failing]>) {
    test(name, async () => {
      msgs = [{ ...a, to: "info@example.org", refs: refs(1) }];
      failing = f;
      await everyPath("shown");
    });
  }

  test("a private thread stays private when a lookup fails first", async () => {
    msgs = [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "old", from: BOSS }];
    failing = { on: "links", status: 429, times: 1 };
    await everyPath("private");
  });

  test("30 reply links stay within the request limit, where 30 at once would be refused", async () => {
    msgs = [{ ...a, refs: refs(30) }];
    atOnce = 20;
    await everyPath("shown");
    expect(peak).toBeLessThanOrEqual(8);
  });
});

describe("a thread that cannot be checked is refused everywhere, and never called private", () => {
  for (const [name, f] of [
    ["the thread", { on: "metadata", status: 403 }],
    ["a reply link", { on: "links", status: 403 }],
    ["the snippets", { on: "minimal", status: 403 }],
    ["the body fetch of a no-ai-domain thread", { on: "full", status: 403 }],
    ["an empty answer for the thread", { on: "metadata", status: 204 }],
    ["an empty answer for the snippets", { on: "minimal", status: 204 }],
    ["an empty answer for the bodies", { on: "full", status: 204 }],
    ["a reply link, with a Retry-After longer than we wait", { on: "links", status: 429, headers: { "retry-after": "60" } }],
  ] as Array<[string, Failing]>) {
    test(name, async () => {
      msgs = [{ ...a, to: "info@example.org", refs: refs(1) }];
      failing = f;
      await everyPath("unchecked");
    });
  }

  test("an empty answer for the message itself", async () => {
    msgs = [a];
    failing = { on: "message", status: 204 };
    for (const name of ["read", "gmail draft --reply-to", REST]) {
      expect(await PATHS[name]!()).toBe("unchecked");
    }
  });

  test("a later answer that lacks a message of the thread", async () => {
    msgs = [a, { id: "b" }];
    const src = rest();
    const snippets = src.snippets;
    src.snippets = async (t) => (await snippets(t)).slice(1);
    expect(await direct(() => P.assertMessageNotPrivate(src, "a", P.loadPrivateAddresses()))()).toBe("unchecked");
  });

  test("a text answer in which one message has no content", () => {
    expect(() => P.messageTexts([{ payload: {} }, {}])).toThrow(P.EmptyAnswerError);
  });

  test("nothing of such a message is fetched for display", async () => {
    msgs = [{ ...a, refs: refs(1) }];
    failing = { on: "links", status: 403 };
    await PATHS.search!();
    expect(requests).toEqual(["messages", "metadata", "links"]);
  });

  test("a private linked thread decides even when another lookup fails", async () => {
    msgs = [{ ...a, refs: `<p@mail.example.net> ${refs(1)}` }, { id: "p", thread: "old", from: BOSS }];
    const src = rest();
    const lookup = src.threadsOfMessageId;
    src.threadsOfMessageId = (id) => (id.startsWith("old0") ? Promise.reject(new Error("no")) : lookup(id));
    expect(await direct(() => P.assertMessageNotPrivate(src, "a", P.loadPrivateAddresses()))()).toBe("private");
  });
});

describe("the retries are bounded", () => {
  test("a lasting 429 is asked four times by each client, no more", async () => {
    msgs = [{ ...a, refs: refs(1) }];
    failing = { on: "links", status: 429 };
    for (const name of ["read", REST]) {
      reset();
      expect(await PATHS[name]!()).toBe("unchecked");
      expect(requests.filter((r) => r === "links")).toHaveLength(4);
    }
  });

  test("Retry-After is waited for, and one that does not fit ends the attempts", async () => {
    msgs = [{ ...a, refs: refs(1) }];
    failing = { on: "links", status: 429, times: 1, headers: { "retry-after": "1" } };
    for (const name of ["read", REST]) {
      reset();
      const start = performance.now();
      expect(await PATHS[name]!()).toBe("shown");
      expect(performance.now() - start).toBeGreaterThanOrEqual(990);
    }
    failing = { on: "links", status: 429, headers: { "retry-after": "60" } };
    reset();
    expect(await PATHS.read!()).toBe("unchecked");
    expect(requests.filter((r) => r === "links")).toHaveLength(1);
  });

  test("a lasting error is not retried, and a message that does not exist keeps its own error", async () => {
    msgs = [a];
    failing = { on: "metadata", status: 403 };
    await PATHS.read!();
    expect(requests.filter((r) => r === "metadata")).toHaveLength(1);
    failing = undefined;
    await expect(readEmail(client, "gone")).rejects.toThrow("Not Found");
  });
});

describe("what follows from an unchecked thread", () => {
  test("draft-update keeps the old draft", async () => {
    msgs = [{ ...a, refs: refs(1) }];
    failing = { on: "links", status: 403 };
    await expect(updateDraft(client, "r1", { to: "ann@example.net", subject: "s", body: "b", replyToMessageId: "a" })).rejects.toMatchObject({ exitCode: 7 });
    expect(requests.filter((r) => /^(DELETE|POST)/.test(r))).toEqual([]);
  });

  test("the draft comparisons stop instead of reporting a clean folder", async () => {
    msgs = [{ ...a, refs: refs(1) }];
    failing = { on: "links", status: 403 };
    await expect(P.privateThreadsOrThrow(rest(), ["t"], P.loadPrivateAddresses())).rejects.toThrow("1 draft thread left out: could not be checked");
  });
});
