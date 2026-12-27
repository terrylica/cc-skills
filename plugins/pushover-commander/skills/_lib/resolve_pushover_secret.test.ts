// Tests for resolve_pushover_secret.sh's self-custody leg: `vault get` is asked only for a path the
// scope holds, judged from `vault list` (names only, no decrypt). Every external command is a stub on
// PATH (vault, security, op), so nothing here touches a real vault, Keychain or 1Password.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIB = join(import.meta.dir, "resolve_pushover_secret.sh");
const root = mkdtempSync(join(tmpdir(), "resolve-pushover-secret-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const lines = (p: string) => readFileSync(p, "utf8").split("\n").filter(Boolean);

/**
 * One isolated run. `listing` is what the stub `vault list` prints (null = it exits 1); `vaultValues`
 * and `keychain` map a path or Keychain account to the value the stub returns. Returns the resolver's
 * exit code, stdout, stderr and every call each stub saw.
 */
function resolve(
  field: string,
  opts: {
    listing: string | null;
    vaultValues?: Record<string, string>;
    keychain?: Record<string, string>;
    env?: Record<string, string>;
    noVault?: boolean;
  },
): { code: number; out: string; err: string; vaultCalls: string[]; securityCalls: string[] } {
  const dir = join(root, `run-${++n}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const vaultLog = join(dir, "vault.log");
  const securityLog = join(dir, "security.log");
  writeFileSync(vaultLog, "");
  writeFileSync(securityLog, "");
  const values = join(dir, "vault-values");
  writeFileSync(values, Object.entries(opts.vaultValues ?? {}).map(([k, v]) => `${k}\t${v}`).join("\n") + "\n");
  const kc = join(dir, "keychain-values");
  writeFileSync(kc, Object.entries(opts.keychain ?? {}).map(([k, v]) => `${k}\t${v}`).join("\n") + "\n");
  const listingFile = join(dir, "listing");
  writeFileSync(listingFile, opts.listing ?? "");

  if (!opts.noVault) {
    writeFileSync(
      join(bin, "vault"),
      `#!/bin/bash
printf '%s\\n' "$*" >> '${vaultLog}'
case "$1" in
  list) ${opts.listing === null ? "exit 1" : `cat '${listingFile}'`} ;;
  get)  v="$(awk -F '\\t' -v k="$3" '$1 == k { print $2 }' '${values}')"
        [ -n "$v" ] || { echo "decrypt failed" >&2; exit 1; }
        printf '%s\\n' "$v" ;;
  *) exit 2 ;;
esac
`,
    );
    chmodSync(join(bin, "vault"), 0o755);
  }
  // security find-generic-password -s SVC -a ACCOUNT -w
  writeFileSync(
    join(bin, "security"),
    `#!/bin/bash
printf '%s\\n' "$*" >> '${securityLog}'
acct=""; while [ $# -gt 0 ]; do [ "$1" = "-a" ] && acct="$2"; shift; done
v="$(awk -F '\\t' -v k="$acct" '$1 == k { print $2 }' '${kc}')"
[ -n "$v" ] || exit 44
printf '%s' "$v"
`,
  );
  chmodSync(join(bin, "security"), 0o755);
  writeFileSync(join(bin, "op"), "#!/bin/bash\necho 'op must not run in these tests' >&2\nexit 9\n");
  chmodSync(join(bin, "op"), 0o755);

  const config = join(dir, "private.env");
  writeFileSync(config, ""); // an empty private config: the env below decides everything
  const proc = Bun.spawnSync(["/bin/bash", LIB, field], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      PUSHOVER_COMMANDER_PRIVATE_CONFIG: config,
      PUSHOVER_VAULT_SCOPE: "po-everyday",
      ...opts.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
    vaultCalls: lines(vaultLog),
    securityCalls: lines(securityLog),
  };
}

// The shape `vault list` prints: a "[scope]  purpose" header, then "  dot.path" lines.
const LISTING = [
  "",
  "[other-scope]  something else",
  "  api_token_test",
  "  device",
  "",
  "[po-everyday]  user key only",
  "  user_key",
  "",
  "[po-login]  dashboard login",
  "  username",
  "  password",
  "",
].join("\n");

describe("resolve_pushover_secret.sh: vault leg asks only for paths the scope holds", () => {
  test("a path the scope lacks is never asked of the vault; the Keychain answers", () => {
    const r = resolve("api_token_test", { listing: LISTING, keychain: { api_token_test: "kc-token" } });
    expect(r).toMatchObject({ code: 0, out: "kc-token" });
    // Another scope's api_token_test must not count: only the one `list`, no `get`.
    expect(r.vaultCalls).toEqual(["list"]);
    expect(r.securityCalls).toHaveLength(1);
  });

  test("a path the scope holds is read from the vault, and the Keychain is not consulted", () => {
    const r = resolve("user_key", { listing: LISTING, vaultValues: { user_key: "vault-user" } });
    expect(r).toMatchObject({ code: 0, out: "vault-user" });
    expect(r.vaultCalls).toEqual(["list", "get po-everyday user_key"]);
    expect(r.securityCalls).toEqual([]);
  });

  test("a send's three fields cost exactly one vault decrypt when the scope holds only the user key", () => {
    const fields = ["api_token_main", "user_key", "device"];
    const gets = fields.flatMap(
      (f) =>
        resolve(f, {
          listing: LISTING,
          vaultValues: { user_key: "vault-user" },
          keychain: { api_token_main: "kc-main", device: "kc-device" },
        }).vaultCalls.filter((c) => c.startsWith("get")),
    );
    expect(gets).toEqual(["get po-everyday user_key"]);
  });

  test("login aliases: the listing is read once, and only the alias the login scope holds is asked", () => {
    const r = resolve("login_password", {
      listing: LISTING,
      vaultValues: { password: "vault-pw" },
      env: { PUSHOVER_VAULT_LOGIN_SCOPE: "po-login" },
    });
    expect(r).toMatchObject({ code: 0, out: "vault-pw" });
    expect(r.vaultCalls).toEqual(["list", "get po-login password"]);
    // login_password was not in the vault, so the Keychain was asked for it before the alias.
    expect(r.securityCalls).toHaveLength(1);
  });

  test("a scope missing from the listing is not asked at all, and the error says why", () => {
    const r = resolve("user_key", { listing: LISTING, env: { PUSHOVER_VAULT_SCOPE: "po-gone" } });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.vaultCalls).toEqual(["list"]);
    expect(r.err).toContain("scope 'po-gone' has none of those paths per 'vault list', so it was not asked");
  });

  test("a held path whose `vault get` fails is reported as a failed read, not as a missing path", () => {
    const r = resolve("user_key", { listing: LISTING });
    expect(r.code).toBe(1);
    expect(r.vaultCalls).toEqual(["list", "get po-everyday user_key"]);
    expect(r.err).toContain("scope 'po-everyday' holds 'user_key' but 'vault get' returned nothing");
  });

  test("if `vault list` fails, every label is still tried, so a held secret is never lost", () => {
    const r = resolve("user_key", { listing: null, vaultValues: { user_key: "vault-user" } });
    expect(r).toMatchObject({ code: 0, out: "vault-user" });
    expect(r.vaultCalls).toEqual(["list", "get po-everyday user_key"]);
  });

  test("if `vault list` fails and nothing answers, the error names the failed listing", () => {
    const r = resolve("device", { listing: null });
    expect(r.code).toBe(1);
    expect(r.vaultCalls).toEqual(["list", "get po-everyday device"]);
    expect(r.err).toContain("'vault list' failed");
  });

  test("no vault installed: straight to the Keychain, and the error says the vault is absent", () => {
    const ok = resolve("device", { listing: LISTING, noVault: true, keychain: { device: "kc-device" } });
    expect(ok).toMatchObject({ code: 0, out: "kc-device", vaultCalls: [] });
    const miss = resolve("device", { listing: LISTING, noVault: true });
    expect(miss.code).toBe(1);
    expect(miss.err).toContain("self-custody vault: absent");
  });
});
