import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { unsupportedKeywords, validate } from "../lib/jsonschema.ts";
import {
  checkVocabulary, COMPACT, formatCompact, loadSchema, loadVocabulary, parseCompact, parseDoc, readDoc, ROOT, tallyLevel, tallyLevels, validateDoc,
} from "../lib/sevs.ts";
import { main, SPEC } from "../scripts/sevs.ts";
import { vocabularyMarkdown } from "../scripts/vocabulary-markdown.ts";
import { tally } from "../../braille-tally/lib/tally.ts";

const ex = (n: string) => `${ROOT}examples/${n}`;
const yaml = (s: string) => parseDoc(s, "x.yaml");
const bad = async (s: string, kind?: "assessment" | "profile" | "decision") => (await validateDoc(yaml(s), kind)).errors.map((e) => `${e.path} ${e.message}`).join("\n");
const cli = async (...argv: string[]) => {
  const lines: string[] = [];
  const code = await main(argv, { out: (s) => lines.push(s) });
  return { code, out: lines.join("\n") };
};

describe("vocabulary", () => {
  test("56 Core criteria in seven domains, as proposed", async () => {
    const v = await loadVocabulary();
    expect(v.status).toBe("proposal");
    expect(Object.keys(v.domains)).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    const per = Object.keys(v.domains).map((d) => v.criteria.filter((c) => c.domain === d).length);
    expect(per).toEqual([7, 5, 7, 9, 6, 13, 9]);
    expect(v.criteria.length).toBe(56);
  });
  test("the registry is internally consistent", async () => expect(checkVocabulary(await readDoc(`${ROOT}vocabulary.yaml`))).toEqual([]));
  test("a duplicate code or a code outside three capitals is caught", () => {
    const dup = { sevs_vocabulary: { version: "0.1.0", domains: { A: "x" }, criteria: [{ code: "IMP", name: "a", domain: "A", question: "q" }, { code: "IMP", name: "b", domain: "A", question: "q" }, { code: "Imp", name: "c", domain: "A", question: "q" }] } };
    expect(checkVocabulary(dup).map((e) => e.message)).toEqual(["duplicate code IMP", "code must be three capital letters"]);
  });
  test("Simplicity is deliberately not a Core code", async () => expect((await loadVocabulary()).criteria.some((c) => c.code === "SIM")).toBe(false));
  test("spec/VOCABULARY.md is the generated rendering of vocabulary.yaml", async () =>
    expect(await Bun.file(`${ROOT}spec/VOCABULARY.md`).text()).toBe(await vocabularyMarkdown()));
});

describe("schemas", () => {
  test("every schema is draft 2020-12 and uses only keywords the bundled validator implements", async () => {
    const files = readdirSync(`${ROOT}schemas`).filter((f) => f.endsWith(".schema.json"));
    expect(files.sort()).toEqual(["assessment.schema.json", "decision.schema.json", "profile.schema.json"]);
    for (const f of files) {
      const s = (await Bun.file(`${ROOT}schemas/${f}`).json()) as Record<string, unknown>;
      expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect([...unsupportedKeywords(s)]).toEqual([]);
    }
  });
  test("the validator throws on a keyword it does not implement, rather than ignoring it", () =>
    expect(() => validate({ type: "string", format: "date" }, "x")).toThrow(/format/));
  test("the validator implements the keywords it claims", () => {
    expect(validate({ type: "integer", minimum: 1, maximum: 5 }, 6)).toHaveLength(1);
    expect(validate({ type: "integer" }, 1.5)).toHaveLength(1);
    expect(validate({ type: "object", required: ["a"], additionalProperties: false, properties: { a: { enum: [1] } } }, { b: 1 })).toHaveLength(2);
    expect(validate({ oneOf: [{ type: "string" }, { type: "number" }] }, true)).toHaveLength(1);
    expect(validate({ type: "array", items: { type: "string" }, uniqueItems: true, minItems: 1 }, ["a", "a"])).toHaveLength(1);
    expect(validate({ $defs: { n: { type: "number" } }, $ref: "#/$defs/n" }, "x")).toHaveLength(1);
    expect(validate({ type: "object", propertyNames: { pattern: "^[A-Z]+$" } }, { ab: 1 })).toHaveLength(1);
  });
});

