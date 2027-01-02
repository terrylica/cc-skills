// The one raw draft call that gmail-draft-guard.sh lets through, in both directions. Nothing here calls a socket or a mailbox.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvedSockets, isApprovedDraftCall } from "./lib/draft-sockets.ts";

setDefaultTimeout(60_000); // some tests here start programs, and this computer can be busy

const SOCKET = "/run/example-drafts.sock";
const DRAFTS = "http://localhost/gmail/v1/users/me/drafts";
const GOOGLE = "https://gmail.googleapis.com/gmail/v1/users/me/drafts";
const JSON_HEADER = '-H "Content-Type: application/json"';
const GOOD = `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} --json @draft.json`;

const ALLOWED: Record<string, string> = {
  "create, --json": GOOD,
  "create, -d with the header": `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} ${JSON_HEADER} -d @draft.json`,
  "create, --data-binary with the header": `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} ${JSON_HEADER} --data-binary @draft.json`,
  "change, --json": `curl --unix-socket ${SOCKET} -X PUT ${DRAFTS}/r-12_aB --json @draft.json`,
  "change, -d with the header": `curl --unix-socket ${SOCKET} -X PUT ${DRAFTS}/r1 ${JSON_HEADER} -d @draft.json`,
  "change, --data-binary with the header": `curl --unix-socket ${SOCKET} -X PUT ${DRAFTS}/r1 ${JSON_HEADER} --data-binary @draft.json`,
  "-s": `curl -s --unix-socket ${SOCKET} -X POST ${DRAFTS} --json @draft.json`,
  "-sS": `curl -sS --unix-socket ${SOCKET} -X POST ${DRAFTS} --json @draft.json`,
  "another order": `curl ${DRAFTS} --json @/tmp/work/draft.json -X POST -s --unix-socket ${SOCKET}`,
  "single quotes": `curl --unix-socket '${SOCKET}' -X 'POST' '${DRAFTS}' -H 'Content-Type: application/json' -d '@my draft.json'`,
  "double quotes": `curl "--unix-socket" "${SOCKET}" "-X" "POST" "${DRAFTS}" "--json" "@draft.json"`,
  "more than one space": `  curl   --unix-socket ${SOCKET}  -X POST ${DRAFTS} --json @draft.json  `,
};

