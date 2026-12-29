// "sign_in_from": the sign-in of an account comes from a scope of the vault for each run, and never lies on the disk.
// The real programs with a made-up vault, a made-up Google and made-up values: no real vault call and no real sign-in.
//
// Run: bun test plugins/gmail-commander/scripts/vault-sign-in.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { getTokenPath } from "./gmail-cli/lib/config.ts";
import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(30_000);
const g = startFakeGmail({ subject: "Quiet matter", date: Date.now() - 48 * 3_600_000 });
const root = mkdtempSync(join(tmpdir(), "gmail-vault-"));
const home = join(root, "home");
/** What the made-up vault and the made-up Google keep and note, outside the home folder. */
const side = join(root, "side");
const at = (name: string) => join(side, name);
const tools = join(home, ".claude", "tools");
const vault = join(home, ".local", "bin", "vault");
const signInFile = join(home, getTokenPath("home").slice(homedir().length));

const [ID, SECRET, REFRESH, ACCESS] = ["made-up-client-41", "made-up-word-42", "made-up-refresh-43", "made-up-access-44"];
const VALUES: Record<string, string> = { GMAIL_OAUTH_CLIENT_ID: ID, GMAIL_OAUTH_CLIENT_SECRET: SECRET, GMAIL_OAUTH_REFRESH_TOKEN: REFRESH, OTHER_THING: "made-up-other-45" };
const NEW = "made-up-refresh-46";
const ME = "me@example.net";

/** A vault as far as the program uses it: list, run and set, by what stands in vault.json. */
const FAKE_VAULT = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const at = (n) => ${JSON.stringify(side)} + "/" + n;
const [command, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(at("vault.json"), "utf-8"));
appendFileSync(at("calls"), JSON.stringify({ command, args, env: process.env }) + "\\n");
console.error("the vault says something");
const fail = state.fails?.[command];
if (fail) process.exit(fail);
if (command === "list") {
  for (const [name, values] of Object.entries(state.scopes)) console.log("\\n[" + name + "]  a purpose\\n" + Object.keys(values).map((k) => "  " + k).join("\\n"));
} else if (command === "run") {
  const scope = state.scopes[args[0]];
  if (!scope || args[1] !== "--") process.exit(1);
  console.error(Object.values(scope).join(" ")); // the worst that a vault or a helper could write there
  const p = Bun.spawn(args.slice(2), { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: { ...process.env, ...scope } });
  process.exit(await p.exited);
} else if (command === "set") {
  if (args.join(" ") !== "--stdin --json " + args[2] || !state.scopes[args[2]]) process.exit(1);
  Object.assign(state.scopes[args[2]], JSON.parse(await Bun.stdin.text()));
  writeFileSync(at("vault.json"), JSON.stringify(state));
  if (state.fails?.after) process.exit(state.fails.after);
}
`;
/** Google's token answer, and a note of what this process holds and was asked for. */
const PRELOAD = `
import { appendFileSync, readFileSync } from "node:fs";
const at = (n) => ${JSON.stringify(side)} + "/" + n;
const before = globalThis.fetch;
const both = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://oauth2.googleapis.com/")) return before(input, init);
  const asked = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
  appendFileSync(at("google"), JSON.stringify({ url, asked }) + "\\n");
  const say = JSON.parse(readFileSync(at("google.json"), "utf-8"));
  const a = say[asked.refresh_token ?? asked.code] ?? { status: 400, body: { error: "invalid_grant", error_description: "words of Google " + asked.refresh_token } };
  if (a === "down") throw new TypeError("no network");
  return Response.json(a.body, { status: a.status ?? 200 });
};
globalThis.fetch = both;
globalThis.window = { fetch: both };
process.on("exit", () => appendFileSync(at("programs"), JSON.stringify({ argv: process.argv, env: { ...process.env, ...(process.env.GIVEN ? { GMAIL_OAUTH_CLIENT_SECRET: "given by the person" } : {}) } }) + "\\n"));
`;
const claims = (email: string, more: object = {}) => ({ iss: "https://accounts.google.com", aud: ID, exp: Math.floor(Date.now() / 1000) + 3600, email, email_verified: true, ...more });
const idToken = (o: unknown) => `x.${Buffer.from(JSON.stringify(o)).toString("base64url")}.y`;
const token = (email: string | undefined, more: object = {}) => ({ body: { access_token: ACCESS, expires_in: 3600, ...(email ? { id_token: idToken(claims(email)) } : {}), ...more } });
const google = (o: Record<string, unknown>) => writeFileSync(at("google.json"), JSON.stringify(o));
const scopes = (o: Record<string, Record<string, string>>, fails: Record<string, number> = {}) => writeFileSync(at("vault.json"), JSON.stringify({ scopes: o, fails }));
const stored = () => JSON.parse(readFileSync(at("vault.json"), "utf-8")).scopes["mail-one"];
const notes = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const calls = () => notes("calls").map((c) => c.command).join(" ");
const routes = (o: object) => writeFileSync(join(tools, "gmail-routes.json"), JSON.stringify(o));
const ENTRY = { route: "direct", sign_in_from: "mail-one", address: ME };

beforeEach(() => {
  g.reset();
  g.msgs = [{ id: "a", body: "An ordinary answer." }];
  rmSync(root, { recursive: true, force: true });
  for (const d of [side, tools, dirname(vault), join(root, "bin")]) mkdirSync(d, { recursive: true });
  writeFileSync(vault, FAKE_VAULT);
  chmodSync(vault, 0o755);
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(join(root, "bin", opener), `#!/bin/sh\nenv > "${at("opener-env")}"\nprintf '%s' "$1" > "${at("opened.part")}" && mv "${at("opened.part")}" "${at("opened")}"\n`);
    chmodSync(join(root, "bin", opener), 0o755);
  }
  writeFileSync(at("preload.ts"), PRELOAD);
  writeFileSync(join(root, "body.md"), "Hello there.\n");
  scopes({ "mail-one": { ...VALUES }, "mail-two": {} });
  google({ [REFRESH]: token(ME) });
  routes({ home: ENTRY });
});
afterAll(() => {
  g.stop();
  rmSync(root, { recursive: true, force: true });
});

