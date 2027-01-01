// Runs the both-directions probe of gmail-draft-guard.sh in the marketplace unit suite.
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000); // a test here starts programs, and this computer can be busy

test("gmail-draft-guard.probe.sh: every case answers as expected", () => {
  const r = Bun.spawnSync(["bash", join(import.meta.dir, "gmail-draft-guard.probe.sh")]);
  const lines = r.stdout.toString().split("\n");
  expect(lines.filter((l) => l.includes("FAIL"))).toEqual([]);
  expect(lines.filter((l) => l.startsWith("  ok")).length).toBeGreaterThan(55);
  expect(r.exitCode).toBe(0);
});

test("the refusal of another copy says what to do when the script is only text", () => {
  const command = "bun plugins/gmail-commander/scripts/gmail-draft.ts --account a";
  const r = Bun.spawnSync(["bash", join(import.meta.dir, "gmail-draft-guard.sh")], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command } })),
  });
  expect(r.exitCode).toBe(2);
  const advice = r.stderr.toString().replace(/\n/g, " ");
  expect(advice).toContain("write the text with the Edit or Write tool, or leave the options out; never use an exception for it");
});

test("a commit does not let a script write drafts; a send-program line of the owner does", () => {
  const dir = mkdtempSync(join(tmpdir(), "draft-guard-"));
  try {
    const script = join(dir, "office.ts");
    writeFileSync(script, 'await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", { method: "POST", body });\n');
    for (const a of [["init", "-q"], ["add", "."], ["commit", "-qm", "x"]]) Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...a]);
    const rules = join(dir, "rules.txt");
    const run = (line: string) => {
      writeFileSync(rules, `no-sending\n${line}\n`);
      return Bun.spawnSync(["bash", join(import.meta.dir, "gmail-draft-guard.sh")], {
        env: { ...process.env, HOME: dir, GMAIL_SENDER_RULES_FILE: rules },
        stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command: `GMAIL_DRAFT_ADHOC_OK=1 bun ${script}` } })),
      }).exitCode;
    };
    expect([run(""), run(`send-program ${join(dir, "other.ts")}`), run(`send-program ${script}`)]).toEqual([2, 2, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
