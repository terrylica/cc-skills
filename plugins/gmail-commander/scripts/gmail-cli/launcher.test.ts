/**
 * The documented entry point `scripts/gmail-cli/gmail` must work in a FRESH plugin install, where the
 * gitignored compiled binary does not exist (incident 2026-12-07: after the 35.7.2 update every caller of
 * "$(cc-plugin-root gmail-commander)/scripts/gmail-cli/gmail" failed until the binary was rebuilt by hand).
 *
 * Each test copies exactly the git-TRACKED files of scripts/gmail-cli/ into a temp tree laid out like a
 * versioned install (…/plugins/cache/cc-skills/gmail-commander/<version>/scripts/gmail-cli/), so nothing
 * built in this checkout can leak in. HOME is a temp directory and PATH starts with fake `op` and `open`
 * that record that they ran: no real token, 1Password read or consent page is touched.
 *
 * Run: bun test plugins/gmail-commander/scripts/gmail-cli/launcher.test.ts
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

const SRC = import.meta.dir;
const TRACKED = Bun.spawnSync(["git", "ls-files", "-z", "--", "."], { cwd: SRC })
  .stdout.toString()
  .split("\0")
  .filter(Boolean);

let root: string;
let home: string;
let bin: string;
let cli: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gmail-launcher-test-"));
  home = join(root, "home");
  bin = join(root, "bin");
  cli = join(home, ".claude", "plugins", "cache", "cc-skills", "gmail-commander", "99.0.0", "scripts", "gmail-cli");
  mkdirSync(bin, { recursive: true });
  for (const rel of TRACKED) {
    const to = join(cli, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(SRC, rel), to);
    chmodSync(to, statSync(join(SRC, rel)).mode); // the install keeps git's mode bits
  }
  for (const name of ["op", "open", "xdg-open"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" > "${join(root, `${name}-ran`)}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(entry: string, args: string[], extraEnv: Record<string, string> = {}) {
  const r = Bun.spawnSync([entry, ...args], {
    env: {
      HOME: home,
      // Fakes first; bun's own directory so the launcher can fall back to `bun cli.ts`; no /opt/homebrew/bin.
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      GMAIL_OP_UUID: "fixturebase",
      GMAIL_LAUNCHER_TRACE: "1",
      ...extraEnv,
    },
    stdin: "ignore", // not a TTY, so the CLI must refuse consent rather than open a page
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

describe("fresh install: no compiled binary", () => {
  test("the launcher is tracked, executable, and the binary is not part of the install", () => {
    expect(TRACKED).toContain("gmail");
    expect(TRACKED).not.toContain("gmail-bin");
    expect(statSync(join(cli, "gmail")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(cli, "gmail-bin"))).toBe(false);
  });

  test("gmail --help runs from source", () => {
    const r = run(join(cli, "gmail"), ["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("EXAMPLES:");
    expect(r.stderr).toContain(`gmail launcher: source`);
    expect(r.stderr).toContain(join(cli, "cli.ts"));
  });

  test("gmail list loads the whole client and stops at the no-token check, touching no 1Password or browser", () => {
    const r = run(join(cli, "gmail"), ["list", "-n", "1"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("has no saved token and needs browser consent");
    expect(r.stderr).not.toContain("Cannot find");
    for (const name of ["op", "open", "xdg-open"]) expect(existsSync(join(root, `${name}-ran`))).toBe(false);
  });

  test("works through a symlink (e.g. ~/.local/bin/gmail)", () => {
    const link = join(bin, "gmail");
    symlinkSync(join(cli, "gmail"), link);
    const r = run(link, ["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("EXAMPLES:");
  });

  test("no bun anywhere: exits 127 with the fix, not a shell error", () => {
    const r = run(join(cli, "gmail"), ["--help"], { PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, "empty-home") });
    expect(r.code).toBe(127);
    expect(r.stderr).toContain("no bun on PATH");
    expect(r.stderr).toContain("bun run build");
  });
});

/** A stand-in gmail-bin, newer than every source file. Reads the per-test `cli` directory. */
function fakeBinary(): string {
  const p = join(cli, "gmail-bin");
  writeFileSync(p, `#!/bin/sh\necho "COMPILED $*"\n`);
  chmodSync(p, 0o755);
  const future = new Date(Date.now() + 60_000);
  utimesSync(p, future, future);
  return p;
}

describe("with a compiled binary", () => {
  test("a current gmail-bin is preferred and receives the arguments unchanged", () => {
    fakeBinary();
    const r = run(join(cli, "gmail"), ["list", "-n", "3", "--json"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("COMPILED list -n 3 --json");
    expect(r.stderr).toContain("gmail launcher: binary");
  });

  test("a gmail-bin older than the sources is skipped in favour of the current code", () => {
    const p = fakeBinary();
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(p, past, past);
    const r = run(join(cli, "gmail"), ["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("COMPILED");
    expect(r.stdout).toContain("EXAMPLES:");
    expect(r.stderr).toContain("binary older than");
  });

  test("the binary's exit code is passed through", () => {
    const p = join(cli, "gmail-bin");
    writeFileSync(p, `#!/bin/sh\nexit 7\n`);
    chmodSync(p, 0o755);
    const future = new Date(Date.now() + 60_000);
    utimesSync(p, future, future);
    expect(run(join(cli, "gmail"), ["list"]).code).toBe(7);
  });
});
