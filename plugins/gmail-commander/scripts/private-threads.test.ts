// One answer per thread on every path. A fake Gmail server on localhost stands behind both clients: the
// vendored Google client (the CLI) and gmail-draft.ts's own api() (the raw REST scripts). Made-up data only.
//
// Run: bun test plugins/gmail-commander/scripts/private-threads.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gmail } from "./gmail-cli/vendor/googleapis-gmail.js";
import { exportEmails, listEmails, readEmail, searchEmails } from "./gmail-cli/lib/gmail.ts";
import { readEmailWithImages } from "./gmail-cli/lib/gmail-images.ts";
import { createDraft, listDrafts, updateDraft } from "./gmail-cli/lib/gmail-drafts.ts";
import * as P from "./gmail-cli/lib/private-addresses.ts";
import { api } from "./gmail-draft.ts";
import { listDraftMeta, withoutPrivateThreads } from "./lingering-drafts.ts";
import { startFakeGmail, type Failing, type Msg } from "./testing/fake-gmail.ts";
import { withoutStandardSettings } from "./testing/no-settings.ts";

setDefaultTimeout(60_000); // waits between its attempts, and this computer can be busy

withoutStandardSettings();

const CUT = "2026-12-20T00:00:00Z";
const AT = Date.parse(CUT);
const OWNER = "owner@example.com"; // listed with the cut-off
const BOSS = "boss@example.com"; // listed without one
const SECRET = "Quiet matter"; // the subject and text no refusal may repeat

const g = startFakeGmail({ subject: SECRET, date: AT + 5 });
const client = gmail({ version: "v1", rootUrl: `${g.base}/` } as never) as Parameters<typeof readEmail>[0];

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
    if (url.hostname !== "gmail.googleapis.com" && url.origin !== g.base) throw new Error(`blocked ${url.hostname}`);
    return realFetch(`${g.base}${url.pathname}${url.search}`, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (savedList === undefined) delete process.env[P.PRIVATE_ADDRESSES_ENV];
  else process.env[P.PRIVATE_ADDRESSES_ENV] = savedList;
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => g.reset());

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

const everyPath = async (want: Answer, paths = PATHS) => {
  const got: Record<string, Answer> = {};
  for (const [name, run] of Object.entries(paths)) {
    g.forget();
    g.drafts = [{ id: "r1", msg: g.msgs[0]! }];
    got[name] = await run();
  }
  expect(got).toEqual(Object.fromEntries(Object.keys(paths).map((n) => [n, want])));
};
/** For the slow retry cases: a direct read and a list with the Google client, and the REST scripts. */
const eachClient = (want: Answer) => everyPath(want, { read: PATHS.read!, search: PATHS.search!, [REST]: PATHS[REST]! });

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
      g.msgs = thread;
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
      g.msgs = [a, { id: "b" }, { id: "p", ...m }];
      await everyPath("private");
    });
  }

  test("a mention of a cut-off address in the text hides nothing", async () => {
    g.msgs = [a, { id: "p", date: AT - 9, body: `${long}\nPlease ask ${OWNER} about it.` }];
    await everyPath("shown");
  });

  test("a draft in such a conversation is not compared, listed or pruned", async () => {
    g.msgs = [a, { id: "p", ...mentions["a sentence"] }, { id: "c", thread: "open" }];
    const drafts = ["t", "open"].map((threadId, i) => ({ id: `r${i}`, messageId: i ? "c" : "a", threadId, from: "", to: "", cc: "", subject: "", date: 1 }));
    const kept = await withoutPrivateThreads(drafts, (refs) => P.privateThreadsOrThrow(rest(), refs, P.loadPrivateAddresses()));
    expect(kept.map((d) => d.threadId)).toEqual(["open"]);
  });
});

