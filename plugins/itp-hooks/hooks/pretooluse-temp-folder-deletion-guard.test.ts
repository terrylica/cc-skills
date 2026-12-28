/**
 * Tests for pretooluse-temp-folder-deletion-guard.ts. Commands are only ever TEXT handed to the
 * detector or to the hook's stdin; nothing here runs one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectTempFolderDeletion, formatTempFolderDenial } from "./pretooluse-temp-folder-deletion-guard.ts";

const PER_USER = "/var/folders/ab/cd_ef/T";
const FOLDERS = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", PER_USER, `/private${PER_USER}`];
const ENV = { tmpdir: `${PER_USER}/`, home: "/home/u", folders: () => FOLDERS };
const detect = (command: string, cwd: string | null = "/work/repo", env = ENV) => detectTempFolderDeletion(command, cwd, env);

describe("refuses", () => {
  test.each([
    // Every folder, and the folders above them
    ...[...FOLDERS, "/", "/var", "/private", "/var/folders", "/var/folders/ab/cd_ef"].map((f) => `rm -rf ${f}`),
    // Every way to say "everything in it"
    ..."/tmp/ /tmp/* /tmp/.* /tmp/{*,.*} /tmp/** /tmp/.[!.]* /tmp/..?* /tmp/{,.}* /tmp/*/ /tmp/*/* /* /t* /{tmp,x}".split(" ").map((t) => `rm -rf ${t}`),
    // Other spellings of the path
    ..."//tmp// /tmp/. /tmp/../tmp /tmp/x/.. /usr/../tmp/* '/tmp' \"/tmp\"/* /tmp/*/..".split(" ").map((t) => `rm -rf ${t}`),
    ...['$TMPDIR', '"$TMPDIR"', '"${TMPDIR}"/*', '"${TMPDIR%/}"/*', '${TMPDIR:-/tmp}', '"${TMPDIR:-/tmp}"/*', '"${TMPDIR:?}"/*'].map((t) => `rm -rf ${t}`),
    // Every delete program, wrapper and place
    "rm /tmp/*",
    "rmdir /tmp",
    "unlink /tmp",
    "/bin/rm -rf /tmp",
    "\\rm -rf /tmp",
    "A=1 rm -rf /tmp",
    "sudo -n rm -rf /tmp",
    "env A=1 rm -rf /tmp",
    "nohup rm -rf /tmp &",
    "echo x | xargs rm -rf /tmp",
    "rm -rf -- /tmp",
    "rm -rf /tmp /my-task", // the stray space
    "bash -c 'rm -rf /tmp/*'",
    "bash <<'EOF'\nrm -rf /tmp/*\nEOF",
    "if true; then rm -rf /tmp; fi",
    "ssh host 'rm -rf /tmp/*'; rm -rf /tmp",
    // The directory the command is in
    "cd /tmp && rm -rf *",
    "(cd /tmp && rm -rf ./*)",
    "cd /tmp/x && rm -rf ..",
    'cd "$TMPDIR" && rm -rf .',
    "cd /tmp && (cd /var/log && rm -f old.log) && rm -rf *",
    "cd /tmp && x=$(cd /var/log && rm -f old.log) && rm -rf *",
    "cd /tmp; cd /var/log; cd -; rm -rf *",
    // Known variables
    "D=/tmp; rm -rf $D/*",
    'export D="${TMPDIR:-/tmp}"; rm -rf "$D"',
    'TMPDIR=${TMPDIR:-/tmp}; rm -rf "$TMPDIR"',
    // find
    "find /tmp -delete",
    "find /tmp/ -mindepth 1 -type f -delete",
    "find /tmp -name '*' -delete",
    "find /tmp -path '/tmp/*' -delete",
    "find /tmp ! -name keep -delete",
    "find /tmp ! \\( -name a -o -name b \\) -delete",
    "find /tmp -name keep -prune -o -delete",
    "find /tmp \\( -name 'my-task-*' -o -mtime +1 \\) -delete",
    "find /tmp \\( -mtime +1 -o -name 'my-task-*' \\) -exec rm {} +",
    "find /tmp -mindepth 1 -exec rm -rf {} +",
    "find /tmp -exec sudo /bin/rm {} \\;",
    "cd /tmp && find . -delete",
    "cd /tmp && find -delete",
  ])("%s", (command) => {
    expect(detect(command)).not.toBeNull();
  });

  test("a relative operand in a session that is in the folder", () => {
    expect(detect("rm -rf *", "/tmp")).toBe("*");
  });

  test("an unset $TMPDIR: `$TMPDIR/*` is `/*`, and the fallback applies", () => {
    const env = { ...ENV, tmpdir: "" };
    expect(detect("rm -rf $TMPDIR/*", null, env)).not.toBeNull();
    expect(detect("rm -rf ${TMPDIR:-/tmp}/*", null, env)).not.toBeNull();
    expect(detect('rm -rf "$TMPDIR"', null, env)).toBeNull();
  });
});

