// "sign_in_from": the sign-in of an account comes from a scope of the vault for each run, and never lies on the disk.
// The real programs with a made-up vault, a made-up Google and made-up values: no real vault call and no real sign-in.
//
// A program needs a second or more on a busy Mac. So no test starts more than a few of them: what one function decides is
// tested by calling it, and every program shows once that it asks this function.
//
// Run: bun test plugins/gmail-commander/scripts/vault-sign-in.test.ts
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { getTokenPath } from "./gmail-cli/lib/config.ts";
import { vaultOf } from "./gmail-cli/lib/route.ts";
import { useStandardFolder } from "./gmail-cli/lib/standard-folder.ts";
import { assertSafeStart } from "./gmail-cli/lib/start-program.ts";
import { addressIn, sameAddress } from "./gmail-cli/lib/vault-sign-in.ts";
import { startFakeGmail } from "./testing/fake-gmail.ts";

setDefaultTimeout(60_000);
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
  useStandardFolder(undefined);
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
  const [NO, STORM] = ["1", "75"];
  test.each([
    ["it works", [ME, ME, NO, ME, ME, NO], {}, "run run"],
    ["the storm breaker refuses", [STORM, STORM, STORM, STORM, STORM, STORM], { run: 75 }, "run"],
    ["the vault fails", [NO, NO, NO, NO, NO, NO], { run: 3 }, "run run"],
  ] as Array<[string, string[], Record<string, number>, string]>)("who asks again in the same run gets the same answer, a reader of the account too, without another call: %s", async (_name, says, fails, asked) => {
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "visible-address desk@example.com\n");
    routes({ home: ENTRY, bot: { sign_in: "home", reads_visible: ["desk@example.com"], folders: [root] }, stranger: { ...ENTRY, address: "other@example.org" }, second: { ...ENTRY, sign_in_from: "mail-two" } });
    writeFileSync(at("twice.ts"), `import { vaultSignIn } from ${JSON.stringify(join(import.meta.dir, "gmail-cli/lib/vault-sign-in.ts"))};
const ask = (name) => vaultSignIn(name).then((s) => s.address, (e) => String(e.exitCode));
console.log(await ask("home"), await ask("bot"), await ask("stranger"), ...(await Promise.all([ask("home"), ask("bot")])), await ask("second"));
`);
    scopes({ "mail-one": VALUES, "mail-two": {} }, fails);
    const p = Bun.spawn(["bun", "--preload", at("preload.ts"), at("twice.ts")], { cwd: root, env: env(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    expect([(await new Response(p.stdout).text()).trim(), calls()]).toEqual([says.join(" "), asked]);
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
  const UNSAFE = [["BUN_CONFIG_VERBOSE_FETCH", "curl"], ["BUN_CONFIG_VERBOSE_FETCH", "true"], ["GOOGLE_SDK_NODE_LOGGING", "*"], ["BUN_OPTIONS", "--heap-prof"], ["NODE_TLS_REJECT_UNAUTHORIZED", "0"]] as const;
  const ENTRIES = [ENTRY, { route: "google-mcp", mailbox: "personal" }, "direct"];
  // Each program meets every variable and every kind of account; each variable meets every kind of account in some program.
  const MET = Object.entries(SIGN_INS).flatMap(([program, args], i) => UNSAFE.map(([name, value], j) => [program, `${name}=${value}`, name, value, args, ENTRIES[(i + j) % ENTRIES.length]!] as const));
  test("the list of what each program meets is whole", () => {
    const pairs = (of: (m: (typeof MET)[number]) => unknown[]) => new Set(MET.map((m) => JSON.stringify(of(m)))).size;
    const [programs, variables, kinds] = [Object.keys(SIGN_INS).length, UNSAFE.length, ENTRIES.length];
    expect([pairs((m) => [m[0], m[1]]), pairs((m) => [m[0], m[5]]), pairs((m) => [m[1], m[5]])]).toEqual([programs * variables, programs * kinds, variables * kinds]);
  });
  test.each(MET)("%s does not run while a variable shows the sign-in or switches off the check of Google's certificate: %s", async (_program, _set, name, value, args, entry) => {
    routes(args.includes("--token-cmd") ? {} : { home: entry });
    const r = await run(args, { [name]: value });
    expect([entry, r.code, r.stdout, r.stderr.split("\n").filter(Boolean).length, r.stderr.includes(name), calls(), notes("google"), g.requests]).toEqual([entry, 1, "", 1, true, "", [], []]);
    expect(existsSync(at("token-cmd"))).toBe(false);
  });
  test("which values stop a program, and which do not", () => {
    const names = [...new Set(UNSAFE.map(([name]) => name)), "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "DEBUG"];
    const before = names.map((name) => [name, process.env[name]] as const);
    const stops = (name: string, value: string) => {
      for (const n of names) delete process.env[n];
      process.env[name] = value;
      try {
        assertSafeStart();
        return false;
      } catch (e) {
        return (e as Error).message.includes(name);
      }
    };
    try {
      for (const [name, value] of UNSAFE) expect([name, value, stops(name, value)]).toEqual([name, value, true]);
      for (const [name, value] of [["BUN_CONFIG_VERBOSE_FETCH", ""], ["GOOGLE_SDK_NODE_LOGGING", ""], ["BUN_OPTIONS", "--smol"], ["NODE_TLS_REJECT_UNAUTHORIZED", "1"], ["NODE_TLS_REJECT_UNAUTHORIZED", ""], ["NODE_EXTRA_CA_CERTS", "/x.pem"], ["SSL_CERT_FILE", "/x.pem"], ["DEBUG", "*"]] as const) expect([name, value, stops(name, value)]).toEqual([name, value, false]);
    } finally {
      for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  test("a .env file in the folder counts as well, and never reaches the vault", async () => {
    writeFileSync(join(root, ".env"), "BUN_CONFIG_VERBOSE_FETCH=curl\n");
    expect([(await run([CLI, "list"])).code, calls()]).toEqual([1, ""]);
    writeFileSync(join(root, ".env"), "VAULT_DATA_DIR=/nowhere\nVAULT_BROKER_SSH=/nowhere\n");
    expect([(await run([CLI, "read", "a"])).code, calls()]).toEqual([0, "run"]);
    expect(Object.keys(notes("calls")[0].env).filter((k) => /^VAULT_(?:DATA|BROKER)/.test(k))).toEqual([]);
  });
  test.each([["the vault", ENTRY], ["a file", "direct"]] as const)("further certificates, and a check that stays on, stop nothing: sign-in from %s", async (_name, entry) => {
    writeFileSync(join(root, "more.pem"), "");
    routes({ home: entry });
    for (const more of [{ NODE_TLS_REJECT_UNAUTHORIZED: "1" }, { NODE_TLS_REJECT_UNAUTHORIZED: "" }, { NODE_EXTRA_CA_CERTS: join(root, "more.pem"), SSL_CERT_FILE: join(root, "more.pem") }] as Record<string, string>[]) {
      expect([more, (await run([CLI, "read", "a"], more)).code]).toEqual([more, 0]);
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
  const ASKED = Object.entries(PROGRAMS).filter(([name]) => name !== "gmail read");
  /** One test for each program. */
  const stops = (title: string, prepare: () => void, says: string, { code = 1, asked = "run" } = {}) =>
    test.each(ASKED)(`${title}: %s`, async (_program, args) => {
      prepare();
      const r = await run(args);
      const own = r.stderr.split("\n").filter(Boolean);
      expect([r.code, r.stdout, own.length, own[0]?.includes(says), r.all.includes("somebody@"), calls(), g.requests]).toEqual([code, "", 1, true, false, asked, []]);
    });
  stops("a computer without the vault command", () => rmSync(vault), "no vault command", { asked: "" });
  stops("the storm breaker of the vault: its code is passed on", () => scopes({ "mail-one": VALUES }, { run: 75 }), "Do not try again", { code: 75 });
  stops("a scope that is not there, or a vault that fails", () => scopes({}), "mail-one");
  stops("Google refuses the sign-in: the owner has to repeat it", () => google({}), "gmail auth");
  stops("Google cannot be reached: this says nothing about the sign-in", () => google({ [REFRESH]: "down" }), "could not be reached");
  stops("Google has a fault: this says nothing about the sign-in", () => google({ [REFRESH]: { status: 503, body: {} } }), "503");
  stops("the sign-in belongs to another address, which is not named", () => google({ [REFRESH]: token("somebody@example.org") }), "another address");
  stops("the sign-in does not say to which address it belongs", () => google({ [REFRESH]: token(undefined) }), "does not say");
  stops("the ID token is not a valid one", () => google({ [REFRESH]: token(undefined, { id_token: idToken(claims(ME, { aud: "another-client" })) }) }), "does not say");

  const soon = Math.floor(Date.now() / 1000);
  test.each([
    ["another issuer", { iss: "https://accounts.example.com" }],
    ["no issuer", { iss: undefined }],
    ["another client", { aud: "another-client" }],
    ["no client", { aud: undefined }],
    ["two clients", { aud: [ID, "another-client"] }],
    ["over", { exp: soon - 5 }],
    ["no end", { exp: undefined }],
    ["an end that is no number", { exp: "never" }],
    ["not verified", { email_verified: false }],
    ["verified as a word", { email_verified: "true" }],
    ["not said whether verified", { email_verified: undefined }],
    ["no address", { email: undefined }],
  ])("an ID token names no address: %s", (_name, wrong) => {
    expect(addressIn({ id_token: idToken(claims(ME)) }, ID)).toBe(ME);
    expect(addressIn({ id_token: idToken(claims(ME, wrong)) }, ID)).toBeUndefined();
  });
  test("an ID token names no address: nothing inside, or not three parts", () => {
    const parts = idToken(claims(ME)).split(".");
    for (const wrong of [idToken(null), parts.slice(0, 2).join("."), [...parts, "z"].join("."), parts[1], "", undefined, 5]) expect([wrong, addressIn({ id_token: wrong }, ID)]).toEqual([wrong, undefined]);
  });
  test("both ways in which Google writes its name are valid", () => {
    for (const iss of ["https://accounts.google.com", "accounts.google.com"]) expect([iss, addressIn({ id_token: idToken(claims(ME, { iss })) }, ID)]).toEqual([iss, ME]);
  });
  test("only capitals may differ in the address", () => {
    expect(["ME@Example.net", "m.e@example.net", "me@googlemail.com", "somebody@example.org"].map((other) => sameAddress(other, ME))).toEqual([true, false, false, false]);
  });
  test("a program takes the other name of Google, and an address in capitals", async () => {
    google({ [REFRESH]: token(undefined, { id_token: idToken(claims("ME@Example.net", { iss: "accounts.google.com" })) }) });
    expect((await run([CLI, "read", "a"])).code).toBe(0);
  });
  for (const [name, file] of [["the sign-in", signInFile], ["the client", signInFile.replace(/\.json$/, ".app-credentials.json")]] as const) {
    const put = () => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}");
    };
    stops(`a file on the disk with ${name}: it is named`, put, file, { asked: "" });
    test(`a file on the disk with ${name}: it stays where it is`, async () => {
      put();
      expect([(await run([CLI, "list"])).code, readFileSync(file, "utf-8")]).toEqual([1, "{}"]);
    });
  }
});

describe("the setting", () => {
  test("needs a scope and an address, each in its form", () => {
    useStandardFolder(tools);
    expect(vaultOf("home")).toEqual({ scope: "mail-one", address: ME });
    for (const bad of [{ route: "direct", sign_in_from: "mail-one" }, { route: "direct", address: ME }, { ...ENTRY, sign_in_from: "" }, { ...ENTRY, sign_in_from: "--all" }, { ...ENTRY, sign_in_from: "a b" }, { ...ENTRY, sign_in_from: "../x" }, { ...ENTRY, address: "me" }, { ...ENTRY, sign_in_from: 5 }]) {
      routes({ home: bad });
      expect(() => vaultOf("home")).toThrow("sign_in_from");
    }
  });
  test("a program stops at a setting that is not whole", async () => {
    routes({ home: { route: "direct", sign_in_from: "mail-one" } });
    expect([(await run([CLI, "list"])).code, calls()]).toEqual([1, ""]);
  });
  test("counts only in the standard file, under its own name", async () => {
    const more = join(root, "more.json");
    writeFileSync(more, JSON.stringify({ home: { ...ENTRY, sign_in_from: "mail-two" } }));
    for (const o of [{ home: ENTRY }, {}]) {
      routes(o);
      expect((await run([CLI, "list"], { GMAIL_ROUTES_FILE: more })).code).toBe(1);
    }
    routes({ home: ENTRY });
    expect((await run([CLI, "list"], { GMAIL_OP_UUID: "HOME" })).code).toBe(1);
    expect(calls()).toBe("");
  });
  test("a second file without it changes nothing about the sign-in", async () => {
    const more = join(root, "more.json");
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
  const auth = async (more: Record<string, string> = {}, answer = "code=the-code", flags: string[] = []) => {
    let screen = "";
    const p = Bun.spawn(command([CLI, "auth", ...flags]), { cwd: root, env: env(more), terminal: { cols: 200, rows: 50, data: (_t, data) => void (screen += Buffer.from(data).toString("utf-8")) } });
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
  const READ = "https://www.googleapis.com/auth/gmail.readonly";
  const COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
  const ADDRESS = "openid https://www.googleapis.com/auth/userinfo.email";
  test("--read-only asks for reading alone, stores that and proves it", async () => {
    scopes({ "mail-one": {} });
    google({ "the-code": token(ME, { refresh_token: NEW, scope: `${READ} ${ADDRESS}` }), [NEW]: token(ME, { scope: `${ADDRESS} ${READ}` }) });
    const r = await auth(withClient(), undefined, ["--read-only"]);
    expect([r.code, r.screen.includes(`is ${ME}`), calls()]).toEqual([0, true, "list set run"]);
    expect(r.page!.searchParams.get("scope")!.split(" ").toSorted()).toEqual(["email", READ, "openid"].toSorted());
    expect([r.page!.searchParams.has("include_granted_scopes"), r.page!.searchParams.get("prompt")]).toEqual([false, "consent"]);
    expect(stored().GMAIL_OAUTH_REFRESH_TOKEN).toBe(NEW);
  });
  test("--read-only stores nothing when Google gives more", async () => {
    scopes({ "mail-one": {} });
    google({ "the-code": token(ME, { refresh_token: NEW, scope: `${READ} ${COMPOSE} ${ADDRESS}` }) });
    const r = await auth(withClient(), undefined, ["--read-only"]);
    expect([r.code, r.screen.includes(COMPOSE), r.screen.includes("Nothing was stored"), calls(), stored()]).toEqual([1, true, true, "list", {}]);
  });
  test("--read-only leaves a stored sign-in that may do more, and opens nothing", async () => {
    google({ [REFRESH]: token(ME, { scope: `${READ} ${COMPOSE}` }) });
    const r = await auth({}, undefined, ["--read-only"]);
    expect([r.code, r.page, r.screen.includes("left as it is"), calls(), stored()]).toEqual([1, undefined, true, "list run", VALUES]);
  });
  test("--show-permissions prints what Google names, without a terminal and with one question to the vault", async () => {
    google({ [REFRESH]: token(ME, { scope: `${READ} ${ADDRESS}` }) });
    const r = await run([CLI, "auth", "--show-permissions", "--json"]);
    expect([r.code, JSON.parse(r.stdout), calls(), g.requests]).toEqual([0, { permissions: [READ, ...ADDRESS.split(" ")], reads_only: true }, "run", []]);
  });
  test.each([["the CLI", [CLI, "draft", "--to", "you@example.com", "--subject", "s", "--body", "b"]], ["the builder", ["gmail-draft.ts", "--account", "home", "--body", join(root, "body.md"), "--from", ME, "--to", "you@example.com", "--subject", "s"]]] as Array<[string, string[]]>)("with a sign-in that only reads, %s makes no draft and asks Gmail nothing", async (_name, args) => {
    google({ [REFRESH]: token(ME, { scope: `${READ} ${ADDRESS}` }) });
    const r = await run(args);
    expect([r.code, r.stderr.trim(), g.requests]).toEqual([1, "This sign-in only reads mail, so it cannot make, change or delete a draft.", []]);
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
  test("it stops before Google is opened: no scope", async () => {
    scopes({ "mail-two": {} });
    const r = await auth(withClient());
    expect([r.code, r.page, r.screen.includes("vault new-scope mail-one"), calls(), notes("google")]).toEqual([1, undefined, true, "list", []]);
  });
  test("it stops before Google is opened: no client", async () => {
    scopes({ "mail-one": {} });
    const r = await auth();
    expect([r.code, r.page, r.screen.includes("GMAIL_OAUTH_CLIENT_FILE"), notes("google")]).toEqual([1, undefined, true, []]);
  });
  test.each([["", {}], [", also with the variable that lets others open the page", { GMAIL_ALLOW_BROWSER_CONSENT: "1" }]] as Array<[string, Record<string, string>]>)("it stops before Google is opened: no terminal%s", async (_name, more) => {
    scopes({ "mail-one": {} });
    const r = await run([CLI, "auth"], { ...withClient(), ...more });
    expect([r.code, r.stderr.includes("terminal"), existsSync(at("opened")), calls(), notes("google")]).toEqual([1, true, false, "", []]);
  });
  test("it stops before Google is opened: a file on the disk", async () => {
    mkdirSync(dirname(signInFile), { recursive: true });
    writeFileSync(signInFile, "{}");
    const r = await auth(withClient());
    expect([r.code, r.page, r.screen.includes(signInFile), calls(), notes("google")]).toEqual([1, undefined, true, "", []]);
  });
  test("it stops before Google is opened: a reader", async () => {
    writeFileSync(join(tools, "gmail-private-addresses.txt"), "visible-address desk@example.com\n");
    routes({ home: ENTRY, bot: { sign_in: "home", reads_visible: ["desk@example.com"], folders: [root] } });
    const r = await auth(withClient({ GMAIL_OP_UUID: "bot" }));
    expect([r.code, r.page, r.screen.includes("is a reader"), calls(), notes("google")]).toEqual([1, undefined, true, "", []]);
  });
  test("another address is not stored, and the old sign-in stays", async () => {
    scopes({ "mail-one": { ...VALUES } });
    google({ "the-code": token("somebody@example.org", { refresh_token: NEW }) });
    const r = await auth();
    expect([r.code, r.screen.includes("somebody@example.org"), calls(), stored().GMAIL_OAUTH_REFRESH_TOKEN]).toEqual([1, true, "list run", REFRESH]);
  });
  test.each([["before it has stored", { set: 1 }], ["after it has stored", { after: 1 }]] as Array<[string, Record<string, number>]>)("a storing that fails is not called undone, and nothing is asked again: %s", async (_name, fails) => {
    scopes({ "mail-one": {} }, fails);
    google({ "the-code": token(ME, { refresh_token: NEW }), [NEW]: token(ME) });
    const r = await auth(withClient());
    expect([r.code, r.screen.includes("not certain whether"), r.screen.includes("nothing was stored"), r.screen.includes("GMAIL_OP_UUID=home gmail list -n 1"), calls()]).toEqual([1, true, false, true, "list set"]);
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
  test.each([["the person says no", "error=access_denied"], ["the answer has no lasting sign-in", "code=the-code"]])("%s: nothing is stored", async (_name, answer) => {
    google({ "the-code": token(ME) });
    scopes({ "mail-one": {} });
    const r = await auth(withClient(), answer);
    expect([r.code, calls()]).toEqual([1, "list"]);
  });
});
test("the made-up vault is what these tests call", () => expect(statSync(vault).size).toBe(Buffer.byteLength(FAKE_VAULT)));
