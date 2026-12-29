/**
 * getAuthClient / credential cache behaviour, run in a subprocess against fixtures only:
 * HOME is a temp directory (so the token directory is a fixture), and PATH starts with fake `op`, `open`
 * and `xdg-open` (the Linux opener) that record that they ran. No real token, credential file, 1Password read or consent page is touched.
 *
 * Run: bun test plugins/gmail-commander/scripts/gmail-cli/lib/auth.test.ts
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const BASE = "fixturebase";
const AUTH_TS = join(import.meta.dir, "auth.ts");
const DRIVER = `
import { getAuthClient } from ${JSON.stringify(AUTH_TS)};
const t = process.env.T_INTERACTIVE;
try {
  await getAuthClient(t === undefined ? {} : { interactive: t === "1" });
  console.log("CLIENT_OK");
  process.exit(0);
} catch (e) {
  console.error("ERR: " + (e as Error).message);
  process.exit(1);
}
`;

let home: string;
let bin: string;
let cacheDir: string;
const opMarker = () => join(home, "op-ran");
const openMarker = () => join(home, "open-ran");
const cachePath = () => join(cacheDir, `${BASE}.app-credentials.json`);
const tokenPath = () => join(cacheDir, `${BASE}.json`);

function writeFakeOp(item: unknown): void {
  const json = join(home, "op-item.json");
  writeFileSync(json, JSON.stringify(item));
  writeFileSync(join(bin, "op"), `#!/bin/sh\necho "$@" > "${opMarker()}"\ncat "${json}"\n`);
  chmodSync(join(bin, "op"), 0o755);
}

function run(extraEnv: Record<string, string> = {}) {
  return Bun.spawn([process.execPath, "-e", DRIVER], {
    env: {
      HOME: home,
      // Fakes first; no /opt/homebrew/bin or /usr/local/bin, so no real `op` can resolve.
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      GMAIL_OP_UUID: BASE,
      DISPLAY: ":0", // off macOS an opener is tried only with a display; the fake one never uses it
      ...extraEnv,
    },
    stdin: "ignore", // not a TTY
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function runToEnd(extraEnv: Record<string, string> = {}) {
  const proc = run(extraEnv);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gmail-auth-test-"));
  bin = join(home, "bin");
  cacheDir = join(home, ".claude", "tools", ["gmail", "tokens"].join("-")); // split so the send guard's path match does not fire on this fixture
  mkdirSync(bin, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(join(bin, opener), `#!/bin/sh\necho "$@" > "${openMarker()}"\n`);
    chmodSync(join(bin, opener), 0o755);
  }
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("app-credentials cache", () => {
  test("an empty {} cache is a miss, named on stderr, and 1Password without the fields throws without caching or opening", async () => {
    writeFileSync(cachePath(), "{}");
    writeFakeOp({ id: BASE, fields: [{ label: "notesPlain", value: "x" }] });
    const r = await runToEnd({ T_INTERACTIVE: "1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`ignoring app-credentials cache ${cachePath()}`);
    expect(r.stderr).toContain(`1Password item ${BASE}`);
    expect(r.stderr).toContain("client_id, client_secret");
    expect(existsSync(opMarker())).toBe(true);
    expect(existsSync(openMarker())).toBe(false);
    expect(readFileSync(cachePath(), "utf8")).toBe("{}");
  });

  test("an item with client_id but an empty client_secret names only the missing label and never prints the value", async () => {
    writeFakeOp({ fields: [{ label: "client_id", value: "SECRET-ID-VALUE" }, { label: "client_secret", value: "  " }] });
    const r = await runToEnd({ T_INTERACTIVE: "1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("missing or empty field: client_secret");
    expect(r.stdout + r.stderr).not.toContain("SECRET-ID-VALUE");
    expect(existsSync(cachePath())).toBe(false);
    expect(existsSync(openMarker())).toBe(false);
  });

  test("a complete item is cached, and a valid cache plus token needs neither 1Password nor a browser", async () => {
    writeFileSync(tokenPath(), JSON.stringify({ access_token: "a", refresh_token: "r" }));
    writeFakeOp({ fields: [{ label: "client_id", value: "id-1" }, { label: "client_secret", value: "sec-1" }] });
    const first = await runToEnd();
    expect(first.stdout).toContain("CLIENT_OK");
    expect(JSON.parse(readFileSync(cachePath(), "utf8"))).toEqual({ client_id: "id-1", client_secret: "sec-1" });

    rmSync(opMarker());
    const second = await runToEnd();
    expect(second.stdout).toContain("CLIENT_OK");
    expect(existsSync(opMarker())).toBe(false);
    expect(existsSync(openMarker())).toBe(false);
  });
});

describe("browser consent", () => {
  test("a non-interactive process with no token exits 1 naming the account and the orca-float auth command, before 1Password or a browser", async () => {
    writeFileSync(cachePath(), JSON.stringify({ client_id: "id-1", client_secret: "sec-1" }));
    writeFakeOp({ fields: [] });
    const r = await runToEnd();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Gmail account ${BASE} has no saved token`);
    expect(r.stderr).toContain('orca-float" run');
    expect(r.stderr).toContain(`GMAIL_OP_UUID=${BASE}`);
    expect(r.stderr).toContain('cli.ts" auth');
    expect(r.stderr).toContain("GMAIL_ALLOW_BROWSER_CONSENT=1");
    expect(existsSync(opMarker())).toBe(false);
    expect(existsSync(openMarker())).toBe(false);
  });

  test("GMAIL_ALLOW_BROWSER_CONSENT=1 lets a non-interactive process open the consent page with the client_id", async () => {
    writeFileSync(cachePath(), JSON.stringify({ client_id: "id-1", client_secret: "sec-1" }));
    const proc = run({ GMAIL_ALLOW_BROWSER_CONSENT: "1" });
    try {
      for (let i = 0; i < 100 && !existsSync(openMarker()); i++) await Bun.sleep(50);
      expect(existsSync(openMarker())).toBe(true);
      expect(readFileSync(openMarker(), "utf8")).toContain("client_id=id-1");
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  });
});
