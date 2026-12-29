// Private addresses across the scripts outside the CLI library: the lingering-drafts check and
// audit, the exit codes of every tool, and the bot's wrapper. Offline: HOME points at an empty
// directory, so no real token can be read, and no test reaches Gmail.
//
// Run: bun test plugins/gmail-commander/scripts/private-addresses.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditDrafts, findLingering, listDraftMeta, withoutPrivateThreads, type DraftMeta } from "./lingering-drafts.ts";
import { PRIVATE_EXIT, PRIVATE_LIST_EXIT, UNCHECKED_EXIT, parsePrivateAddresses } from "./gmail-cli/lib/private-addresses.ts";
import { PRIVATE_READ_MESSAGE, PRIVATE_LIST_MESSAGE, UNCHECKED_READ_MESSAGE, readEmail, listInboxEmails } from "./lib/gmail-client.ts";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const OWNER_ONLY = "owner@example.com";
const list = parsePrivateAddresses(`${OWNER_ONLY}\n`);
const HERE = import.meta.dir;

let dir: string;
let badList: string;
let goodList: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gmail-private-scripts-"));
  badList = join(dir, "bad.txt");
  writeFileSync(badList, "this is not an address\n");
  goodList = join(dir, "good.txt");
  writeFileSync(goodList, `${OWNER_ONLY}\n`);
  writeFileSync(join(dir, "body.md"), "Hello.\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(["bun", ...args], {
    cwd: HERE,
    env: { PATH: process.env.PATH ?? "", HOME: dir, GMAIL_PRIVATE_ADDRESSES_FILE: badList, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, stderr: p.stderr.toString(), stdout: p.stdout.toString() };
};

// ── lingering drafts ─────────────────────────────────────────────────────────────────────────────

const FROM = "Sam <sam@example.org>";
const d = (id: string, over: Partial<DraftMeta> = {}): DraftMeta => ({
  id,
  threadId: `t-${id}`,
  from: FROM,
  to: "Alex <alex@example.net>",
  cc: "",
  subject: "The agreement",
  date: Number(id.replace(/\D/g, "")) * 1000,
  ...over,
});

describe("lingering drafts", () => {
  test("listDraftMeta marks a draft whose own headers name a private address, asking for every screened header", async () => {
    const paths: string[] = [];
    const api = async (path: string) => {
      paths.push(path);
      if (path.startsWith("drafts?")) return { drafts: [{ id: "r1" }, { id: "r2" }] };
      const bcc = path.startsWith("drafts/r2") ? [{ name: "Bcc", value: OWNER_ONLY }] : [];
      return {
        id: path.slice(7, 9),
        message: { threadId: "t", internalDate: "1", payload: { headers: [{ name: "From", value: FROM }, { name: "To", value: "alex@example.net" }, ...bcc] } },
      };
    };
    const metas = await listDraftMeta(api, 8, list);
    expect(metas.map((m) => [m.id, !!m.private])).toEqual([
      ["r1", false],
      ["r2", true],
    ]);
    expect(paths.find((p) => p.startsWith("drafts/r1"))).toContain("metadataHeaders=Bcc");
  });

  test("listDraftMeta marks a NO AI draft to a listed domain, and a draft with no headers", async () => {
    const noAi = parsePrivateAddresses("no-ai-domain example.com\n");
    const api = async (path: string) => {
      if (path.startsWith("drafts?")) return { drafts: [{ id: "r1" }, { id: "r2" }, { id: "r3" }] };
      const id = path.slice(7, 9);
      const subject = id === "r2" ? "Re: \uff2e\uff2f-\uff21\uff29" : "The agreement";
      const headers = id === "r3" ? [] : [{ name: "From", value: FROM }, { name: "To", value: "hello@example.com" }, { name: "Subject", value: subject }];
      return { id, message: { threadId: "t", internalDate: "1", payload: { headers } } };
    };
    const metas = await listDraftMeta(api, 8, noAi);
    expect(metas.map((m) => [m.id, !!m.private])).toEqual([
      ["r1", false],
      ["r2", true],
      ["r3", true],
    ]);
  });

  test("findLingering never compares against or reports a private draft", () => {
    const created = d("r3");
    const found = findLingering(created, [d("r1", { private: true }), d("r2")]);
    expect(found.superseded.map((x) => x.id)).toEqual(["r2"]);
  });

  test("auditDrafts never flags a private draft, and a kept private draft is not reported missing", () => {
    const a = auditDrafts([d("r1", { private: true }), d("r2"), d("r3")], new Set(["r1"]));
    expect(a.superseded.map((x) => x.draft.id)).toEqual(["r2"]);
    expect(a.missingKept).toEqual([]);
  });

  test("withoutPrivateThreads drops findings in a private thread", async () => {
    const kept = await withoutPrivateThreads([d("r1"), d("r2")], async () => new Set(["t-r2"]));
    expect(kept.map((x) => x.id)).toEqual(["r1"]);
  });
});