describe("examples validate", () => {
  for (const [file, kind] of [["assessment.yaml", "assessment"], ["assessment-extended.yaml", "assessment"], ["profile.yaml", "profile"], ["decision.yaml", "decision"]] as const)
    test(file, async () => {
      const r = await validateDoc(await readDoc(ex(file)));
      expect(r).toEqual({ ok: true, kind, errors: [] });
    });
});

describe("assessment semantics", () => {
  const A = (body: string) => `sevs:\n  version: "0.1.0"\n${body}`;
  test("unknown, unavailable and not-applicable are kept apart from every value, including the lowest", async () => {
    expect(await bad(A("  criteria:\n    IMP: { status: unknown }\n    URG: { status: unavailable }\n    EFF: { status: not-applicable }\n    CPX: 1"))).toBe("");
    expect(await bad(A("  criteria:\n    IMP: { status: unknown, value: 1 }"))).toContain("exactly one");
    expect(await bad(A("  criteria:\n    IMP: { status: low }"))).toContain("oneOf");
  });
  test("the default scale is ordinal-5, so 6 is out of range until ordinal-8 is declared", async () => {
    expect(await bad(A("  criteria:\n    IMP: 6"))).toContain("1 to 5 on ordinal-5");
    expect(await bad(A("  scale: ordinal-8\n  criteria:\n    IMP: 6"))).toBe("");
    expect(await bad(A("  scale: ordinal-8\n  criteria:\n    IMP: 9"))).toContain("1 to 8 on ordinal-8");
    expect(await bad(A("  scale: ordinal-8\n  criteria:\n    IMP: { value: 3, scale: ordinal-5 }\n    URG: { value: 7 }"))).toBe("");
    expect(await bad(A("  scale: ordinal-7\n  criteria:\n    IMP: 3"))).toContain("unsupported scale");
  });
  test("an unregistered core-shaped code is rejected, with the way to extend", async () => {
    expect(await bad(A("  criteria:\n    ZZZ: 3"))).toContain("not a registered SEVS Core code");
    expect(await bad(A("  criteria:\n    ZZZ: 3"))).toContain("namespaced");
  });
  test("namespaced codes must be declared, and an extension never redefines a core code", async () => {
    const ext = "  extensions:\n    q.f: { code: 'quant:FCT', name: Forecastability, question: How forecastable? }\n";
    expect(await bad(A(ext + "  criteria:\n    'quant:FCT': 3\n    IMP: 4"))).toBe("");
    expect(await bad(A("  criteria:\n    'quant:FCT': 3"))).toContain("not declared under extensions");
    expect(await bad(A("  extensions:\n    x: { code: IMP, name: n, question: q }\n  criteria:\n    IMP: 3"))).toContain("must match");
    expect(await bad(A("  criteria:\n    'quant:fct': 3"))).toContain("property name");
  });
  test("units and types: a ratio needs a unit, a probability stays in 0..1, a value alone does not say what it is", async () => {
    expect(await bad(A("  criteria:\n    EFF: { value: 12, type: ratio }"))).toContain("needs a unit");
    expect(await bad(A("  criteria:\n    EFF: { value: 12, unit: person-hours }"))).toBe("");
    expect(await bad(A("  criteria:\n    LIK: { value: 1.5, type: probability }"))).toContain("0 to 1");
    expect(await bad(A("  criteria:\n    AUT: { value: 90, type: percentage }"))).toBe("");
    expect(await bad(A("  criteria:\n    DDL: { value: 2027-13-01, type: timestamp }"))).toContain("ISO 8601");
    expect(await bad(A("  criteria:\n    EFF: { value: { min: 8, max: 4 }, type: interval, unit: hours }"))).toContain("min <= max");
    expect(await bad(A("  criteria:\n    RDY: { value: yes-ish }"))).toContain("state the measurement type");
  });
  test("a criterion lives in criteria or assessments, not both", async () =>
    expect(await bad(A("  criteria:\n    IMP: 3\n  assessments:\n    IMP: { value: 3 }"))).toContain("both criteria and assessments"));
  test("structure: version, one of criteria or assessments, no stray keys", async () => {
    expect(await bad('sevs:\n  criteria: { IMP: 3 }')).toContain('missing required property "version"');
    expect(await bad('sevs:\n  version: "0.1.0"')).toContain("anyOf");
    expect(await bad('sevs:\n  version: "0.1.0"\n  criteria: { IMP: 3 }\n  weight: 2')).toContain("not an allowed property");
    expect(await bad('sevs:\n  version: "9.0.0"\n  criteria: { IMP: 3 }')).toContain("unsupported SEVS version");
    expect(await bad("sevs:\n  version: \"0.1.0\"\n  criteria: { IMP: 3 }\n  perspective: someday")).toContain("must be one of");
    expect((await validateDoc({ nope: 1 })).errors[0]!.message).toContain("not a SEVS document");
  });
  test("extended entries carry confidence on ordinal-5, evidence and a basis", async () => {
    expect(await bad(A("  assessments:\n    IMP: { value: 3, confidence: 6 }"))).toContain("<= 5");
    expect(await bad(A("  assessments:\n    IMP: { value: 3, basis: vibes }"))).toContain("must be one of");
  });
});