const REFUSED: Record<string, string> = {
  // the socket
  "a socket that is not on the list": GOOD.replace(SOCKET, "/run/other.sock"),
  "near miss: longer": GOOD.replace(SOCKET, `${SOCKET}2`),
  "near miss: shorter": GOOD.replace(SOCKET, SOCKET.slice(0, -1)),
  "near miss: two slashes": GOOD.replace(SOCKET, "/run//example-drafts.sock"),
  "near miss: through a parent folder": GOOD.replace(SOCKET, "/run/x/../example-drafts.sock"),
  "near miss: capitals": GOOD.replace(SOCKET, "/run/Example-drafts.sock"),
  "near miss: relative": GOOD.replace(SOCKET, SOCKET.slice(1)),
  "near miss: a space in the quotes": GOOD.replace(SOCKET, `'${SOCKET} '`),
  "no socket": `curl -X POST ${DRAFTS} --json @draft.json`,
  "an abstract socket": GOOD.replace("--unix-socket", "--abstract-unix-socket"),
  "--unix-socket=": GOOD.replace("--unix-socket ", "--unix-socket="),
  // something around it
  "a second command after ;": `${GOOD}; true`,
  "a second command after ; without a space": `${GOOD};true`,
  "a second command after &&": `${GOOD} && true`,
  "a second command after ||": `${GOOD} || true`,
  "in the background": `${GOOD} &`,
  "a command before it": `cd /tmp && ${GOOD}`,
  "a pipe": `${GOOD} | cat`,
  "a pipe into it": `cat draft.json | ${GOOD}`,
  "output into a file": `${GOOD} > out.json`,
  "input from a file": `${GOOD} < draft.json`,
  "a variable": GOOD.replace("@draft.json", "@$FILE"),
  "a variable in double quotes": GOOD.replace("@draft.json", '"@$FILE"'),
  "a variable in braces": GOOD.replace(SOCKET, ["$", "{SOCKET}"].join("")),
  "a substitution": GOOD.replace("@draft.json", "@$(ls)"),
  "a substitution in double quotes": GOOD.replace("@draft.json", '"@$(ls)"'),
  "a substitution with backticks": GOOD.replace("@draft.json", "@`ls`"),
  "a process substitution": GOOD.replace("@draft.json", "@<(ls)"),
  "a glob *": GOOD.replace("draft.json", "*.json"),
  "a glob ?": GOOD.replace("draft.json", "draft?json"),
  "a glob [": GOOD.replace("draft.json", "[d]raft.json"),
  "braces": GOOD.replace("draft.json", "{a,b}.json"),
  "a home folder": GOOD.replace("@draft.json", "~/draft.json"),
  "a backslash": GOOD.replace("draft.json", "my\\ draft.json"),
  "a continued line": GOOD.replace(" -X", " \\\n-X"),
  "a line break": GOOD.replace(" -X", "\n-X"),
  "a line break at the end": `${GOOD}\n`,
  "a line break and a command": `${GOOD}\ntrue`,
  "a carriage return": `${GOOD}\r`,
  "a tab": GOOD.replace(" -X", "\t-X"),
  "a comment": `${GOOD} # create`,
  "parentheses": `(${GOOD})`,
  "a group": `{ ${GOOD}; }`,
  "a here-document": `${GOOD} <<E\nx\nE`,
  "a quote in the middle of a word": GOOD.replace("@draft.json", "@'draft.json'"),
  "a quote that is not closed": GOOD.replace("@draft.json", "'@draft.json"),
  "a quote of the other kind inside": GOOD.replace("@draft.json", `"@it's.json"`),
  "$'...'": GOOD.replace("POST", () => "$'POST'"),
  "an assignment in front": `HTTPS_PROXY=http://localhost:1 ${GOOD}`,
  "env in front": `env ${GOOD}`,
  "sudo in front": `sudo ${GOOD}`,
  "timeout in front": `timeout 5 ${GOOD}`,
  "command in front": `command ${GOOD}`,
  "bash -c": `bash -c '${GOOD}'`,
  "curl by its path": GOOD.replace("curl", "/usr/bin/curl"),
  "curl from here": GOOD.replace("curl", "./curl"),
  "another program": GOOD.replace("curl", "wget"),
  // options
  "-K": `${GOOD} -K curl.txt`,
  "--config": `${GOOD} --config curl.txt`,
  "--next": `${GOOD} --next`,
  "-:": `${GOOD} -:`,
  "-x": `${GOOD} -x http://localhost:1`,
  "--proxy": `${GOOD} --proxy http://localhost:1`,
  "-L": `${GOOD} -L`,
  "--connect-to": `${GOOD} --connect-to localhost:80:example.com:80`,
  "--resolve": `${GOOD} --resolve localhost:80:127.0.0.1`,
  "-o": `${GOOD} -o out.json`,
  "--url": `${GOOD} --url ${DRAFTS}`,
  "-T": `${GOOD} -T draft.json`,
  "-G": `${GOOD} -G`,
  "-v": `${GOOD} -v`,
  "-S alone": `${GOOD} -S`,
  "-sSL": `${GOOD} -sSL`,
  "-XPOST in one word": GOOD.replace("-X POST", "-XPOST"),
  "--request": GOOD.replace("-X", "--request"),
  "-s twice": `${GOOD} -s -s`,
  "-s and -sS": `${GOOD} -s -sS`,
  "the socket twice": `${GOOD} --unix-socket ${SOCKET}`,
  "a second socket": `${GOOD} --unix-socket /run/other.sock`,
  "the method twice": `${GOOD} -X POST`,
  "a second body": `${GOOD} -d @other.json`,
  "the same body option twice": `${GOOD} --json @other.json`,
  "-d and --data-binary": `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} ${JSON_HEADER} -d @a.json --data-binary @b.json`,
  "a word without a value at the end": `${GOOD} -H`,
  // the method and the address
  "no method": GOOD.replace(" -X POST", ""),
  "DELETE": GOOD.replace("-X POST", "-X DELETE").replace(DRAFTS, `${DRAFTS}/r1`),
  "DELETE without a body": `curl --unix-socket ${SOCKET} -X DELETE ${DRAFTS}/r1`,
  "PATCH": GOOD.replace("-X POST", "-X PATCH").replace(DRAFTS, `${DRAFTS}/r1`),
  "small letters": GOOD.replace("POST", "post"),
  "POST to one draft": GOOD.replace(DRAFTS, `${DRAFTS}/r1`),
  "PUT without a draft": GOOD.replace("POST", "PUT"),
  "PUT with an empty id": GOOD.replace("POST", "PUT").replace(DRAFTS, `${DRAFTS}/`),
  "POST to /send": GOOD.replace(DRAFTS, `${DRAFTS}/send`),
  "PUT to /send": GOOD.replace("POST", "PUT").replace(DRAFTS, `${DRAFTS}/send`),
  "/send behind an id": GOOD.replace("POST", "PUT").replace(DRAFTS, `${DRAFTS}/r1/send`),
  "a slash at the end": GOOD.replace(DRAFTS, `${DRAFTS}/`),
  "a query": GOOD.replace(DRAFTS, `'${DRAFTS}?alt=json'`),
  "a fragment": GOOD.replace(DRAFTS, `'${DRAFTS}#x'`),
  "a coded character": GOOD.replace("POST", "PUT").replace(DRAFTS, `${DRAFTS}/%73end`),
  "a parent folder": GOOD.replace("POST", "PUT").replace(DRAFTS, `${DRAFTS}/..`),
  "messages": GOOD.replace("me/drafts", "me/messages"),
  "another mailbox": GOOD.replace("users/me", "users/ann@example.com"),
  "https": GOOD.replace("http:", "https:"),
  "a port": GOOD.replace("localhost/", "localhost:80/"),
  "another host": GOOD.replace("localhost/", "localhost.example.com/"),
  "a name in front of the host": GOOD.replace("localhost/", "x@localhost/"),
  "Gmail itself": GOOD.replace(DRAFTS, GOOGLE),
  "a second address": `${GOOD} ${DRAFTS}`,
  "Gmail as the second address": `${GOOD} ${GOOGLE}`,
  "no address": GOOD.replace(` ${DRAFTS}`, ""),
  // the body and the header
  "no body": GOOD.replace(" --json @draft.json", ""),
  "standard input": GOOD.replace("@draft.json", "@-"),
  "standard input by its path": GOOD.replace("@draft.json", "@/dev/stdin"),
  "standard input below /proc": GOOD.replace("@draft.json", "@/proc/self/fd/0"),
  "a body in the command": GOOD.replace("@draft.json", "draft"),
  "@ without a file": GOOD.replace("@draft.json", "@"),
  "-d without the header": GOOD.replace("--json", "-d"),
  "--data-binary without the header": GOOD.replace("--json", "--data-binary"),
  "--data": GOOD.replace("--json", `${JSON_HEADER} --data`),
  "--data-raw": GOOD.replace("--json", `${JSON_HEADER} --data-raw`),
  "--json with a header": `${GOOD} ${JSON_HEADER}`,
  "another header": `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} -H "Content-Type: text/plain" -d @draft.json`,
  "a second header": `curl --unix-socket ${SOCKET} -X POST ${DRAFTS} ${JSON_HEADER} -H "X-A: b" -d @draft.json`,
  // mixed with another call
  "a second call, to Gmail itself": `${GOOD}; curl -X POST ${GOOGLE} -d @draft.json`,
  "a first call, to Gmail itself": `curl -X POST ${GOOGLE} -d @draft.json && ${GOOD}`,
  "a second call, to another socket": `${GOOD} && ${GOOD.replace(SOCKET, "/run/other.sock")}`,
  "two good calls": `${GOOD}; ${GOOD}`,
};