// ── exit codes ───────────────────────────────────────────────────────────────────────────────────

describe("an unreadable list refuses every tool with exit 6, before any token is read", () => {
  test("gmail CLI: list, search, read, export, drafts", () => {
    for (const args of [["list"], ["search", "x"], ["read", "m1"], ["export", "-o", join(dir, "x.json")], ["drafts"], ["read", "m1", "--save-attachments"]]) {
      const r = run(["gmail-cli/cli.ts", ...args]);
      expect(r.code).toBe(PRIVATE_LIST_EXIT);
      expect(r.stderr).toContain("line 1 is not one bare email address");
    }
  });

  test("gmail-draft.ts", () => {
    const r = run(["gmail-draft.ts", "--account", "none", "--body", join(dir, "body.md"), "--from", "Me <me@example.org>", "--reply-to", "m1"]);
    expect(r.code).toBe(PRIVATE_LIST_EXIT);
  });

  test("gmail-drafts-audit.ts", () => {
    expect(run(["gmail-drafts-audit.ts", "--account", "none"]).code).toBe(PRIVATE_LIST_EXIT);
  });

  test("attribution-parse.ts --id, without running the token command", () => {
    const marker = join(dir, "token-cmd-ran");
    const r = run(["attribution-parse.ts", "--id", "m1", "--token-cmd", `touch ${marker}; echo tok`]);
    expect(r.code).toBe(PRIVATE_LIST_EXIT);
    expect(existsSync(marker)).toBe(false);
  });

  test("with a readable list the CLI goes on to authentication as before (and fails there, offline)", () => {
    const r = run(["gmail-cli/cli.ts", "list"], { GMAIL_PRIVATE_ADDRESSES_FILE: goodList, GMAIL_OP_UUID: "none" });
    expect(r.code).toBe(1);
  });

  test("a bad no-ai-domain line refuses with exit 6", () => {
    const bad = join(dir, "bad-domain.txt");
    writeFileSync(bad, `${OWNER_ONLY}\nno-ai-domain not a domain\n`);
    const r = run(["gmail-cli/cli.ts", "list"], { GMAIL_PRIVATE_ADDRESSES_FILE: bad });
    expect(r.code).toBe(PRIVATE_LIST_EXIT);
    expect(r.stderr).toContain("line 2 is not one domain");
  });

  test("a missing or incomplete list with a required-lines file beside it refuses in every tool", () => {
    const guarded = join(dir, "guarded.txt");
    writeFileSync(`${guarded}.required`, "no-ai-domain example.com\n");
    const tools = [
      ["gmail-cli/cli.ts", "list"],
      ["gmail-cli/cli.ts", "search", "x"],
      ["gmail-cli/cli.ts", "read", "m1"],
      ["gmail-cli/cli.ts", "export", "-o", join(dir, "x.json")],
      ["gmail-cli/cli.ts", "drafts"],
      ["gmail-draft.ts", "--account", "none", "--body", join(dir, "body.md"), "--from", "Me <me@example.org>", "--reply-to", "m1"],
      ["gmail-drafts-audit.ts", "--account", "none"],
      ["attribution-parse.ts", "--id", "m1", "--token-cmd", "echo tok"],
    ];
    const env = { GMAIL_PRIVATE_ADDRESSES_FILE: guarded, GMAIL_OP_UUID: "none" };
    for (const args of tools) expect(run(args, env).code).toBe(PRIVATE_LIST_EXIT);
    writeFileSync(guarded, `${OWNER_ONLY}\n`);
    for (const args of tools) expect(run(args, env).code).toBe(PRIVATE_LIST_EXIT);
    writeFileSync(guarded, "no-ai-domain example.com\n");
    expect(run(["gmail-cli/cli.ts", "list"], env).code).toBe(1); // on to authentication, which fails offline
  });

  test("exists refuses a missing or malformed --message-id with exit 2, before any token is read", () => {
    for (const args of [["exists"], ["exists", "--message-id", "no-at-sign"], ["exists", "--message-id", "a@b OR x"]]) {
      const r = run(["gmail-cli/cli.ts", ...args], { GMAIL_PRIVATE_ADDRESSES_FILE: goodList, GMAIL_OP_UUID: "none" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--message-id");
    }
  });

  test("the help text documents the file and both exit codes", () => {
    const r = run(["gmail-cli/cli.ts", "--help"]);
    expect(r.stdout).toContain("gmail-private-addresses.txt");
    expect(r.stdout).toContain(`${PRIVATE_EXIT} refused: private message`);
    expect(r.stdout).toContain(`${PRIVATE_LIST_EXIT} private-address list unreadable`);
    expect(r.stdout).toContain("no-ai-domain example.com");
    expect(r.stdout).toContain("gmail-private-addresses.txt.required");
    expect(r.stdout).toContain("exists --message-id");
  });
});

// ── the bot's wrapper ────────────────────────────────────────────────────────────────────────────

const fakeCli = (code: number, stdout = "") => {
  const f = join(dir, `fake-gmail-${code}`);
  writeFileSync(f, `#!/bin/sh\nprintf '%s' '${stdout}'\nexit ${code}\n`);
  chmodSync(f, 0o755);
  return f;
};
const withCli = async <T>(bin: string, fn: () => Promise<T>): Promise<T> => {
  const saved = { bin: process.env.GMAIL_CLI_BIN, uuid: process.env.GMAIL_OP_UUID, audit: process.env.AUDIT_DIR };
  process.env.GMAIL_CLI_BIN = bin;
  process.env.GMAIL_OP_UUID = "none";
  process.env.AUDIT_DIR = join(dir, "audit");
  try {
    return await fn();
  } finally {
    for (const [k, v] of [["GMAIL_CLI_BIN", saved.bin], ["GMAIL_OP_UUID", saved.uuid], ["AUDIT_DIR", saved.audit]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

describe("bot: lib/gmail-client.ts", () => {
  test("a refused read becomes a clear message, never an empty read view", async () => {
    await withCli(fakeCli(PRIVATE_EXIT), async () => {
      await expect(readEmail("m1")).rejects.toThrow(PRIVATE_READ_MESSAGE);
    });
  });

  test("a message that could not be checked becomes its own message, never an empty read view", async () => {
    await withCli(fakeCli(UNCHECKED_EXIT), async () => {
      await expect(readEmail("m1")).rejects.toThrow(UNCHECKED_READ_MESSAGE);
    });
  });

  test("an unreadable list becomes its own message", async () => {
    await withCli(fakeCli(PRIVATE_LIST_EXIT), async () => {
      await expect(readEmail("m1")).rejects.toThrow(PRIVATE_LIST_MESSAGE);
    });
  });

  test("ordinary reads and lists still come through", async () => {
    await withCli(fakeCli(0, "ID: m1"), async () => {
      expect(await readEmail("m1")).toBe("ID: m1");
    });
    await withCli(fakeCli(0, '[{"id":"m1"}]'), async () => {
      expect((await listInboxEmails(5)).map((e) => e.id)).toEqual(["m1"]);
    });
  });
});