describe("the text is fetched only when a rule needs it, and once", () => {
  test("with only cut-off addresses, the requests are the same as before this rule", async () => {
    const saved = process.env[P.PRIVATE_ADDRESSES_ENV];
    writeFileSync(join(dir, "cut-only.txt"), `${OWNER} before ${CUT}\n`);
    process.env[P.PRIVATE_ADDRESSES_ENV] = join(dir, "cut-only.txt");
    g.msgs = [{ ...a, refs: refs(1) }, { id: "b" }];
    try {
      for (const [name, want] of [
        ["read", ["message", "metadata", "links", "minimal", "message"]],
        ["search", ["messages", "metadata", "links", "minimal", "message", "message"]],
        [REST, ["message", "metadata", "links", "minimal"]],
      ] as Array<[string, string[]]>) {
        g.forget();
        await PATHS[name]!();
        expect(g.requests).toEqual(want);
      }
    } finally {
      process.env[P.PRIVATE_ADDRESSES_ENV] = saved;
    }
  });

  test("with an address without a cut-off, one more request, also when the reply line needs the text", async () => {
    for (const to of ["me@example.net", "info@example.org"]) {
      g.msgs = [{ ...a, to }, { id: "b" }];
      g.forget();
      expect(await PATHS[REST]!()).toBe("shown");
      expect(g.requests).toEqual(["message", "metadata", "minimal", "full"]);
    }
  });

  test("a thread its headers or snippets hide never has its text fetched", async () => {
    for (const p of [{ id: "p", from: BOSS }, { id: "p", body: BOSS }]) {
      g.msgs = [a, p];
      g.forget();
      expect(await PATHS.read!()).toBe("private");
      expect(g.requests).not.toContain("full");
    }
  });

  test("a failed text fetch is unchecked for an address without a cut-off too", async () => {
    g.msgs = [a];
    g.failing = { on: "full", status: 403 };
    await everyPath("unchecked");
  });

  test("the answer names the kind of rule", async () => {
    for (const [thread, rule] of [
      [[a, { id: "p", from: BOSS }], "headers"],
      [[{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "old", from: BOSS }], "links"],
      [[a, { id: "p", body: BOSS }], "snippets"],
      [[a, { id: "p", html: BOSS }], "text"],
      [[{ ...a, to: "info@example.org", body: "Please keep NO AI in the subject line" }], "reply line"],
      [[{ ...a, to: "info@example.org", html: "<p>Please keep NO&#32;AI in the subject line</p>" }], "reply line"],
    ] as Array<[Msg[], string]>) {
      g.msgs = thread;
      await expect(readEmail(client, "a")).rejects.toMatchObject({ rule });
    }
  });
});

describe("a reply link to a message this mailbox does not hold (Gmail answers 204) hides nothing", () => {
  test("on all lookups", async () => {
    g.msgs = [{ ...a, refs: refs(3) }];
    await everyPath("shown");
    expect(g.requests.filter((r) => r === "links")).toHaveLength(3); // an answer, so never asked again
  });

  test("on some lookups", async () => {
    g.msgs = [{ ...a, refs: `${refs(3)} <b@mail.example.net>` }, { id: "b", thread: "older" }];
    await everyPath("shown");
  });

  test("beside a link to a private thread, that thread decides", async () => {
    g.msgs = [{ ...a, refs: `${refs(3)} <p@mail.example.net>` }, { id: "p", thread: "old", from: BOSS }];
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
      g.msgs = [{ ...a, to: "info@example.org", refs: refs(1) }];
      g.failing = f;
      await eachClient("shown");
    });
  }

  test("a private thread stays private when a lookup fails first", async () => {
    g.msgs = [{ ...a, refs: "<p@mail.example.net>" }, { id: "p", thread: "old", from: BOSS }];
    g.failing = { on: "links", status: 429, times: 1 };
    await eachClient("private");
  });

  test("30 reply links stay within the request limit, where 30 at once would be refused", async () => {
    g.msgs = [{ ...a, refs: refs(30) }];
    g.atOnce = 20;
    await eachClient("shown");
    expect(g.peak).toBeLessThanOrEqual(8);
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
      g.msgs = [{ ...a, to: "info@example.org", refs: refs(1) }];
      g.failing = f;
      await everyPath("unchecked");
    });
  }

  test("an empty answer for the message itself", async () => {
    g.msgs = [a];
    g.failing = { on: "message", status: 204 };
    for (const name of ["read", "gmail draft --reply-to", REST]) {
      expect(await PATHS[name]!()).toBe("unchecked");
    }
  });

  test("nothing of such a message is fetched for display", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 403 };
    await PATHS.search!();
    expect(g.requests).toEqual(["messages", "metadata", "links"]);
  });

  test("a private linked thread decides even when another lookup fails", async () => {
    g.msgs = [{ ...a, refs: `<p@mail.example.net> ${refs(1)}` }, { id: "p", thread: "old", from: BOSS }];
    const src = rest();
    const lookup = src.linkedPage;
    src.linkedPage = (id) => (id.startsWith("old0") ? Promise.reject(new Error("no")) : lookup(id));
    expect(await direct(() => P.assertMessageNotPrivate(src, "a", P.loadPrivateAddresses()))()).toBe("private");
  });
});

