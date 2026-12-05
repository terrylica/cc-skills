#!/usr/bin/env bun
// Print spec/VOCABULARY.md from vocabulary.yaml (the registry is the SSoT; the Markdown is generated: never edit it by hand).
//   bun scripts/vocabulary-markdown.ts > spec/VOCABULARY.md        (a test fails when the file drifts)
import { loadVocabulary } from "../lib/sevs.ts";

export async function vocabularyMarkdown(): Promise<string> {
  const v = await loadVocabulary();
  const out = [
    "# SEVS Core vocabulary",
    "",
    `Version ${v.version} (a proposal). Generated from [\`vocabulary.yaml\`](../vocabulary.yaml) by \`bun scripts/vocabulary-markdown.ts\`: edit the YAML, never this file. The meaning of the columns is in [SPECIFICATION.md](./SPECIFICATION.md#3-the-vocabulary).`,
    "",
  ];
  for (const [d, name] of Object.entries(v.domains)) {
    out.push(`## ${d}. ${name}`, "", "| Code | Parameter | Standard evaluation question |", "| --- | --- | --- |");
    for (const c of v.criteria.filter((x) => x.domain === d)) out.push(`| \`${c.code}\` | ${c.name} | ${c.question} |`);
    out.push("");
  }
  return out.join("\n");
}

if (import.meta.main) process.stdout.write(await vocabularyMarkdown());