const CLI = "gmail-cli/cli.ts";
const command = (args: string[]) => ["bun", "--preload", join(import.meta.dir, "testing/fake-gmail-preload.ts"), "--preload", at("preload.ts"), join(import.meta.dir, args[0]!), ...args.slice(1)];
const env = (more: Record<string, string> = {}) => ({ PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: home, FAKE_GMAIL: g.base, GMAIL_OP_UUID: "home", DISPLAY: ":0", ...more });
/** No value anywhere it must not be: on the disk, on the screen, in the arguments and in what this program or its vault inherited. */
const nothingLeaks = (said: string) => {
  const secrets = [SECRET, REFRESH, ACCESS, NEW, VALUES.OTHER_THING!];
  const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  for (const [where, text] of [["the screen", said], ...files.map((f) => [f, readFileSync(f, "utf-8")]), ["the programs", JSON.stringify(notes("programs"))], ["the vault's start", JSON.stringify(notes("calls"))]] as Array<[string, string]>) {
    for (const s of secrets) expect([where, text.includes(s)]).toEqual([where, false]);
  }
};
const run = async (args: string[], more: Record<string, string> = {}) => {
  const p = Bun.spawn(command(args), { cwd: root, env: env(more), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const r = { code: await p.exited, stdout, stderr, all: stdout + stderr };
  nothingLeaks(r.all);
  return r;
};
const DRAFT = ["gmail-draft.ts", "--account", "home", "--body", join(root, "body.md"), "--from", `Me <${ME}>`, "--to", "ann@example.net", "--subject", "s"];
const PROGRAMS: Record<string, string[]> = { "gmail read": [CLI, "read", "a"], "gmail list": [CLI, "list"], "the draft builder": DRAFT, "the audit": ["gmail-drafts-audit.ts", "--account", "home"], "attribution-parse": ["attribution-parse.ts", "--id", "a", "--account", "home"] };

describe("every program takes the sign-in from the vault, once in a run, and writes nothing", () => {
  test.each(Object.entries(PROGRAMS).flatMap(([name, args]) => (["direct", "google-mcp"] as const).map((route) => [`${name}, ${route}`, args, route] as const)))("%s", async (_name, args, route) => {
    routes({ home: { ...ENTRY, route, ...(route === "google-mcp" ? { mailbox: "personal" } : {}) } });
    const r = await run(args);
    expect([r.code, calls(), notes("google").length]).toEqual([0, "run", 1]);
    expect(notes("google")[0].asked).toEqual({ client_id: ID, client_secret: SECRET, refresh_token: REFRESH, grant_type: "refresh_token" });
    expect(existsSync(dirname(signInFile))).toBe(false);
  });
  test("a reader uses that of its account, and the account's folders do not matter", async () => {
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "visible-address desk@example.com\n");
    mkdirSync(join(home, "elsewhere"));
    routes({ home: { ...ENTRY, folders: [join(home, "elsewhere")] }, bot: { sign_in: "home", reads_visible: ["desk@example.com"], folders: [root] } });
    g.msgs = [{ id: "a", to: "desk@example.com" }];
    expect([(await run([CLI, "read", "a"], { GMAIL_OP_UUID: "bot" })).code, calls()]).toEqual([0, "run"]);
  });
  test("who asks again in the same run gets the same answer, a reader of the account and a refusal too, without another call", async () => {
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "visible-address desk@example.com\n");
    routes({ home: ENTRY, bot: { sign_in: "home", reads_visible: ["desk@example.com"], folders: [root] }, stranger: { ...ENTRY, address: "other@example.org" }, second: { ...ENTRY, sign_in_from: "mail-two" } });
    writeFileSync(at("twice.ts"), `import { vaultSignIn } from ${JSON.stringify(join(import.meta.dir, "gmail-cli/lib/vault-sign-in.ts"))};
const ask = (name) => vaultSignIn(name).then((s) => s.address, (e) => String(e.exitCode));
console.log(await ask("home"), await ask("bot"), await ask("stranger"), ...(await Promise.all([ask("home"), ask("bot")])), await ask("second"));
`);
    const NO = "1";
    for (const [says, fails, asked] of [[[ME, ME, NO, ME, ME, NO], {}, "run run"], [["75", "75", "75", "75", "75", "75"], { run: 75 }, "run"], [[NO, NO, NO, NO, NO, NO], { run: 3 }, "run run"]] as const) {
      rmSync(at("calls"), { force: true });
      scopes({ "mail-one": VALUES, "mail-two": {} }, fails);
      const p = Bun.spawn(["bun", "--preload", at("preload.ts"), at("twice.ts")], { cwd: root, env: env(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      expect([(await new Response(p.stdout).text()).trim(), calls()]).toEqual([says.join(" "), asked]);
    }
  });
  test("only the three names are read, and what the program was started with does not stand in for one", async () => {
    scopes({ "mail-one": { GMAIL_OAUTH_CLIENT_ID: ID, GMAIL_OAUTH_CLIENT_SECRET: SECRET, REFRESH_TOKEN: REFRESH } });
    const r = await run([CLI, "read", "a"], { GMAIL_OAUTH_REFRESH_TOKEN: "made-up-stranger" });
    expect([r.code, r.stderr.includes("GMAIL_OAUTH_REFRESH_TOKEN"), notes("google"), g.requests]).toEqual([1, true, [], []]);
    expect(notes("calls")[0].env.GMAIL_OAUTH_REFRESH_TOKEN).toBeUndefined();
  });
  test("no variable leads to another vault", async () => {
    await run([CLI, "read", "a"], { VAULT_DATA_DIR: "/nowhere", VAULT_EXTRA_DATA_DIRS: "/nowhere", VAULT_SOPS_CONFIG: "/nowhere" });
    expect(Object.keys(notes("calls")[0].env).filter((k) => /^VAULT_(?:DATA|EXTRA|SOPS)/.test(k))).toEqual([]);
    expect(notes("calls")[0].args[0]).toBe("mail-one");
  });
});

describe("no value reaches the output or another program", () => {
  const SIGN_INS: Record<string, string[]> = { ...PROGRAMS, "gmail auth": [CLI, "auth"], "gmail-accounts": ["gmail-accounts.ts", "--account", "home"], "attribution-parse with a command": ["attribution-parse.ts", "--id", "a", "--token-cmd", `echo made-up-own-47 | tee ${at("token-cmd")}`] };
  test.each(Object.entries(SIGN_INS))("%s does not run while a variable shows the sign-in or switches off the check of Google's certificate", async (_name, args) => {
    for (const [name, value] of [["BUN_CONFIG_VERBOSE_FETCH", "curl"], ["BUN_CONFIG_VERBOSE_FETCH", "true"], ["GOOGLE_SDK_NODE_LOGGING", "*"], ["BUN_OPTIONS", "--heap-prof"], ["NODE_TLS_REJECT_UNAUTHORIZED", "0"]] as const) {
      for (const entry of [ENTRY, { route: "google-mcp", mailbox: "personal" }, "direct"]) {
        routes(args.includes("--token-cmd") ? {} : { home: entry });
        const r = await run(args, { [name]: value });
        expect([name, entry, r.code, r.stdout, r.stderr.split("\n").filter(Boolean).length, r.stderr.includes(name), calls(), notes("google"), g.requests]).toEqual([name, entry, 1, "", 1, true, "", [], []]);
        expect(existsSync(at("token-cmd"))).toBe(false);
      }
    }
  });
  test("a .env file in the folder counts as well, and never reaches the vault", async () => {
    writeFileSync(join(root, ".env"), "BUN_CONFIG_VERBOSE_FETCH=curl\n");
    expect([(await run([CLI, "list"])).code, calls()]).toEqual([1, ""]);
    writeFileSync(join(root, ".env"), "VAULT_DATA_DIR=/nowhere\nVAULT_BROKER_SSH=/nowhere\n");
    expect([(await run([CLI, "read", "a"])).code, calls()]).toEqual([0, "run"]);
    expect(Object.keys(notes("calls")[0].env).filter((k) => /^VAULT_(?:DATA|BROKER)/.test(k))).toEqual([]);
  });
  test("further certificates, and a check that stays on, stop nothing", async () => {
    writeFileSync(join(root, "more.pem"), "");
    for (const entry of [ENTRY, "direct"]) {
      routes({ home: entry });
      for (const more of [{ NODE_TLS_REJECT_UNAUTHORIZED: "1" }, { NODE_TLS_REJECT_UNAUTHORIZED: "" }, { NODE_EXTRA_CA_CERTS: join(root, "more.pem"), SSL_CERT_FILE: join(root, "more.pem") }] as Record<string, string>[]) {
        expect([entry, more, (await run([CLI, "read", "a"], more)).code]).toEqual([entry, more, 0]);
      }
    }
  });
  test("the usual words for more output show no value", async () => {
    for (const entry of [ENTRY, "direct"]) {
      routes({ home: entry });
      expect((await run([CLI, "read", "a"], { DEBUG: "*", NODE_DEBUG: "*", DEBUG_AUTH: "1", BUN_CONFIG_VERBOSE_FETCH: "" })).code).toBe(0);
    }
  });
  test("the vault gets a short list of variables, and its helper is no shell", async () => {
    const strange = { SHELLOPTS: "xtrace", BASHOPTS: "x", BASH_ENV: "/nowhere", ENV: "/nowhere", PS4: "+", NODE_OPTIONS: "--trace-warnings", LD_PRELOAD: "/nowhere", GMAIL_OAUTH_CLIENT_SECRET: "x", GMAIL_OAUTH_CLIENT_ID: "y", SOMETHING: "else", VAULT_TOUCHID_MAX: "20", VAULT_BROKER_SSH: "/nowhere", SOPS_AGE_KEY_CMD: "/nowhere" };
    expect((await run([CLI, "read", "a"], { ...strange, CLAUDECODE: "1", ORCA_AGENT_SESSION_ID: "s", LANG: "C", USER: "me" })).code).toBe(0);
    const [call] = notes("calls");
    for (const name of Object.keys(strange)) expect([name, call.env[name]]).toEqual([name, undefined]);
    // Who asks has to stay visible: without these an agent would count as a person.
    expect(call.env).toMatchObject({ HOME: home, CLAUDECODE: "1", ORCA_AGENT_SESSION_ID: "s", LANG: "C", USER: "me" });
    expect(call.args.slice(0, 3)).toEqual(["mail-one", "--", "/usr/bin/awk"]);
  });
  test("one function starts every other program", () => {
    // The gmail program itself needs the sign-in that the bot was started with; nothing else may be on this list.
    const own = ["gmail-cli/lib/start-program.ts", "lib/gmail-client.ts"];
    const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((f) => !/node_modules|vendor\/|\.test\.ts$|^testing\//.test(f));
    expect(files.length).toBeGreaterThan(30);
    const starts = /\bspawn(?:Sync)?\b|\bexec(?:Sync|File|FileSync)\b|child_process|\bBun\s*\.\s*\$|\bBun\s*\[|import[^;]*\bfrom\s*["']bun["']|\bfork\(/;
    const code = (f: string) => readFileSync(join(import.meta.dir, f), "utf-8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$|\s\/\/ .*$/gm, "");
    expect(files.filter((f) => starts.test(code(f))).sort()).toEqual(own);
  });
});

describe("it stops with one sentence, asks the vault at most once, and never uses anything else", () => {
  const stops = async (says: string, code = 1, asked = "run") => {
    for (const args of [PROGRAMS["gmail list"]!, PROGRAMS["the draft builder"]!, PROGRAMS["the audit"]!, PROGRAMS["attribution-parse"]!]) {
      rmSync(at("calls"), { force: true });
      const r = await run(args);
      const own = r.stderr.split("\n").filter(Boolean);
      expect([args[0], r.code, r.stdout, own.length, own[0]?.includes(says), calls(), g.requests]).toEqual([args[0], code, "", 1, true, asked, []]);
    }
  };
  test("a computer without the vault command", async () => {
    rmSync(vault);
    await stops("no vault command", 1, "");
  });
  test("the storm breaker of the vault: its code is passed on", async () => {
    scopes({ "mail-one": VALUES }, { run: 75 });
    await stops("Do not try again", 75);
  });
  test("a scope that is not there, or a vault that fails", async () => {
    scopes({});
    await stops("mail-one");
  });
  test("Google refuses the sign-in: the owner has to repeat it", async () => {
    google({});
    await stops("gmail auth");
  });
  test("Google cannot be reached: this says nothing about the sign-in", async () => {
    google({ [REFRESH]: "down" });
    await stops("could not be reached");
    google({ [REFRESH]: { status: 503, body: {} } });
    await stops("503");
  });
  test("the sign-in belongs to another address, or does not say to which", async () => {
    google({ [REFRESH]: token("somebody@example.org") });
    await stops("another address");
    expect((await run([CLI, "list"])).stderr).not.toContain("somebody@");
    google({ [REFRESH]: token(undefined) });
    await stops("does not say");
    for (const wrong of [claims(ME, { iss: "https://accounts.example.com" }), claims(ME, { iss: undefined }), claims(ME, { aud: "another-client" }), claims(ME, { aud: undefined }), claims(ME, { aud: [ID, "another-client"] }), claims(ME, { exp: Math.floor(Date.now() / 1000) - 5 }), claims(ME, { exp: undefined }), claims(ME, { exp: "never" }), claims(ME, { email_verified: false }), claims(ME, { email_verified: "true" }), claims(ME, { email_verified: undefined }), null]) {
      google({ [REFRESH]: token(undefined, { id_token: idToken(wrong) }) });
      const r = await run([CLI, "list"]);
      expect([wrong, r.code, r.stderr.includes("does not say"), g.requests]).toEqual([wrong, 1, true, []]);
    }
    const parts = idToken(claims(ME)).split(".");
    for (const wrong of [parts.slice(0, 2).join("."), [...parts, "z"].join("."), parts[1], ""]) {
      google({ [REFRESH]: token(undefined, { id_token: wrong }) });
      expect([wrong, (await run([CLI, "list"])).code]).toEqual([wrong, 1]);
    }
    for (const other of ["m.e@example.net", "me@googlemail.com"]) {
      google({ [REFRESH]: token(other) });
      expect([other, (await run([CLI, "list"])).stderr.includes("another address")]).toEqual([other, true]);
    }
    google({ [REFRESH]: token(undefined, { id_token: idToken(claims(ME, { iss: "accounts.google.com" })) }) });
    expect((await run([CLI, "read", "a"])).code).toBe(0);
    google({ [REFRESH]: token("ME@Example.net") });
    expect((await run([CLI, "read", "a"])).code).toBe(0);
  });
  test("a sign-in file on the disk: it is named and stays where it is", async () => {
    for (const file of [signInFile, signInFile.replace(/\.json$/, ".app-credentials.json")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}");
      await stops(file, 1, "");
      expect(existsSync(file)).toBe(true);
      rmSync(file);
    }
  });
});

describe("the setting", () => {
  test("needs a scope and an address, and counts only in the standard file", async () => {
    for (const bad of [{ route: "direct", sign_in_from: "mail-one" }, { route: "direct", address: ME }, { ...ENTRY, sign_in_from: "" }, { ...ENTRY, sign_in_from: "--all" }, { ...ENTRY, sign_in_from: "a b" }, { ...ENTRY, sign_in_from: "../x" }, { ...ENTRY, address: "me" }, { ...ENTRY, sign_in_from: 5 }]) {
      routes({ home: bad });
      expect([bad, (await run([CLI, "list"])).code]).toEqual([bad, 1]);
    }
    const more = join(root, "more.json");
    writeFileSync(more, JSON.stringify({ home: { ...ENTRY, sign_in_from: "mail-two" } }));
    for (const o of [{ home: ENTRY }, {}]) {
      routes(o);
      expect((await run([CLI, "list"], { GMAIL_ROUTES_FILE: more })).code).toBe(1);
    }
    routes({ home: ENTRY });
    expect((await run([CLI, "list"], { GMAIL_OP_UUID: "HOME" })).code).toBe(1);
    expect(calls()).toBe("");
    // A second file without it changes nothing about the sign-in.
    writeFileSync(more, JSON.stringify({ home: "direct" }));
    expect([(await run([CLI, "read", "a"], { GMAIL_ROUTES_FILE: more })).code, calls()]).toEqual([0, "run"]);
  });
  test("an account without it is as before: no vault call", async () => {
    routes({ home: "direct" });
    expect([(await run([CLI, "read", "a"])).code, calls()]).toEqual([0, ""]);
  });
});

describe("gmail auth, with a person at a terminal", () => {
  /** Runs it on a terminal and plays the browser: Google's page answers with this code. */
  const auth = async (more: Record<string, string> = {}, answer = "code=the-code") => {
    let screen = "";
    const p = Bun.spawn(command([CLI, "auth"]), { cwd: root, env: env(more), terminal: { cols: 200, rows: 50, data: (_t, data) => void (screen += Buffer.from(data).toString("utf-8")) } });
    let ended = false;
    void p.exited.then(() => (ended = true));
    let page: URL | undefined;
    for (let i = 0; i < 400 && !ended && !page; i++) {
      if (existsSync(at("opened"))) page = new URL(readFileSync(at("opened"), "utf-8"));
      else await Bun.sleep(25);
    }
    if (page) {
      const back = page.searchParams.get("redirect_uri")!;
      // The answer to another question is not taken.
      let strange: number | undefined;
      for (let i = 0; i < 100 && !ended && strange === undefined; i++) {
        strange = await fetch(`${back}/?code=stolen&state=other`).then((r) => r.status, () => undefined);
        if (strange === undefined) await Bun.sleep(25);
      }
      expect(strange).toBe(400);
      for (let i = 0; i < 100 && !ended; i++) if (await fetch(`${back}/?${answer}&state=${page.searchParams.get("state")}`).then(() => true, () => false)) break; else await Bun.sleep(25);
    }
    const code = await p.exited;
    p.terminal!.close();
    nothingLeaks(screen);
    return { code, screen: screen.replaceAll("\r\n", "\n"), page };
  };
  const CLIENT = { GMAIL_OAUTH_CLIENT_ID: ID, GMAIL_OAUTH_CLIENT_SECRET: SECRET };
  /** The client from the variables stands in the environment of the program itself, where the person put it. */
  const withClient = (o: Record<string, string> = {}) => {
    writeFileSync(join(root, "client.json"), JSON.stringify({ installed: { client_id: ID, client_secret: SECRET } }));
    return { GMAIL_OAUTH_CLIENT_FILE: join(root, "client.json"), ...o };
  };

  test("after Google's consent the three values go to the vault through a pipe, and what is stored is proven", async () => {
    scopes({ "mail-one": { OTHER_THING: "made-up-other-45" } });
    google({ "the-code": token(ME, { refresh_token: NEW }), [NEW]: token(ME) });
    const r = await auth(withClient());
    expect([r.code, r.screen.includes(`is ${ME}`), calls()]).toEqual([0, true, "list set run"]);
    expect(stored()).toEqual({ ...CLIENT, GMAIL_OAUTH_REFRESH_TOKEN: NEW, OTHER_THING: "made-up-other-45" });
    const before = r.screen.slice(0, r.screen.indexOf("Opening browser"));
    expect([before.includes('"openid" and "email"'), before.includes("which address")]).toEqual([true, true]);
    const ask = r.page!.searchParams;
    expect([ask.get("access_type"), ask.get("prompt"), ask.get("client_id"), ask.get("login_hint")]).toEqual(["offline", "consent", ID, ME]);
    for (const scope of ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"]) expect(ask.get("scope")!.split(" ")).toContain(scope);
    expect(notes("google").map((n) => n.asked.refresh_token ?? n.asked.code)).toEqual(["the-code", NEW]);
  });
  test("a stored sign-in that works is only proven", async () => {
    const r = await auth();
    expect([r.code, r.page, r.screen.includes(`is ${ME}`), calls()]).toEqual([0, undefined, true, "list run"]);
  });
  test("one that Google refuses is made anew with the client in the scope", async () => {
    google({ "the-code": token(ME, { refresh_token: NEW }), [NEW]: token(ME) });
    const r = await auth();
    expect([r.code, calls(), stored().GMAIL_OAUTH_REFRESH_TOKEN, stored().GMAIL_OAUTH_CLIENT_ID]).toEqual([0, "list run set run", NEW, ID]);
  });
  test("when Google cannot be reached no consent is asked for", async () => {
    google({ [REFRESH]: "down" });
    expect(await auth()).toMatchObject({ code: 1, page: undefined });
  });
  test("it stops before Google is opened: no scope, no client, no terminal, a file on the disk, a reader", async () => {
    scopes({ "mail-two": {} });
    const none = await auth(withClient());
    expect([none.code, none.page, none.screen.includes("vault new-scope mail-one"), calls()]).toEqual([1, undefined, true, "list"]);
    scopes({ "mail-one": {} });
    const client = await auth();
    expect([client.code, client.page, client.screen.includes("GMAIL_OAUTH_CLIENT_FILE")]).toEqual([1, undefined, true]);
    rmSync(at("calls"), { force: true });
    for (const more of [{}, { GMAIL_ALLOW_BROWSER_CONSENT: "1" }]) {
      const r = await run([CLI, "auth"], { ...withClient(), ...more } as Record<string, string>);
      expect([r.code, r.stderr.includes("terminal"), existsSync(at("opened")), calls()]).toEqual([1, true, false, ""]);
    }
    mkdirSync(dirname(signInFile), { recursive: true });
    writeFileSync(signInFile, "{}");
    const file = await auth(withClient());
    expect([file.code, file.page, file.screen.includes(signInFile), calls()]).toEqual([1, undefined, true, ""]);
    expect(notes("google")).toEqual([]);
  });
  test("another address is not stored, and the old sign-in stays", async () => {
    scopes({ "mail-one": { ...VALUES } });
    google({ "the-code": token("somebody@example.org", { refresh_token: NEW }) });
    const r = await auth();
    expect([r.code, r.screen.includes("somebody@example.org"), calls(), stored().GMAIL_OAUTH_REFRESH_TOKEN]).toEqual([1, true, "list run", REFRESH]);
  });
  test("a storing that fails is not called undone, and nothing is asked again", async () => {
    for (const fails of [{ set: 1 }, { after: 1 }]) {
      rmSync(at("opened"), { force: true });
      rmSync(at("calls"), { force: true });
      scopes({ "mail-one": {} }, fails);
      google({ "the-code": token(ME, { refresh_token: NEW }), [NEW]: token(ME) });
      const r = await auth(withClient());
      expect([r.code, r.screen.includes("not certain whether"), r.screen.includes("nothing was stored"), r.screen.includes("GMAIL_OP_UUID=home gmail list -n 1"), calls()]).toEqual([1, true, false, true, "list set"]);
    }
  });
  test("the storm breaker while storing: its code stays, and the consent is not to be repeated", async () => {
    scopes({ "mail-one": {} }, { set: 75 });
    google({ "the-code": token(ME, { refresh_token: NEW }) });
    const r = await auth(withClient());
    expect([r.code, r.screen.includes("Stop here"), r.screen.includes("do not repeat"), r.screen.includes("has to be repeated"), calls()]).toEqual([75, true, true, false, "list set"]);
  });
  test("the program that opens the browser gets no sign-in", async () => {
    scopes({ "mail-one": {} });
    google({ "the-code": token(ME, { refresh_token: NEW }), [NEW]: token(ME) });
    expect((await auth({ ...CLIENT, GIVEN: "1", SOMETHING: "else" })).code).toBe(0);
    const got = readFileSync(at("opener-env"), "utf-8");
    expect([got.includes("PATH="), got.includes("GMAIL_"), got.includes(SECRET), got.includes("SOMETHING")]).toEqual([true, false, false, false]);
  });
  test("what is stored is what is proven, not what was sent", async () => {
    scopes({ "mail-one": {} });
    google({ "the-code": token(ME, { refresh_token: NEW }) }); // the stored one is refused
    const r = await auth(withClient());
    expect([r.code, r.screen.includes(`is ${ME}`), calls()]).toEqual([1, false, "list set run"]);
  });
  test("the person says no, the answer has no lasting sign-in, or it is not the answer to this question", async () => {
    google({ "the-code": token(ME) });
    for (const answer of ["error=access_denied", "code=the-code"]) {
      rmSync(at("opened"), { force: true });
      rmSync(at("calls"), { force: true });
      scopes({ "mail-one": {} });
      const r = await auth(withClient(), answer);
      expect([answer, r.code, calls()]).toEqual([answer, 1, "list"]);
    }
  });
});
test("the made-up vault is what these tests call", () => expect(statSync(vault).size).toBe(Buffer.byteLength(FAKE_VAULT)));