describe("allows", () => {
  test.each([
    // Named items
    ..."/tmp/my-task-1 /tmp/my-task-* /tmp/my-task-1/* /tmp/*/my-task /tmp/{a,b} /tmp/.my-task* /tmpl /var/log/x $TMPDIR/my-task ${TMPDIR%/}/my-task-*".split(" ").map((t) => `rm -rf ${t}`),
    "cd /tmp && rm -rf my-task-*",
    "cd /tmp/my-task && rm -rf *",
    "find /tmp -maxdepth 1 -name 'my-task-*' -delete",
    "find /tmp -name 'my-task-*' \\( -type f -o -type l \\) -exec rm {} +",
    "find /tmp \\( -name 'my-task-*' -o -name 'my-log-*' \\) -delete",
    "find /tmp -name 'my-task-*' \\( -mtime +1 -o -size +1M \\) -delete",
    "find /tmp -name 'my-task-*' -delete -o -name 'my-log-*' -delete",
    "cd / && find /tmp -name 't*' -delete",
    "find /tmp/my-task -delete",
    "find /tmp -type f -exec ls {} \\;",
    "find /tmp -name x",
    "ls | xargs -I{} rm -rf /tmp/{}",
    // Unknown targets
    'd=$(mktemp -d); rm -rf "$d"',
    'd=$(mktemp -d); cd "$d" && rm -rf *',
    'TMPDIR=$(mktemp -d); rm -rf "$TMPDIR"',
    'export TMPDIR=$(mktemp -d); rm -rf "$TMPDIR"/*',
    "bash -c 'TMPDIR=$(mktemp -d); rm -rf \"$TMPDIR\"'",
    'D=/tmp; D+=/my-task; rm -rf "$D"',
    'D=$(mktemp -d); rm -rf "$D"; D=/tmp',
    'rm -rf "$UNKNOWN" "/tmp/$UNKNOWN" "/tmp/my-task-$$" "$(cat list)"',
    // Mentions
    "echo rm -rf /tmp",
    "grep -r 'rm -rf /tmp' .",
    'git commit -m "never rm -rf /tmp/*"',
    "cat > notes.md <<'EOF'\nrm -rf /tmp/*\nEOF",
    "ls /tmp # rm -rf /tmp",
    "ls /tmp; rm -rf build",
    "rm -rf build && ls /tmp/*",
    "git rm -r tmp",
    // A cd that has ended
    "(cd /tmp && ls); rm -rf *",
    "(cd /tmp && rm -f my-file); rm -rf *",
    "(set -e; cd /tmp; rm -f \"$(cat my-list)\"); rm -rf *",
    'x="$(cd /tmp && rm -f my-file; pwd)"; rm -rf *',
    "bash -c '(cd /tmp && rm -f my-file); rm -rf *'",
    "cd /tmp; cd /work; cd /work/repo; cd -; rm -rf *",
    "cd /tmp; popd; rm -rf *",
    "x=$(cd /tmp && pwd); rm -rf *",
    "bash -c 'cd /tmp'; rm -rf *",
    // Another host
    "ssh host 'rm -rf /tmp/*'",
    "ssh host \"bash -c 'rm -rf /tmp/*'\"",
    "ssh host bash -s <<'EOF'\nrm -rf /tmp/*\nEOF",
  ])("%s", (command) => {
    expect(detect(command)).toBeNull();
  });

  test("no folder is looked up unless a delete has a known target", () => {
    const env = { ...ENV, folders: () => { throw new Error("looked up"); } };
    for (const c of ["ls /tmp", "find /tmp -name x", "echo rm /tmp", 'rm -rf "$X"']) expect(detect(c, "/w", env)).toBeNull();
  });
});

describe("names of the same real folder", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "temp-folder-guard-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "real/temp/sub"), { recursive: true });
  symlinkSync(join(root, "real/temp"), join(root, "alias"));
  symlinkSync(join(root, "real/temp/sub"), join(root, "deep"));
  const env = { tmpdir: "", home: "/home/u", folders: () => [join(root, "alias")] };

  test.each(["real/temp", "real", "alias", "alias/", "alias/*", "deep/../*", "real/t*"])("refuses %s", (path) => {
    expect(detect(`rm -rf ${root}/${path}`, null, env)).not.toBeNull();
  });
  test.each(["alias/sub", "deep", "deep/*", "real/temp/sub/*"])("allows %s", (path) => {
    expect(detect(`rm -rf ${root}/${path}`, null, env)).toBeNull();
  });
  test("a link to the folder is one named item; with a slash it is the folder", () => {
    symlinkSync(join(root, "real/temp"), join(root, "mine"));
    expect(detect(`rm ${root}/mine`, null, env)).toBeNull();
    expect(detect(`rm -rf ${root}/mine/`, null, env)).not.toBeNull();
  });
});

function runOrchestrator(command: string) {
  const proc = Bun.spawnSync(["bun", join(import.meta.dir, "pretooluse-bash-guard-orchestrator.ts")], {
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: import.meta.dir, session_id: "temp-folder-guard-test" })),
  });
  return JSON.parse(proc.stdout.toString()).hookSpecificOutput;
}

test("the real orchestrator refuses with this guard's message", () => {
  expect(runOrchestrator("rm -rf /tmp/*")).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: formatTempFolderDenial("/tmp/*") });
  expect(runOrchestrator("rm -rf /tmp/my-task-1").permissionDecision).toBe("allow");
}, 30_000);