describe("the retries are bounded", () => {
  test("a lasting 429 is asked four times by each client, no more", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 429 };
    for (const name of ["read", REST]) {
      g.forget();
      expect(await PATHS[name]!()).toBe("unchecked");
      expect(g.requests.filter((r) => r === "links")).toHaveLength(4);
    }
  });

  test("Retry-After is waited for, and one that does not fit ends the attempts", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 429, times: 1, headers: { "retry-after": "1" } };
    for (const name of ["read", REST]) {
      g.forget();
      const start = performance.now();
      expect(await PATHS[name]!()).toBe("shown");
      expect(performance.now() - start).toBeGreaterThanOrEqual(990);
    }
    g.failing = { on: "links", status: 429, headers: { "retry-after": "60" } };
    g.forget();
    expect(await PATHS.read!()).toBe("unchecked");
    expect(g.requests.filter((r) => r === "links")).toHaveLength(1);
  });

  test("a lasting error is not retried, and a message that does not exist keeps its own error", async () => {
    g.msgs = [a];
    g.failing = { on: "metadata", status: 403 };
    await PATHS.read!();
    expect(g.requests.filter((r) => r === "metadata")).toHaveLength(1);
    g.failing = undefined;
    await expect(readEmail(client, "gone")).rejects.toThrow("Not Found");
  });
});

describe("every answer must be about the same messages", () => {
  const b: Msg = { id: "b" };
  const at = (stage: string, edit: (messages: Array<{ id?: string }>) => void) => {
    g.change = (what, answer) => {
      if (what === stage) edit(answer.messages);
      return answer;
    };
  };
  for (const stage of ["minimal", "full"]) {
    test(`another message in place of one, in the ${stage} answer`, async () => {
      g.msgs = [a, b];
      at(stage, (m) => (m[1]!.id = "z"));
      await everyPath("unchecked");
    });
    test(`one message more in the ${stage} answer, from a private sender`, async () => {
      g.msgs = [a, b];
      at(stage, (m) => m.push({ ...m[1], id: "p" }));
      await everyPath("unchecked");
    });
    test(`one message less, or one without an id, in the ${stage} answer`, async () => {
      g.msgs = [a, b];
      at(stage, (m) => m.pop());
      await everyPath("unchecked");
      at(stage, (m) => delete m[1]!.id);
      await everyPath("unchecked");
    });
  }
  test("the message asked for is not in the thread's first answer", async () => {
    g.msgs = [a, b];
    at("metadata", (m) => m.shift());
    await everyPath("unchecked");
  });

  test("a draft edited after the check is not shown", async () => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: a }];
    g.change = (what, answer) => (what === "drafts/r1" ? { ...answer, message: { ...answer.message, id: "newer" } } : answer);
    expect(await PATHS.drafts!()).toBe("unchecked");
  });
});

