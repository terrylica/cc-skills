#!/usr/bin/env bun
/**
 * link-text-check.ts — scan built HTML for links whose text does not say what they open.
 *
 * The publishing standard's link-text must-have: link text is self-explanatory and the URL lives in
 * the `href`. An anchor fails when its visible text is a bare URL (with or without a scheme), a bare
 * GitHub reference (`#36`, `repo#36`, `owner/repo#36`) or a placeholder such as "click here". A
 * reference inside a title is fine: `<a href="…/issues/36">Lineage in the ledger's shape (#36)</a>`.
 * `mailto:` and `tel:` links may show their address. An anchor that must show its address (a URL to
 * copy) carries `data-show-url`.
 *
 * Usage: bun link-text-check.ts [--json] <file.html | directory>...   (exit 0 clean, 1 findings, 2 usage)
 * Dependency-free; regex-based, which is enough for HTML a build step wrote.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface LinkTextProblem {
  /** 1-based line of the `<a` in the HTML. */
  readonly line: number;
  readonly href: string;
  /** The anchor's visible text, tags stripped and whitespace collapsed. */
  readonly text: string;
  readonly reason: "url" | "bare-reference" | "placeholder";
}

const PLACEHOLDERS = new Set(["click here", "here", "this", "this link", "link", "read more", "more", "点击这里", "这里", "此处", "链接"]);
const URL_TEXT_RE = /^(?:https?:\/\/\S+|www\.\S+|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/\S*)$/i;
const BARE_REF_RE = /^(?:[A-Za-z0-9_.-]+\/)?(?:[A-Za-z0-9_.-]+)?#\d+$/;

function decode(text: string): string {
  return text
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/gi, "&");
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?`, "i").exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
}

/** Blank out comments, scripts and styles, keeping line numbers. */
function blankInert(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>/gi, (m) => m.replace(/[^\n]/g, " "));
}

/** Every anchor in `html` whose visible text is a URL, a bare `#N` or a placeholder. */
export function linkTextProblems(html: string): LinkTextProblem[] {
  const source = blankInert(html);
  const problems: LinkTextProblem[] = [];
  for (const m of source.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/gi)) {
    const tag = m[1] ?? "";
    const href = attr(tag, "href");
    if (href === undefined || attr(tag, "data-show-url") !== undefined || /^(?:mailto|tel):/i.test(href)) {
      continue;
    }
    const text = decode((m[2] ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    let reason: LinkTextProblem["reason"] | undefined;
    if (text !== "" && (URL_TEXT_RE.test(text) || text === href)) {
      reason = "url";
    } else if (BARE_REF_RE.test(text)) {
      reason = "bare-reference";
    } else if (PLACEHOLDERS.has(text.toLowerCase().replace(/[.!…。]+$/u, ""))) {
      reason = "placeholder";
    }
    if (reason !== undefined) {
      const line = source.slice(0, m.index ?? 0).split("\n").length;
      problems.push({ line, href, text, reason });
    }
  }
  return problems;
}

function htmlFiles(path: string): string[] {
  if (statSync(path).isDirectory()) {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.name !== "node_modules" && !d.name.startsWith("."))
      .flatMap((d) => htmlFiles(join(path, d.name)))
      .sort();
  }
  return /\.html?$/i.test(path) ? [path] : [];
}

function main(argv: readonly string[]): number {
  const json = argv.includes("--json");
  const paths = argv.filter((a) => a !== "--json");
  if (paths.length === 0 || paths.some((p) => p.startsWith("-"))) {
    process.stderr.write("usage: bun link-text-check.ts [--json] <file.html | directory>...\n");
    return 2;
  }
  const findings: Array<LinkTextProblem & { file: string }> = [];
  for (const file of paths.flatMap(htmlFiles)) {
    for (const p of linkTextProblems(readFileSync(file, "utf8"))) {
      findings.push({ file, ...p });
    }
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
  } else {
    for (const f of findings) {
      process.stdout.write(`${f.file}:${f.line}: ${f.reason}: link text ${JSON.stringify(f.text)} → ${f.href}\n`);
    }
    if (findings.length > 0) {
      process.stderr.write(`${findings.length} link(s) without self-explanatory text: write what the link opens, keep the URL in href (or mark the anchor data-show-url).\n`);
    }
  }
  return findings.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