describe("profile and decision", () => {
  test("a profile preference is required and is maximize or minimize; weights are optional and non-negative", async () => {
    const P = (c: string) => `sevs_profile:\n  version: "0.1.0"\n  name: p\n  criteria:\n${c}`;
    expect(await bad(P("    IMP: { preference: maximize }\n    EFF: { preference: minimize, weight: 2 }"))).toBe("");
    expect(await bad(P("    IMP: { weight: 1 }"))).toContain('missing required property "preference"');
    expect(await bad(P("    IMP: { preference: more }"))).toContain("must be one of");
    expect(await bad(P("    IMP: { preference: maximize, weight: -1 }"))).toContain(">= 0");
    expect(await bad(P("    ZZZ: { preference: maximize }"))).toContain("not a registered");
  });
  test("a decision ranks each artifact once, in rank order", async () => {
    const D = (r: string) => `sevs_decision:\n  version: "0.1.0"\n  profile: p\n  method: { name: pareto }\n  decision: { outcome: go }\n  ranking:\n${r}`;
    expect(await bad(D("    - { ref: a, rank: 1 }\n    - { ref: b, rank: 1 }\n    - { ref: c, rank: 3 }"))).toBe("");
    expect(await bad(D("    - { ref: a, rank: 1 }\n    - { ref: a, rank: 2 }"))).toContain("ranked twice");
    expect(await bad(D("    - { ref: a, rank: 2 }\n    - { ref: b, rank: 1 }"))).toContain("rank order");
    expect(await bad(D("    - { ref: a, rank: 0 }"))).toContain(">= 1");
  });
});

