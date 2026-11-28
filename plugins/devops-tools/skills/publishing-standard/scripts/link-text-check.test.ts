import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkTextProblems } from "./link-text-check.ts";

const reasons = (html: string): string[] => linkTextProblems(html).map((p) => `${p.reason}:${p.text}`);

describe("linkTextProblems", () => {
  test("titled links pass, with a reference inside the title, in English and Chinese", () => {
    expect(
      reasons(
        '<a href="https://github.com/example/repo/issues/36">Lineage in the ledger\'s shape (#36)</a>' +
          '<a href="https://github.com/example/repo/pull/37">账本血缘 (repo#37)</a>',
      ),
    ).toEqual([]);
  });

  test("a URL as link text fails, with or without a scheme, and text equal to the href", () => {
    expect(
      reasons(
        '<a href="https://example.com/a">https://example.com/a</a>\n' +
          '<a href="https://docs.example.org/x">docs.example.org/x</a>\n' +
          '<a href="/x"><code>/x</code></a>',
      ),
    ).toEqual(["url:https://example.com/a", "url:docs.example.org/x", "url:/x"]);
  });

  test("a bare #N, repo#N or owner/repo#N fails", () => {
    expect(reasons('<a href="u">#36</a> <a href="u">repo#37</a> <a href="u">example/repo#38</a>')).toEqual([
      "bare-reference:#36",
      "bare-reference:repo#37",
      "bare-reference:example/repo#38",
    ]);
  });

  test("placeholders fail", () => {
    expect(reasons('<a href="u">Click here</a> <a href="u"> here. </a> <a href="u">点击这里</a>')).toEqual([
      "placeholder:Click here",
      "placeholder:here.",
      "placeholder:点击这里",
    ]);
  });

  test("mailto, tel, data-show-url, scripts and comments are left alone", () => {
    expect(
      reasons(
        '<a href="mailto:a@example.com">a@example.com</a><a href="tel:+1">+1</a>' +
          '<a data-show-url href="https://example.com">https://example.com</a>' +
          '<!-- <a href="u">#1</a> --><script>"<a href=\\"u\\">here</a>"</script>',
      ),
    ).toEqual([]);
  });

  test("line numbers point at the anchor", () => {
    const [p] = linkTextProblems('<p>\n<!--\n-->\n<a href="u">#1</a>');
    expect(p?.line).toBe(4);
  });
});

describe("CLI", () => {
  test("exit 1 on findings, 0 when clean, over a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "link-text-"));
    writeFileSync(join(dir, "good.html"), '<a href="https://example.com">Example docs</a>');
    const script = join(import.meta.dir, "link-text-check.ts");
    expect(Bun.spawnSync(["bun", script, dir]).exitCode).toBe(0);
    writeFileSync(join(dir, "bad.html"), '<a href="https://example.com">https://example.com</a>');
    const run = Bun.spawnSync(["bun", script, "--json", dir]);
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout.toString()).map((f: { reason: string }) => f.reason)).toEqual(["url"]);
    expect(Bun.spawnSync(["bun", script]).exitCode).toBe(2);
  });
});
