#!/usr/bin/env bun
/**
 * sevs — validate SEVS documents, read and write Compact notation, look up the vocabulary, and compute Braille Tally levels.
 *
 *   sevs validate FILE [--kind assessment|profile|decision|vocabulary]   schema + semantic check, kind from the top-level key
 *   sevs compact parse "[SEVS IMP5 URG4 EFF2] Fix token expiry"           the prefix as JSON
 *   sevs compact format FILE                                               the Compact prefix of an assessment
 *   sevs vocab [CODE]                                                      the registry, or one criterion
 *   sevs levels ASSESSMENT PROFILE --axes IMP,URG,EFF                      tally levels (ordinal-8, flipped where the profile minimizes)
 *   sevs spec                                                              this command set as JSON
 *
 * Exit 0 ok, 1 a document is invalid, 2 a usage error.
 */
import { formatCompact, type Kind, KINDS, loadVocabulary, parseCompact, readDoc, tallyLevels, validateDoc } from "../lib/sevs.ts";

export const SPEC = {
  name: "sevs",
  commands: {
    validate: { args: "FILE (.yaml, .yml or .json)", flags: { "--kind": "assessment | profile | decision | vocabulary (default: from the top-level key)" } },
    compact: { args: "parse TEXT | format FILE", flags: {} },
    vocab: { args: "[CODE]", flags: { "--json": "JSON output" } },
    levels: { args: "ASSESSMENT PROFILE", flags: { "--axes": "comma-separated criterion codes, one tally cell each (required)" } },
    spec: { args: "", flags: {} },
  },
} as const;

const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const positional = (args: string[]) => args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1]!.startsWith("--") && ["--kind", "--axes"].includes(args[i - 1]!)));

export async function main(argv: string[], io = { out: (s: string) => console.log(s) }): Promise<number> {
  const [cmd, ...args] = argv;
  try {
    switch (cmd) {
      case "validate": {
        const file = positional(args)[0];
        if (!file) throw new Usage("give a file to validate");
        const k = flag(args, "--kind");
        if (k && !(k in KINDS)) throw new Usage(`--kind is one of ${Object.keys(KINDS).join(", ")}`);
        const r = await validateDoc(await readFile(file), k as Kind | undefined);
        io.out(JSON.stringify({ file, ...r }, null, 1));
        return r.ok ? 0 : 1;
      }
      case "compact": {
        const [sub, ...rest] = args;
        const v = await loadVocabulary();
        if (sub === "parse") {
          if (!rest[0]) throw new Usage("give the text to parse");
          io.out(JSON.stringify(parseCompact(rest[0], v), null, 1));
          return 0;
        }
        if (sub === "format") {
          if (!rest[0]) throw new Usage("give an assessment file");
          const doc = await readFile(rest[0]);
          const r = await validateDoc(doc, "assessment");
          if (!r.ok) throw new Error(`assessment is invalid: ${r.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
          io.out(formatCompact(doc));
          return 0;
        }
        throw new Usage("compact parse TEXT | compact format FILE");
      }
      case "vocab": {
        const v = await loadVocabulary();
        const code = positional(args)[0];
        if (code) {
          const c = v.criteria.find((x) => x.code === code);
          if (!c) throw new Usage(`${code} is not a registered SEVS Core code`);
          io.out(JSON.stringify({ ...c, domain: `${c.domain} ${v.domains[c.domain]}` }, null, 1));
        } else if (args.includes("--json")) io.out(JSON.stringify(v));
        else for (const c of v.criteria) io.out(`${c.domain}  ${c.code}  ${c.name}: ${c.question}`);
        return 0;
      }
      case "levels": {
        const [a, p] = positional(args);
        const axes = flag(args, "--axes")?.split(",").map((s) => s.trim()).filter(Boolean);
        if (!a || !p || !axes?.length) throw new Usage("levels ASSESSMENT PROFILE --axes CODE,CODE,…");
        const [ad, pd] = [await readFile(a), await readFile(p)];
        for (const [d, kind] of [[ad, "assessment"], [pd, "profile"]] as const) {
          const r = await validateDoc(d, kind);
          if (!r.ok) throw new Error(`${kind} is invalid: ${r.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
        }
        io.out(tallyLevels(ad, pd, axes).join(" "));
        return 0;
      }
      case "spec":
        io.out(JSON.stringify(SPEC, null, 1));
        return 0;
      default:
        io.out("usage: sevs validate|compact|vocab|levels|spec … (sevs spec for details)");
        return 2;
    }
  } catch (e) {
    io.out(`sevs: ${(e as Error).message}`);
    return e instanceof Usage ? 2 : 1;
  }
}

class Usage extends Error {}

/** A file that cannot be read is a usage error (exit 2), not an invalid document. */
async function readFile(file: string): Promise<unknown> {
  if (!(await Bun.file(file).exists())) throw new Usage(`no such file: ${file}`);
  return readDoc(file);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