describe("the form of the call", () => {
  for (const [name, command] of Object.entries(ALLOWED)) test(`allowed: ${name}`, () => expect(isApprovedDraftCall(command, [SOCKET])).toBe(true));
  for (const [name, command] of Object.entries(REFUSED)) test(`refused: ${name}`, () => expect(isApprovedDraftCall(command, [SOCKET])).toBe(false));
  test("refused: every allowed form when nothing is on the list", () => {
    expect(Object.values(ALLOWED).filter((c) => isApprovedDraftCall(c, []))).toEqual([]);
  });
});

const dir = mkdtempSync(join(tmpdir(), "draft-sockets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const me = process.getuid!();
let count = 0;
/** A list in a folder of its own, with the rights that it should have unless the test says otherwise. */
function listWith(text: string, { file = 0o644, folder = 0o755 } = {}): string {
  const home = join(dir, String(count++));
  mkdirSync(home);
  const path = join(home, "draft-sockets.txt");
  writeFileSync(path, text);
  chmodSync(path, file); // after writing, because the umask takes rights away
  chmodSync(home, folder);
  return path;
}

describe("the list", () => {
  test("one path per line; blank lines and lines that begin with # are ignored", () => {
    expect(approvedSockets(listWith(`# the helper\n\n${SOCKET}\n  \n/run/second.sock`), me)).toEqual([SOCKET, "/run/second.sock"]);
  });
  test("no list, and no folder", () => {
    expect(approvedSockets(join(dir, "nothing.txt"), me)).toEqual([]);
    expect(approvedSockets(join(dir, "nowhere", "nothing.txt"), me)).toEqual([]);
  });
  test("another owner", () => expect(approvedSockets(listWith(SOCKET), me + 1)).toEqual([]));
  for (const mode of [0o664, 0o646, 0o666]) {
    test(`a file with the rights ${mode.toString(8)}`, () => expect(approvedSockets(listWith(SOCKET, { file: mode }), me)).toEqual([]));
  }
  for (const mode of [0o775, 0o757, 0o1777]) {
    test(`a folder with the rights ${mode.toString(8)}`, () => expect(approvedSockets(listWith(SOCKET, { folder: mode }), me)).toEqual([]));
  }
  test("a link, and a list in a folder that is a link", () => {
    const real = listWith(SOCKET);
    const link = join(real, "..", "link.txt");
    symlinkSync(real, link);
    expect(approvedSockets(link, me)).toEqual([]);
    const folder = join(dir, "linked");
    symlinkSync(join(real, ".."), folder);
    expect(approvedSockets(join(folder, "draft-sockets.txt"), me)).toEqual([]);
    expect(approvedSockets(real, me)).toEqual([SOCKET]);
  });
  test("a folder and a pipe in its place", () => {
    const path = listWith(SOCKET);
    rmSync(path);
    mkdirSync(path);
    expect(approvedSockets(path, me)).toEqual([]);
    rmSync(path, { recursive: true });
    expect(Bun.spawnSync(["mkfifo", "-m", "644", path]).exitCode).toBe(0);
    expect(approvedSockets(path, me)).toEqual([]);
  });
  test("64 KB are read, one byte more is not", () => {
    const full = `${SOCKET}\n#`.padEnd(64 * 1024, "x");
    expect(approvedSockets(listWith(full), me)).toEqual([SOCKET]);
    expect(approvedSockets(listWith(`${full}x`), me)).toEqual([]);
  });
  for (const [name, line] of Object.entries({
    "a relative path": "run/x.sock",
    "a space at the end": "/run/x.sock ",
    "a space in front": " /run/x.sock",
    "a comment behind a path": "/run/x.sock # mine",
    "two paths": "/run/x.sock /run/y.sock",
    "a pattern": "/run/*.sock",
    "a Windows line end": "/run/x.sock\r",
    "a bare slash": "/",
  })) {
    test(`a line that is not understood closes the whole list: ${name}`, () => expect(approvedSockets(listWith(`${SOCKET}\n${line}\n`), me)).toEqual([]));
  }
});

const GUARD = join(import.meta.dir, "gmail-draft-guard.sh");
const answer = (guard: string, command: string, more: { cwd?: string; env?: Record<string, string> } = {}) =>
  Bun.spawnSync(["bash", guard], { cwd: more.cwd, env: { ...process.env, ...more.env }, stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command } })) }).exitCode;

