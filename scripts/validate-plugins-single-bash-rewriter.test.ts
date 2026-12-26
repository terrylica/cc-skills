/**
 * validateHookCommandHygiene() check (d): at most one PreToolUse hook that can match Bash may return
 * updatedInput. Two rewriting hooks race and the last to finish wins, so one rewrite is lost without
 * an error (Claude Code 2.1.358, 2026-12-26: a token injection was lost by 3 ms).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateHookCommandHygiene } from "./validate-plugins.mjs";

const REPO_ROOT = join(import.meta.dir, "..");
const WORK = mkdtempSync(join(tmpdir(), "vp-bash-rewriter-"));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const HELPER = `allowWithInput("h", input, { command: "ls" });`;
const HAND_ROLLED = `console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:"allow",updatedInput:{}}}));`;
const PLAIN = `allow(); // never updatedInput here`;

interface Hook {
  plugin?: string;
  event?: string;
  matcher?: string;
  file: string;
  source: string;
}

let n = 0;
async function rewriterErrors(hooks: Hook[], extraFiles: Record<string, string> = {}): Promise<string[]> {
  const root = join(WORK, String(n++));
  const byPlugin = Map.groupBy(hooks, (h) => h.plugin ?? "p");
  for (const [plugin, own] of byPlugin) {
    const dir = join(root, "plugins", plugin, "hooks");
    mkdirSync(dir, { recursive: true });
    const events: Record<string, object[]> = {};
    for (const h of own) {
      writeFileSync(join(dir, h.file), h.source);
      (events[h.event ?? "PreToolUse"] ??= []).push({
        ...(h.matcher === undefined ? {} : { matcher: h.matcher }),
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal hooks.json command, expanded by Claude Code, not JS
        hooks: [{ type: "command", command: "bun ${CLAUDE_PLUGIN_ROOT}/hooks/" + h.file }],
      });
    }
    for (const [file, source] of Object.entries(extraFiles)) writeFileSync(join(dir, file), source);
    writeFileSync(join(dir, "hooks.json"), JSON.stringify({ hooks: events }));
  }
  const { errors } = await validateHookCommandHygiene(root);
  return errors.filter((e: string) => e.includes("can match Bash return updatedInput"));
}

const first: Hook = { matcher: "Bash", file: "a.ts", source: HELPER };

describe("validate-plugins check (d): one hook may rewrite a Bash command", () => {
  it("this repository has exactly one, and passes", async () => {
    const { errors } = await validateHookCommandHygiene(REPO_ROOT);
    expect(errors.filter((e: string) => e.includes("return updatedInput"))).toEqual([]);
  });

  it("accepts one rewriter beside hooks that do not rewrite", async () => {
    expect(await rewriterErrors([first, { matcher: "Bash", file: "b.ts", source: PLAIN }])).toEqual([]);
  });

  for (const [name, second] of [
    ["the helper", { matcher: "Bash", file: "b.ts", source: HELPER }],
    ["a hand-rolled field", { matcher: "Bash", file: "b.ts", source: HAND_ROLLED }],
    ["an alternation matcher", { matcher: "Write|Bash", file: "b.ts", source: HELPER }],
    ["no matcher at all", { file: "b.ts", source: HELPER }],
    ["another plugin", { plugin: "q", matcher: "Bash", file: "b.ts", source: HELPER }],
  ] as [string, Hook][]) {
    it(`fails on a second rewriter: ${name}`, async () => {
      const errors = await rewriterErrors([first, second]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("a.ts");
      expect(errors[0]).toContain("b.ts");
    });
  }

  it("fails on a rewriting guard inside the Bash orchestrator, whose rewrite would be dropped", async () => {
    const orchestrator: Hook = {
      matcher: "Bash",
      file: "pretooluse-bash-guard-orchestrator.ts",
      source: `import { x } from "./pretooluse-helpers.ts";\nimport { main as g } from "./guard.ts";\nif (r.updatedInput) drop();`,
    };
    const helpers = { "pretooluse-helpers.ts": "emit({ updatedInput: 1 })" };
    expect(await rewriterErrors([first, orchestrator], { ...helpers, "guard.ts": PLAIN })).toEqual([]);
    const errors = await rewriterErrors([first, orchestrator], { ...helpers, "guard.ts": HELPER });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("guard.ts");
  });

  it("ignores rewriters of other tools and other events", async () => {
    expect(
      await rewriterErrors([
        first,
        { matcher: "Read", file: "b.ts", source: HELPER },
        { event: "PermissionRequest", matcher: "Bash", file: "c.ts", source: HAND_ROLLED },
      ]),
    ).toEqual([]);
  });
});
