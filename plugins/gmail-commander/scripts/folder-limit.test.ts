// An account can be limited to named folders: a program works for it only when it is started inside one of them, by the
// real path. The real programs against a fake Gmail, with made-up mail and a made-up sign-in only.
//
// Run: bun test plugins/gmail-commander/scripts/folder-limit.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000); // a test here starts many programs, and this computer can be busy

const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const dir = mkdtempSync(join(tmpdir(), "folder-limit-"));
const tools = join(dir, ".claude", "tools");
const at = (...p: string[]) => join(dir, ...p);
mkdirSync(at("work", "deep"), { recursive: true });
mkdirSync(at("work-not"));
mkdirSync(at("second"));
mkdirSync(tools, { recursive: true });
symlinkSync(at("work", "deep"), at("way-in"));
symlinkSync(at("second"), at("work", "way-out"));
symlinkSync(at("work"), at("named-by-link"));
symlinkSync(at("nowhere"), at("dangling"));
writeFileSync(at("body.md"), "Hello there.\n");
beforeEach(() => {
  g.reset();
  g.msgs = [{ id: "a", body: "An ordinary answer." }];
  rmSync(at("other.json"), { force: true });
});
afterAll(() => {
  g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const standard = (o: unknown) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify(o));
const limited = (folders: unknown, route = "direct") => standard({ home: { route, folders, ...(route === "direct" ? {} : { mailbox: "personal" }) } });
const run = async (cwd: string, args = ["gmail-cli/cli.ts", "read", "a"], env: Record<string, string> = {}) => {
  const [script, ...rest] = args;
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), join(import.meta.dir, script!), ...rest], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: dir, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};

describe("an account that is limited to folders", () => {
  test.each(["direct", "google-mcp"])("works inside them and nowhere else, by the real path: %s", async (route) => {
    limited([at("work")], route);
    const cases: Array<[string, number]> = [[at("work"), 0], [at("work", "deep"), 0], [at("way-in"), 0], [at("work", "way-out"), 1], [at("work-not"), 1], [at("second"), 1], [dir, 1]];
    for (const [cwd, code] of cases) {
      g.forget();
      const r = await run(cwd);
      expect([cwd, r.code, r.stdout.includes("ordinary answer"), g.requests.length > 0]).toEqual([cwd, code, code === 0, code === 0]);
    }
  });
  test("names its folders by a link, by ~/, or several of them", async () => {
    for (const folders of [[at("named-by-link")], ["~/work"], [at("second"), at("work")], [`${at("work")}/`]]) {
      limited(folders);
      expect([folders, (await run(at("work", "deep"))).code]).toEqual([folders, 0]);
      expect([folders, (await run(at("work-not"))).code]).toEqual([folders, 1]);
    }
  });
  test("each folder has to exist: with one that is gone, a file or a link to nothing the account is not used at all", async () => {
    for (const bad of ["gone", "body.md", "dangling"]) {
      for (const folders of [[at(bad)], [at("work"), at(bad)]]) {
        limited(folders);
        for (const cwd of [dir, at("work")]) {
          const r = await run(cwd);
          expect([folders, r.code, r.stderr.includes("does not exist"), r.stderr.includes(at(bad))]).toEqual([folders, 1, true, false]);
        }
      }
    }
    // It concerns only this account.
    standard({ home: "direct", office: { route: "direct", folders: [at("gone")] } });
    expect((await run(dir)).code).toBe(0);
    expect(g.requests.length).toBeGreaterThan(0);
  });
  test("every program refuses, says why without naming a folder, and asks nothing; a variable changes nothing", async () => {
    limited([at("work")]);
    const programs = [
      ["gmail-cli/cli.ts", "list"],
      ["gmail-cli/cli.ts", "drafts"],
      ["gmail-cli/cli.ts", "auth"],
      ["attribution-parse.ts", "--id", "a", "--account", "home"],
      ["attribution-parse.ts", "--id", "a", "--token-cmd", "echo made-up"],
      ["gmail-drafts-audit.ts", "--account", "home"],
      ["gmail-draft.ts", "--account", "home", "--body", at("body.md"), "--from", "Me <me@example.net>", "--to", "ann@example.net", "--subject", "s"],
      ["gmail-accounts.ts", "--account", "home"],
    ];
    for (const args of programs) {
      const r = await run(at("second"), args, { PWD: at("work") });
      expect([args[0], args[1], /outside the folders|--account/.test(r.stdout + r.stderr), (r.stdout + r.stderr).includes(at("work"))]).toEqual([args[0], args[1], true, false]);
      if (args[0] !== "gmail-accounts.ts") expect([args[0], r.code]).toEqual([args[0], 1]);
    }
    expect(g.requests).toEqual([]);
  });
  test("a second routes file cannot lift the limit, and can add one", async () => {
    limited([at("work")]);
    const env = { GMAIL_ROUTES_FILE: at("other.json") };
    for (const o of [{}, { home: "direct" }, { home: { route: "direct", folders: [at("second")] } }]) {
      writeFileSync(at("other.json"), JSON.stringify(o));
      expect((await run(at("second"), undefined, env)).code).toBe(1);
    }
    expect((await run(at("work"), undefined, env)).code).toBe(1);
  });
  test("an account without the setting works everywhere, also beside one that has it", async () => {
    standard({ home: "direct", office: { route: "direct", folders: [at("work")] } });
    expect((await run(at("second"))).code).toBe(0);
    expect((await run(at("second"), undefined, { GMAIL_OP_UUID: "OFFICE" })).code).toBe(1); // the same sign-in
  });
  test("anything else in its place stops every program", async () => {
    for (const bad of [[], "~/work", ["work"], ["./work"], [""], [1], null, ["~other/work"], ["~/way-in/.."], [`${dir}/way-in/..`], ["~/gone/.."], ["~/.."], ["~/work/../work"]]) {
      limited(bad);
      expect([bad, (await run(at("work"))).code]).toEqual([bad, 1]);
    }
    expect(g.requests).toEqual([]);
  });
});