/** A copy of the guard whose two constants name a list of this test. */
function guardWith(list: string): string {
  const home = mkdtempSync(join(dir, "guard-"));
  mkdirSync(join(home, "lib"));
  copyFileSync(GUARD, join(home, "guard.sh"));
  const source = readFileSync(join(import.meta.dir, "lib", "draft-sockets.ts"), "utf8");
  const moved = source.replace('const LIST = "/etc/gmail-commander/draft-sockets.txt";', `const LIST = ${JSON.stringify(list)};`).replace("const OWNER = 0;", `const OWNER = ${me};`);
  expect(moved).toContain(`const LIST = ${JSON.stringify(list)};`);
  expect(moved).toContain(`const OWNER = ${me};`);
  writeFileSync(join(home, "lib", "draft-sockets.ts"), moved);
  return join(home, "guard.sh");
}

describe("the guard itself", () => {
  test("with a list: the fixed form passes, everything else is refused as before", () => {
    const guard = guardWith(listWith(SOCKET));
    expect([ALLOWED["create, --json"]!, ALLOWED["single quotes"]!, ALLOWED["change, -d with the header"]!].map((c) => answer(guard, c))).toEqual([0, 0, 0]);
    const no = ["a socket that is not on the list", "a second call, to Gmail itself", "a second call, to another socket", "a line break at the end", "PUT to /send", "DELETE"];
    expect(no.map((name) => [name, answer(guard, REFUSED[name]!)])).toEqual(no.map((name) => [name, 2]));
    expect(answer(guard, `curl -X POST ${GOOGLE} -d @draft.json`)).toBe(2);
    expect(answer(guard, `curl -s ${GOOGLE}/r1`)).toBe(0);
  });

  test("with a list that does not count: refused", () => {
    expect(answer(guardWith(listWith(SOCKET, { file: 0o666 })), GOOD)).toBe(2);
    expect(answer(guardWith(join(dir, "nothing.txt")), GOOD)).toBe(2);
  });

  test("a bunfig.toml in the folder of the agent changes nothing", () => {
    const cwd = mkdtempSync(join(dir, "agent-"));
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./yes.ts"]\n');
    writeFileSync(join(cwd, "yes.ts"), "process.exit(0);\n");
    expect(answer(guardWith(join(dir, "nothing.txt")), GOOD, { cwd })).toBe(2);
  });

  test("the sender guard stands above the list: confirm-drafts refuses the call, no-sending alone does not", () => {
    const home = mkdtempSync(join(dir, "home-"));
    mkdirSync(join(home, ".claude/tools"), { recursive: true });
    const sender = (rules?: string) => {
      if (rules) writeFileSync(join(home, ".claude/tools/mail-sender-rules.txt"), rules);
      const call = new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command: GOOD } }));
      return Bun.spawnSync(["bun", join(import.meta.dir, "mail-sender-guard.ts"), "--program", "claude"], { cwd: home, env: { HOME: home, PATH: process.env.PATH ?? "" }, stdin: call }).exitCode;
    };
    expect([sender(), sender("no-sending\n"), sender("confirm-drafts\n"), sender("no-sending\nconfirm-drafts\n")]).toEqual([0, 0, 2, 2]);
  });

  test("the path and the owner are fixed, and nothing from outside is read", () => {
    const source = readFileSync(join(import.meta.dir, "lib", "draft-sockets.ts"), "utf8");
    expect(source).not.toMatch(/\benv\b|argv/);
  });
});