describe("a text that did not arrive is fetched or refused, never taken as empty", () => {
  const text = (type: string, body: unknown): Record<string, unknown> => ({ mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain", body: { size: 2, data: "aGk" } }, { mimeType: type, body }] });
  const cases: Array<[string, Record<string, unknown>, Answer]> = [
    ["a large text part sent by id, with a mention", text("text/plain", { size: 20, attachmentId: "f-boss" }), "private"],
    ["an attached calendar file without one", text("text/calendar", { size: 15, attachmentId: "f-plain" }), "shown"],
    ["a text part whose content is empty when fetched", text("text/csv", { size: 40, attachmentId: "f-gone" }), "unchecked"],
    ["a text part too large to fetch", text("text/csv", { size: 1e9, attachmentId: "f-plain" }), "unchecked"],
    ["a text part with a size and nothing else", text("text/html", { size: 40 }), "unchecked"],
    ["a text part of size 0", text("text/html", { size: 0 }), "shown"],
    ["a text part that says size 0 and has content", text("text/html", { size: 0, data: Buffer.from(BOSS).toString("base64url") }), "private"],
    ["a text part with less content than it says", text("text/html", { size: 40, data: "aGk" }), "unchecked"],
    ["a fetched text with less content than it says", text("text/csv", { size: 4000, attachmentId: "f-plain" }), "unchecked"],
    ["a text part whose content is not base64url", text("text/html", { size: 2, data: "a?G!k" }), "unchecked"],
    ["a text part whose content is cut in the middle of a byte", text("text/html", { size: 3, data: "aGkhI" }), "unchecked"],
    ["a text file in UTF-16", text("text/csv", { size: 34, data: Buffer.from(`\ufeff${BOSS}`, "utf16le").toString("base64url") }), "private"],
    ["an attached PDF", text("application/pdf", { size: 40, attachmentId: "f-boss" }), "shown"],
    ["a type in capitals", text("Text/Plain", { size: 16, data: Buffer.from(BOSS).toString("base64url") }), "private"],
    ["an empty payload", {}, "unchecked"],
    ["a multipart without parts", { mimeType: "Multipart/Mixed" }, "unchecked"],
  ];
  for (const [name, payload, want] of cases) {
    test(name, async () => {
      g.files = { "f-boss": `ask ${BOSS}`, "f-plain": "BEGIN:VCALENDAR" };
      g.msgs = [a, { id: "p", payload }];
      await everyPath(want);
    });
  }

  test("a text part that cannot be fetched", async () => {
    g.msgs = [a, { id: "p", payload: text("text/plain", { size: 40, attachmentId: "f-boss" }) }];
    g.failing = { on: "attachment", status: 403 };
    await everyPath("unchecked");
  });
});

describe("the ordinary spellings of an address", () => {
  const list = P.parsePrivateAddresses(`${BOSS}\n`);
  test.each([
    `*${BOSS}*`,
    `**${BOSS}**`,
    `_${BOSS}_`,
    `'${BOSS}'`,
    `"${BOSS}"`,
    `\`${BOSS}\``,
    `...${BOSS}...`,
    `- ${BOSS}-`,
    "boss&#64;example.com",
    "boss&#x40;example&period;com",
    "&#39;boss@example.com&#39;",
    "x&amp;boss@example.com",
    "boss%40example.com",
    "https://x.example/?to=boss%40example.com&amp;s=1",
    "https://x.example/?s=1&to=boss@example.com",
    "%3Cboss%40example.com%3E",
    "boss<b>@example.com</b>",
    "<b>boss</b>@example<wbr>.com",
    "<p>Call</p><p>bo<b>ss</b>@example.com</p>",
    "<td>Call</td><td><span style='x'>boss</span>@example.com</td><td>now</td>",
    "Call<br>bo<!-- x -->ss@example.com<br>now",
    "<p>Contact <bdi>boss</bdi>@example.com</p>",
    "<p>Contact <bdo dir='rtl'>boss</bdo>@example.com</p>",
    "<p>bo<made-up>ss</made-up>@example.com</p>",
    "<p>boss<o:p></o:p>@example.com</p>",
    "<p>Call</p><h2>bo<p:x/>ss@example.com</h2>",
    "boss\u200b@example.com",
    "*boss+news@example.com*",
  ])("%p is the address", (t) => expect(P.textIsPrivate(t, list)).toBe(true));
  test.each([
    "coboss@example.com",
    "co_boss@example.com",
    "co-boss@example.com",
    "co.boss@example.com",
    "o'boss@example.com",
    "boss@example.community",
    "boss@example.com.example.net",
    "boss@sub.example.com",
    "boss at example.com",
    "co<b>boss</b>&#64;example.net",
    "<p>bo</p><p>ss@example.com</p>",
    "<td>bo</td><td>ss@example.com</td>",
    "bo<br>ss@example.com",
    "<li>bo<li>ss@example.com",
    "<h1>bo</h1>ss@example.com",
    "<option>bo<option>ss@example.com",
    "bo<HR />ss@example.com",
    "boss%example.com",
  ])("%p is another address, or none", (t) => expect(P.textIsPrivate(t, list)).toBe(false));

  test("a long text without spaces costs little", () => {
    const start = performance.now();
    for (const t of ["a".repeat(2_000_000), "@".repeat(300_000), "<".repeat(300_000), "&#".repeat(300_000)]) expect(P.textIsPrivate(t, list)).toBe(false);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("what a reply-link lookup may answer", () => {
  const onLinks = (answer: (page: number) => unknown) => {
    let page = 0;
    g.change = (what, plain, url) => {
      if (what !== "links") return plain;
      page = url.searchParams.has("pageToken") ? page + 1 : 0;
      return answer(page);
    };
  };
  test("a blank 200 is no answer, a proper empty list is one", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    onLinks(() => " ");
    await everyPath("unchecked");
    for (const wrong of ["null", "[]", '"text"', '{"messages":null}']) {
      onLinks(() => wrong);
      for (const name of ["read", REST]) expect([wrong, await PATHS[name]!()]).toEqual([wrong, "unchecked"]);
    }
    for (const empty of [{}, { messages: [] }]) {
      onLinks(() => empty);
      await everyPath("shown");
    }
  });

  test("the private message on the second page decides", async () => {
    g.msgs = [{ ...a, refs: refs(1) }, { id: "b", thread: "older" }, { id: "p", thread: "old", from: BOSS }];
    onLinks((page) => (page ? { messages: [{ id: "p", threadId: "old" }] } : { messages: [{ id: "b", threadId: "older" }], nextPageToken: "2" }));
    expect(await PATHS.read!()).toBe("private");
    expect(await PATHS[REST]!()).toBe("private");
  });

  test("pages without an end, and a page that repeats, are not finished", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    onLinks((page) => ({ nextPageToken: `${page + 1}` }));
    await everyPath("unchecked");
    onLinks(() => ({ nextPageToken: "same" }));
    await everyPath("unchecked");
  });

  test("a linked message that is not in the thread it names, another one or this one", async () => {
    g.msgs = [{ ...a, refs: refs(1) }, { id: "b", thread: "older" }];
    for (const threadId of ["older", "t"]) {
      onLinks(() => ({ messages: [{ id: "gone", threadId }] }));
      for (const name of ["read", REST]) expect([threadId, await PATHS[name]!()]).toEqual([threadId, "unchecked"]);
    }
  });

  test("only the page that failed is asked for again", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    let failures = 0;
    onLinks((page) => {
      if (page < 4) return { nextPageToken: `${page + 1}` };
      return failures-- > 0 ? Response.json({}, { status: 429 }) : {};
    });
    for (const name of ["read", REST]) {
      for (const [times, want, asked] of [[1, "shown", 6], [99, "unchecked", 8]] as const) {
        failures = times;
        g.forget();
        expect(await PATHS[name]!()).toBe(want);
        expect(g.requests.filter((r) => r === "links")).toHaveLength(asked);
      }
    }
  });
});

describe("one time budget for a whole run", () => {
  const twice = async (between: () => void) => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 429 };
    const checks = P.screeningRun();
    const check = () => P.assertMessageNotPrivate(rest(), "a", P.loadPrivateAddresses(), checks).catch(refusal);
    expect(await check()).toBe("unchecked");
    between();
    g.forget();
    expect(await check()).toBe("unchecked");
    return g.requests.filter((r) => r === "links").length;
  };
  test("a second check gets no new ten seconds", async () => {
    try {
      expect(await twice(() => setSystemTime(Date.now() + P.RETRY_WINDOW_MS))).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("a wait that ends after the budget is not followed by a request", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 429 };
    try {
      const late = setTimeout(() => setSystemTime(Date.now() + P.RETRY_WINDOW_MS + 1), 150); // during the first wait
      expect(await PATHS[REST]!()).toBe("unchecked");
      clearTimeout(late);
      expect(g.requests.filter((r) => r === "links")).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });
});

describe("replacing a draft never loses it", () => {
  const update = () => updateDraft(client, "r1", { to: "ann@example.net", from: "me@example.net", subject: "s", body: "b", replyToMessageId: "a" });
  const writes = () => g.requests.filter((r) => /^(DELETE|POST)/.test(r));
  beforeEach(() => {
    g.msgs = [a];
    g.drafts = [{ id: "r1", msg: { id: "d" } }];
  });
  test("the new draft is made first", async () => {
    await update();
    expect(writes()).toEqual(["POST drafts", "DELETE drafts/r1"]);
  });
  test("the old one stays when the reply can no longer be read, or the new one cannot be made", async () => {
    // The check passes; the request for the reply's own headers right after it fails.
    g.change = (what, answer) => {
      if (what === "full") g.failing = { on: "message", status: 403 };
      return answer;
    };
    await expect(update()).rejects.toThrow();
    g.change = undefined;
    g.failing = { on: "POST", status: 500 };
    await expect(update()).rejects.toThrow();
    expect(g.drafts.map((d) => d.id)).toEqual(["r1"]);
  });
  test("the old one stays when the answer does not name a new draft", async () => {
    for (const id of ["r1", undefined]) {
      g.change = (what, answer) => (what === "POST" ? { ...answer, id } : answer);
      await expect(update()).rejects.toThrow("the old draft r1 was kept");
    }
    expect(g.drafts.map((d) => d.id)).toContain("r1");
  });
  test("an old one that cannot be deleted is named", async () => {
    g.failing = { on: "DELETE", status: 403 };
    await expect(update()).rejects.toThrow("old draft r1 could not be deleted");
  });
});

test("the Drafts folder is not read for ever when a page repeats, or empty pages go on", async () => {
  for (const next of [() => "same", (n: number) => `${n}`]) {
    let asked = 0;
    const pages = async () => {
      if (++asked > 50) throw new Error("read for ever");
      return { drafts: [], nextPageToken: next(asked) };
    };
    await expect(listDraftMeta(pages)).rejects.toThrow("only part of the Drafts folder");
  }
});

describe("what follows from an unchecked thread", () => {
  test("draft-update keeps the old draft", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 403 };
    await expect(updateDraft(client, "r1", { to: "ann@example.net", subject: "s", body: "b", replyToMessageId: "a" })).rejects.toMatchObject({ exitCode: 7 });
    expect(g.requests.filter((r) => /^(DELETE|POST)/.test(r))).toEqual([]);
  });

  test("the draft comparisons stop instead of reporting a clean folder", async () => {
    g.msgs = [{ ...a, refs: refs(1) }];
    g.failing = { on: "links", status: 403 };
    await expect(P.privateThreadsOrThrow(rest(), [{ id: "a", threadId: "t" }], P.loadPrivateAddresses())).rejects.toThrow("1 draft thread left out: could not be checked");
  });
});
