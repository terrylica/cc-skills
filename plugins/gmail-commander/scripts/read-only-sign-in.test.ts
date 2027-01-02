// `gmail auth --read-only`, `gmail auth --show-permissions` and the draft commands, for an account with a sign-in file.
// The real programs with a made-up home folder, a made-up Google and made-up values: nothing leaves this computer. The same
// for an account with its sign-in in the vault: vault-sign-in.test.ts.
//
// Run: bun test plugins/gmail-commander/scripts/read-only-sign-in.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { getTokenPath } from "./gmail-cli/lib/config.ts";
import { assertMayWrite, permissionNames, readsOnly } from "./gmail-cli/lib/permissions.ts";

setDefaultTimeout(60_000);
const root = mkdtempSync(join(tmpdir(), "gmail-read-only-"));
const home = join(root, "home");
const at = (name: string) => join(root, name);
const signIn = join(home, getTokenPath("made-up").slice(homedir().length));
const [READ, COMPOSE] = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];
const ONLY_READS = "This sign-in only reads mail, so it cannot make, change or delete a draft.";
const SECRETS = ["made-up-word-1", "made-up-refresh-2", "made-up-access-3"];

/** Google: one answer for a code, one for a refresh token, and a mailbox that says whose it is. It notes every request. */
const PRELOAD = `
import { appendFileSync, readFileSync } from "node:fs";
const fake = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const body = String(init?.body ?? "");
  appendFileSync(${JSON.stringify(at("asked"))}, JSON.stringify({ host: url.hostname, path: url.pathname, body: Object.fromEntries(new URLSearchParams(body)) }) + "\\n");
  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") return Response.json(JSON.parse(readFileSync(${JSON.stringify(at("google.json"))}, "utf-8"))[body.includes("grant_type=refresh_token") ? "refresh" : "code"]);
  if (url.hostname === "gmail.googleapis.com" && url.pathname.endsWith("/profile")) return Response.json({ emailAddress: "me@example.net" });
  throw new Error("the test tried to reach another place");
};
globalThis.fetch = fake;
globalThis.window = { fetch: fake };
`;
const answer = (scope: string | undefined, more: object = {}) => ({ access_token: SECRETS[2], expires_in: 3600, token_type: "Bearer", ...(scope === undefined ? {} : { scope }), ...more });
const google = (code: object, refresh: object = code) => writeFileSync(at("google.json"), JSON.stringify({ code, refresh }));
const asked = () => (existsSync(at("asked")) ? readFileSync(at("asked"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const store = (o: object) => writeFileSync(signIn, JSON.stringify({ access_token: SECRETS[2], refresh_token: SECRETS[1], expiry_date: Date.now() + 3_600_000, ...o }));
const stored = () => (existsSync(signIn) ? JSON.parse(readFileSync(signIn, "utf-8")) : undefined);

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const d of [dirname(signIn), at("bin")]) mkdirSync(d, { recursive: true });
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(join(at("bin"), opener), `#!/bin/sh\nprintf '%s' "$1" > "${at("opened.part")}" && mv "${at("opened.part")}" "${at("opened")}"\n`);
    chmodSync(join(at("bin"), opener), 0o755);
  }
  writeFileSync(at("preload.ts"), PRELOAD);
  writeFileSync(at("body.md"), "Hello there.\n");
  writeFileSync(signIn.replace(/\.json$/, ".app-credentials.json"), JSON.stringify({ client_id: "made-up-client", client_secret: SECRETS[0] }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Runs a program and plays the browser when it opens Google's page. The consent is allowed by the variable, as no person is there. */
async function run(program: string, args: string[]) {
  const p = Bun.spawn(["bun", "--preload", at("preload.ts"), join(import.meta.dir, program), ...args], {
    cwd: root,
    env: { PATH: `${at("bin")}:${process.env.PATH}`, HOME: home, GMAIL_OP_UUID: "made-up", GMAIL_ALLOW_BROWSER_CONSENT: "1", DISPLAY: ":0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  let ended = false;
  void p.exited.then(() => (ended = true));
  while (!ended && !existsSync(at("opened"))) await Bun.sleep(25);
  const page = existsSync(at("opened")) ? new URL(readFileSync(at("opened"), "utf-8")).searchParams : undefined;
  if (page) {
    const back = `${page.get("redirect_uri")}/?code=the-code${page.has("state") ? `&state=${page.get("state")}` : ""}`;
    while (!ended && !(await fetch(back).then(() => true, () => false))) await Bun.sleep(25);
  }
  const [stdout, stderr] = await said;
  for (const s of SECRETS) expect((stdout + stderr).includes(s)).toBe(false);
  return { code: await p.exited, stdout, stderr, page };
}
const cli = (...args: string[]) => run("gmail-cli/cli.ts", args);

describe("gmail auth --read-only", () => {
  test("asks for reading alone, adds nothing granted earlier, and stores it", async () => {
    google(answer(READ, { refresh_token: SECRETS[1] }), answer(READ));
    const r = await cli("auth", "--read-only");
    expect([r.code, r.stdout.includes("is me@example.net")]).toEqual([0, true]);
    expect([r.page!.get("scope"), r.page!.has("include_granted_scopes"), r.page!.get("prompt"), r.page!.get("access_type")]).toEqual([READ, false, "consent", "offline"]);
    expect([stored().scope, stored().refresh_token]).toEqual([READ, SECRETS[1]]);
  });
  test.each([
    ["more for Gmail", `${READ} ${COMPOSE}`],
    ["everything in Gmail", `${READ} https://mail.google.com/`],
    ["a name that nobody knows", `${READ} https://www.googleapis.com/auth/gmail.new`],
    ["no reading", "openid"],
    ["no names", undefined],
  ])("stores nothing when Google gives %s", async (_name, scope) => {
    google(answer(scope, { refresh_token: SECRETS[1] }));
    const r = await cli("auth", "--read-only");
    expect([r.code, r.stderr.includes("Nothing was stored."), stored(), asked().length]).toEqual([1, true, undefined, 1]);
  });
  test("stores nothing without a lasting sign-in", async () => {
    google(answer(READ));
    expect([(await cli("auth", "--read-only")).code, stored()]).toEqual([1, undefined]);
  });
  test("leaves a sign-in that may do more, whatever its file says", async () => {
    store({ scope: READ });
    const before = stored();
    google(answer(`${READ} ${COMPOSE}`));
    const r = await cli("auth", "--read-only");
    expect([r.code, r.page, r.stderr.includes(COMPOSE), r.stderr.includes("left as it is"), stored()]).toEqual([1, undefined, true, true, before]);
  });
  test("without the option the consent is as before", async () => {
    google(answer(`${READ} ${COMPOSE}`, { refresh_token: SECRETS[1] }));
    const r = await cli("auth");
    expect([r.code, [...r.page!.keys()].toSorted(), r.page!.get("scope")]).toEqual([0, ["access_type", "client_id", "redirect_uri", "response_type", "scope"], `${READ} ${COMPOSE}`]);
    expect(stored().scope).toBe(`${READ} ${COMPOSE}`);
  });
});

describe("gmail auth --show-permissions", () => {
  test("prints Google's names and not those of the file, and changes nothing", async () => {
    store({ scope: `${READ} ${COMPOSE}` });
    const before = stored();
    google(answer(READ));
    const r = await cli("auth", "--show-permissions");
    expect([r.code, r.stdout, stored()]).toEqual([0, `${READ}\nThis sign-in only reads mail.\n`, before]);
    // One question, and it names no permission: a refresh that asked for more than the sign-in has would fail.
    expect(asked().map((a) => [a.host, a.path, Object.keys(a.body).toSorted()])).toEqual([["oauth2.googleapis.com", "/token", ["client_id", "client_secret", "grant_type", "refresh_token"]]]);
  });
  test("says when it may do more", async () => {
    store({});
    google(answer(`${COMPOSE} ${READ}`));
    expect(JSON.parse((await cli("auth", "--show-permissions", "--json")).stdout)).toEqual({ permissions: [COMPOSE, READ], reads_only: false });
  });
  test("opens no consent when there is no sign-in", async () => {
    const r = await cli("auth", "--show-permissions");
    expect([r.code, r.page, asked()]).toEqual([1, undefined, []]);
  });
  test("claims nothing when Google names nothing", async () => {
    store({ scope: READ });
    google(answer(undefined));
    expect(await cli("auth", "--show-permissions")).toMatchObject({ code: 1, stdout: "" });
  });
});

describe("a sign-in that only reads makes no draft, and Google is not asked", () => {
  const mail = ["--to", "you@example.com", "--subject", "s"];
  test.each([
    ["draft", "gmail-cli/cli.ts", ["draft", ...mail, "--body", "b"]],
    ["draft --dry-run", "gmail-cli/cli.ts", ["draft", ...mail, "--body", "b", "--dry-run"]],
    ["draft-update", "gmail-cli/cli.ts", ["draft-update", "r1", ...mail, "--body", "b"]],
    ["draft-delete", "gmail-cli/cli.ts", ["draft-delete", "r1"]],
    ["the builder", "gmail-draft.ts", ["--account", "made-up", "--body", "body.md", "--from", "me@example.net", ...mail]],
    ["the audit with --prune", "gmail-drafts-audit.ts", ["--account", "made-up", "--prune"]],
  ])("%s", async (_name, program, args) => {
    store({ scope: READ, expiry_date: 1 }); // also when its access token is over
    const r = await run(program, args);
    expect([r.code, r.stderr.trim(), asked()]).toEqual([1, ONLY_READS, []]);
  });
  test("a sign-in that says nothing, or may write, goes on as before", () => {
    for (const scope of [undefined, "", COMPOSE, `${READ} ${COMPOSE}`, "https://mail.google.com/"]) expect(() => assertMayWrite(scope)).not.toThrow();
    expect(readsOnly(permissionNames(` ${READ}  openid email `))).toBe(true);
  });
});