describe("compact notation", () => {
  test("the three-letter-and-digit grammar of the proposal still parses", () => {
    expect(COMPACT.test("[SEVS IMP5 URG4 EFF2] Fix token expiration")).toBe(true);
    const c = parseCompact("[SEVS IMP5 URG4 EFF2] Fix token expiration");
    expect(c).toEqual({ scale: "ordinal-5", criteria: { IMP: 5, URG: 4, EFF: 2 }, prefix: "[SEVS IMP5 URG4 EFF2]", title: "Fix token expiration" });
  });
  test("ordinal-8 is declared in the header; statuses and namespaced codes have marks", () => {
    const c = parseCompact("[SEVS/8 IMP8 CNF? LIK! SEC- quant:FCT3] x");
    expect(c.scale).toBe("ordinal-8");
    expect(c.criteria).toEqual({ IMP: 8, CNF: { status: "unknown" }, LIK: { status: "unavailable" }, SEC: { status: "not-applicable" }, "quant:FCT": 3 });
  });
  test("rejects a level above the scale, a duplicate, an unregistered code and a missing prefix", async () => {
    const v = await loadVocabulary();
    expect(() => parseCompact("[SEVS IMP6] x")).toThrow(/outside ordinal-5/);
    expect(() => parseCompact("[SEVS IMP3 IMP4] x")).toThrow(/duplicate/);
    expect(() => parseCompact("[SEVS ZZZ3] x", v)).toThrow(/not a registered/);
    expect(() => parseCompact("[SEVS] x")).toThrow(/no SEVS Compact prefix/);
    expect(() => parseCompact("[SEVS IMP5]x")).toThrow(/no SEVS Compact prefix/);
  });
  test("format and parse round-trip; what Compact cannot carry is refused, never dropped", async () => {
    const a = await readDoc(ex("assessment.yaml"));
    const f = formatCompact(a);
    expect(f).toBe("[SEVS/8 IMP8 URG6 EFF2 CPX3 CNF?]");
    expect(parseCompact(`${f} t`).criteria).toEqual({ IMP: 8, URG: 6, EFF: 2, CPX: 3, CNF: { status: "unknown" } });
    expect(() => formatCompact(yaml('sevs:\n  version: "0.1.0"\n  criteria:\n    EFF: { value: 12, unit: person-hours }'))).toThrow(/Structured/);
  });
});

describe("review fixes", () => {
  const A = (body: string) => `sevs:\n  version: "0.1.0"\n${body}`;
  test("compact format refuses out-of-range, zero, negative and fractional levels instead of emitting them", () => {
    for (const v of ["9", "0", "-2", "3.5"]) expect(() => formatCompact(yaml(A(`  criteria:\n    IMP: ${v}`)))).toThrow(/cannot be written|cannot carry/);
    expect(() => formatCompact(yaml(A("  criteria:\n    IMP: { value: 6 }")))).toThrow(/1 to 5 on ordinal-5/);
    expect(formatCompact(yaml(A("  scale: ordinal-8\n  criteria:\n    IMP: 8")))).toBe("[SEVS/8 IMP8]");
  });
  test("the CLI validates before it formats, so invalid input exits non-zero with the reason", async () => {
    const f = `${(await Bun.$`mktemp -d`.text()).trim()}/a.yaml`;
    await Bun.write(f, A("  criteria:\n    IMP: 9\n    URG: 0\n    EFF: -2\n"));
    const r = await cli("compact", "format", f);
    expect(r.code).toBe(1);
    expect(r.out).toContain("assessment is invalid");
    expect(r.out).not.toContain("[SEVS");
  });
  test("NaN and Infinity are rejected for every numeric type, in YAML and by the schema validator", async () => {
    for (const [type, extra] of [["ratio", ", unit: h"], ["percentage", ""], ["probability", ""], ["duration", ", unit: h"], ["monetary-rate", ", unit: CAD/day"]])
      for (const n of [".nan", ".inf", "-.inf"]) {
        const e = await bad(A(`  criteria:\n    EFF: { value: ${n}, type: ${type}${extra} }`));
        expect(e).not.toBe("");
      }
    expect(await bad(A("  criteria:\n    EFF: { value: { min: .nan, max: 4 }, type: interval, unit: h }"))).not.toBe("");
    expect(await bad(A("  criteria:\n    EFF: { value: { min: 1, max: .inf }, type: interval, unit: h }"))).not.toBe("");
    expect(validate({ type: "number" }, Number.NaN)).toHaveLength(1);
    expect(validate({ type: "number" }, Number.POSITIVE_INFINITY)).toHaveLength(1);
    expect(await bad(A("  criteria:\n    EFF: { value: 12, type: ratio, unit: h }"))).toBe("");
  });
  test("two extensions may not declare the same code", async () => {
    const e = "  extensions:\n    a: { code: 'q:FCT', name: A, question: Q }\n    b: { code: 'q:FCT', name: B, question: Q }\n";
    expect(await bad(A(e + "  criteria:\n    'q:FCT': 3"))).toContain("same code");
  });
  test("a missing file is a usage error (exit 2)", async () => expect((await cli("validate", "/nonexistent/x.yaml")).code).toBe(2));
});

