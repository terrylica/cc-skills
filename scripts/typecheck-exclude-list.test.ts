/**
 * Ratchet for the tsconfig.json exclude list (`moon run repo:typecheck`).
 *
 * The exclude list may only shrink. Each listed file must (1) still exist and (2) still
 * fail `tsc`; a listed file that now type-checks clean must be deleted from the list.
 * Also proves the installed compiler is TypeScript 7.x (a lockfile's "latest" can resolve down).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const TSC = join(ROOT, "node_modules", ".bin", "tsc");

function run(args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync([TSC, ...args], { cwd: ROOT });
  return { code: p.exitCode ?? 1, out: `${p.stdout}${p.stderr}` };
}

// tsconfig.json carries comments, which JSON.parse rejects; strip full-line // comments only.
const config = JSON.parse(
  readFileSync(join(ROOT, "tsconfig.json"), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n"),
) as { exclude: string[] };
const excluded = config.exclude.filter((e) => e.endsWith(".ts"));

describe("typecheck exclude list", () => {
  test("installed tsc is TypeScript 7.x", () => {
    expect(run(["-v"]).out).toMatch(/Version 7\./);
  });

  test("the whole checked tree is clean", () => {
    const r = run(["--noEmit", "-p", "tsconfig.json"]);
    expect(r.out).toBe("");
    expect(r.code).toBe(0);
  });

  test("every excluded entry is an explicit existing .ts file, not a glob", () => {
    for (const e of config.exclude.filter((x) => !x.includes("node_modules"))) {
      expect(e).not.toMatch(/[*?]/);
      expect(existsSync(join(ROOT, e))).toBe(true);
    }
  });

  test("every excluded file still fails type-check (else remove it from the list)", () => {
    const tmp = join(ROOT, `tsconfig.exclude-ratchet-${process.pid}.json`);
    writeFileSync(
      tmp,
      JSON.stringify({ extends: "./tsconfig.json", include: excluded, exclude: ["node_modules"] }),
    );
    try {
      const r = run(["--noEmit", "-p", tmp]);
      const fixedNow = excluded.filter((e) => !r.out.includes(`${e}(`));
      expect(fixedNow).toEqual([]);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
});