describe("Braille Tally display", () => {
  test("a cell is the ordinal-8 value, flipped to 9 minus it where the profile minimizes", () => {
    expect(tallyLevel(8, "ordinal-8", "maximize")).toBe(8);
    expect(tallyLevel(2, "ordinal-8", "minimize")).toBe(7);
    expect(tallyLevel(1, "ordinal-8", "minimize")).toBe(8);
    expect(() => tallyLevel(9, "ordinal-8", "maximize")).toThrow();
  });
  test("ordinal-5 uses the informative map, then the flip", () => {
    expect([1, 2, 3, 4, 5].map((v) => tallyLevel(v, "ordinal-5", "maximize"))).toEqual([1, 3, 4, 6, 8]);
    expect(tallyLevel(5, "ordinal-5", "minimize")).toBe(1);
  });
  test("the example assessment on the example profile is ⣿⣶⣾ (IMP 8, URG 6, EFF 2 shown as 9 − 2)", async () => {
    const levels = tallyLevels(await readDoc(ex("assessment.yaml")), await readDoc(ex("profile.yaml")), ["IMP", "URG", "EFF"]);
    expect(levels).toEqual([8, 6, 7]);
    expect(tally(levels)).toBe("⣿⣶⣾");
  });
  test("no cell for an unknown value, an unassessed axis, a non-ordinal value, or a criterion the profile has no preference for", async () => {
    const [a, p] = [await readDoc(ex("assessment.yaml")), await readDoc(ex("profile.yaml"))];
    expect(() => tallyLevels(a, p, ["CNF"])).toThrow(/no preference/);
    expect(() => tallyLevels(a, { sevs_profile: { name: "p", criteria: { CNF: { preference: "maximize" } } } }, ["CNF"])).toThrow(/unknown is not low/);
    expect(() => tallyLevels(a, p, ["URG", "RSK"])).toThrow(/no preference/);
    const ext = await readDoc(ex("assessment-extended.yaml"));
    expect(() => tallyLevels(ext, { sevs_profile: { name: "p", criteria: { EFF: { preference: "minimize" } } } }, ["EFF"])).toThrow(/only ordinal/);
  });
});

describe("the sevs CLI", () => {
  test("validate exits 0 for a valid document and 1 for an invalid one", async () => {
    const ok = await cli("validate", ex("assessment.yaml"));
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).ok).toBe(true);
    const tmp = `${await Bun.$`mktemp -d`.text().then((s) => s.trim())}/bad.yaml`;
    await Bun.write(tmp, 'sevs:\n  version: "0.1.0"\n  criteria: { IMP: 9 }\n');
    const r = await cli("validate", tmp);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).errors[0].message).toContain("1 to 5");
  });
  test("usage errors exit 2; spec lists every command", async () => {
    expect((await cli()).code).toBe(2);
    expect((await cli("validate")).code).toBe(2);
    expect((await cli("vocab", "ZZZ")).code).toBe(2);
    expect(Object.keys(JSON.parse((await cli("spec")).out).commands)).toEqual(Object.keys(SPEC.commands));
  });
  test("vocab, compact and levels", async () => {
    expect(JSON.parse((await cli("vocab", "EFF")).out).question).toBe("How much work is required?");
    expect((await cli("vocab")).out.split("\n")).toHaveLength(56);
    expect((await cli("compact", "format", ex("assessment.yaml"))).out).toBe("[SEVS/8 IMP8 URG6 EFF2 CPX3 CNF?]");
    expect(JSON.parse((await cli("compact", "parse", "[SEVS IMP5] t")).out).criteria).toEqual({ IMP: 5 });
    expect((await cli("levels", ex("assessment.yaml"), ex("profile.yaml"), "--axes", "IMP,URG,EFF")).out).toBe("8 6 7");
  });
  test("the schemas load by kind", async () => expect((await loadSchema("profile")).title).toBe("SEVS Profile"));
});
