// SEVS Core: loading, semantic validation, Compact notation and the Braille Tally display mapping.
// No dependencies beyond Bun. The normative text is spec/SPECIFICATION.md; this file is its reference implementation.
import { type Schema, type SchemaError, validate as validateSchema } from "./jsonschema.ts";

export const ROOT = new URL("..", import.meta.url).pathname;
export const SUPPORTED_VERSION = "0.1";
export const DEFAULT_SCALE = "ordinal-5";
export const SCALES: Record<string, number> = { "ordinal-5": 5, "ordinal-8": 8 };
export const STATUSES = ["unknown", "unavailable", "not-applicable"] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_MARK: Record<Status, string> = { unknown: "?", unavailable: "!", "not-applicable": "-" };
export const KINDS = { assessment: "sevs", profile: "sevs_profile", decision: "sevs_decision", vocabulary: "sevs_vocabulary" } as const;
export type Kind = keyof typeof KINDS;

export type Criterion = { code: string; name: string; domain: string; question: string; typical_types?: string[] };
export type Vocabulary = { version: string; status: string; domains: Record<string, string>; criteria: Criterion[] };
export type Issue = { path: string; message: string };

export const parseDoc = (text: string, file: string): unknown => (file.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text));
export const readDoc = async (file: string) => parseDoc(await Bun.file(file).text(), file);
export const loadSchema = async (kind: Exclude<Kind, "vocabulary">) => (await Bun.file(`${ROOT}schemas/${kind}.schema.json`).json()) as Schema;
export const loadVocabulary = async (): Promise<Vocabulary> =>
  ((await readDoc(`${ROOT}vocabulary.yaml`)) as { sevs_vocabulary: Vocabulary }).sevs_vocabulary;

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const CORE = /^[A-Z]{3}$/;
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/;

/** Which kind a document is, from its single top-level key. */
export function detectKind(doc: unknown): Kind | undefined {
  if (!isObj(doc)) return undefined;
  return (Object.keys(KINDS) as Kind[]).find((k) => KINDS[k] in doc);
}

/** The vocabulary registry itself: version, domains, 3-letter unique codes, every criterion in a known domain, a question for each. */
export function checkVocabulary(doc: unknown): Issue[] {
  const out: Issue[] = [];
  const v = isObj(doc) ? doc.sevs_vocabulary : undefined;
  if (!isObj(v) || !Array.isArray(v.criteria) || !isObj(v.domains)) return [{ path: "/", message: "needs sevs_vocabulary with domains and criteria" }];
  if (!String(v.version).startsWith(SUPPORTED_VERSION)) out.push({ path: "/sevs_vocabulary/version", message: `unsupported version ${v.version}` });
  const seen = new Set<string>();
  v.criteria.forEach((c: any, i: number) => {
    const p = `/sevs_vocabulary/criteria/${i}`;
    if (!isObj(c) || typeof c.code !== "string" || !CORE.test(c.code)) return void out.push({ path: p, message: "code must be three capital letters" });
    if (seen.has(c.code)) out.push({ path: p, message: `duplicate code ${c.code}` });
    seen.add(c.code);
    if (!(c.domain in v.domains)) out.push({ path: p, message: `${c.code}: unknown domain ${c.domain}` });
    for (const f of ["name", "question"]) if (typeof c[f] !== "string" || !c[f]) out.push({ path: p, message: `${c.code}: missing ${f}` });
  });
  return out;
}

type Ext = Record<string, { code: string; name: string; question: string; unit?: string }>;

function checkCodes(codes: string[], ext: Ext | undefined, vocab: Vocabulary, base: string, out: Issue[]) {
  const core = new Set(vocab.criteria.map((c) => c.code));
  const declared = new Set(Object.values(ext ?? {}).map((e) => e.code));
  if (declared.size < Object.keys(ext ?? {}).length) out.push({ path: `${base}/extensions`, message: "two extensions declare the same code" });
  for (const c of declared) if (core.has(c)) out.push({ path: `${base}/extensions`, message: `extension code ${c} redefines a core code` });
  for (const code of codes) {
    if (CORE.test(code) && !core.has(code)) out.push({ path: `${base}/${code}`, message: `${code} is not a registered SEVS Core code; extend with a namespaced code such as ns:${code} and declare it under extensions` });
    else if (code.includes(":") && !declared.has(code)) out.push({ path: `${base}/${code}`, message: `${code} is namespaced but not declared under extensions` });
  }
}

/** Value rules by measurement type, for one assessed criterion. `scale` is the entry's effective scale. */
function checkValue(e: Record<string, any>, scale: string, path: string, out: Issue[]) {
  if (!(scale in SCALES)) return void out.push({ path, message: `unsupported scale ${scale}; use ordinal-5 or ordinal-8` });
  const v = e.value;
  const type: string = e.type ?? (typeof v === "boolean" ? "boolean" : Number.isInteger(v) && !e.unit ? "ordinal" : typeof v === "number" && e.unit ? "ratio" : isObj(v) ? "interval" : "?");
  const bad = (m: string) => out.push({ path, message: m });
  switch (type) {
    case "ordinal":
      if (!Number.isInteger(v) || v < 1 || v > SCALES[scale]!) bad(`ordinal value must be an integer from 1 to ${SCALES[scale]} on ${scale}, got ${JSON.stringify(v)}`);
      break;
    case "ratio": case "duration": case "monetary-rate":
      if (!fin(v) || v < 0) bad(`${type} value must be a finite, non-negative number`);
      if (!e.unit) bad(`${type} needs a unit`);
      break;
    case "percentage": if (!fin(v) || v < 0 || v > 100) bad("percentage must be a finite number from 0 to 100"); break;
    case "probability": if (!fin(v) || v < 0 || v > 1) bad("probability must be a finite number from 0 to 1"); break;
    case "timestamp": if (typeof v !== "string" || !ISO.test(v) || Number.isNaN(Date.parse(v)) || (v.length === 10 && new Date(v).toISOString().slice(0, 10) !== v)) bad("timestamp must be an ISO 8601 date or date-time"); break;
    case "boolean": if (typeof v !== "boolean") bad("boolean value must be true or false"); break;
    case "categorical": if (typeof v !== "string" || !v) bad("categorical value must be a non-empty string"); break;
    case "interval":
      if (!isObj(v) || !fin(v.min) || !fin(v.max) || v.min > v.max) bad("interval value must be {min, max}, both finite, with min <= max");
      if (!e.unit) bad("interval needs a unit");
      break;
    default: bad("state the measurement type: the value alone does not say what it is");
  }
}

export function checkAssessment(doc: unknown, vocab: Vocabulary): Issue[] {
  const out: Issue[] = [];
  const s = isObj(doc) && isObj(doc.sevs) ? doc.sevs : undefined;
  if (!s) return out;
  if (typeof s.version === "string" && !s.version.startsWith(SUPPORTED_VERSION)) out.push({ path: "/sevs/version", message: `unsupported SEVS version ${s.version}; this validator reads ${SUPPORTED_VERSION}.x` });
  const scale = s.scale ?? DEFAULT_SCALE;
  if (!(scale in SCALES)) out.push({ path: "/sevs/scale", message: `unsupported scale ${scale}; use ordinal-5 or ordinal-8` });
  const crit = isObj(s.criteria) ? s.criteria : {};
  const ass = isObj(s.assessments) ? s.assessments : {};
  checkCodes([...Object.keys(crit), ...Object.keys(ass)], s.extensions, vocab, "/sevs/criteria", out);
  for (const code of Object.keys(crit)) if (code in ass) out.push({ path: `/sevs/criteria/${code}`, message: `${code} is in both criteria and assessments; keep one` });
  for (const [group, entries] of [["criteria", crit], ["assessments", ass]] as const)
    for (const [code, entry] of Object.entries(entries)) {
      const path = `/sevs/${group}/${code}`;
      if (Number.isInteger(entry)) checkValue({ value: entry }, scale, path, out);
      else if (isObj(entry) && "value" in entry) checkValue(entry, entry.scale ?? scale, path, out);
    }
  return out;
}

export function checkProfile(doc: unknown, vocab: Vocabulary): Issue[] {
  const out: Issue[] = [];
  const p = isObj(doc) && isObj(doc.sevs_profile) ? doc.sevs_profile : undefined;
  if (!p) return out;
  if (typeof p.version === "string" && !p.version.startsWith(SUPPORTED_VERSION)) out.push({ path: "/sevs_profile/version", message: `unsupported SEVS version ${p.version}` });
  checkCodes(Object.keys(isObj(p.criteria) ? p.criteria : {}), p.extensions, vocab, "/sevs_profile/criteria", out);
  return out;
}

export function checkDecision(doc: unknown): Issue[] {
  const out: Issue[] = [];
  const d = isObj(doc) && isObj(doc.sevs_decision) ? doc.sevs_decision : undefined;
  if (!d || !Array.isArray(d.ranking)) return out;
  if (typeof d.version === "string" && !d.version.startsWith(SUPPORTED_VERSION)) out.push({ path: "/sevs_decision/version", message: `unsupported SEVS version ${d.version}` });
  const refs = new Set<string>();
  let last = 0;
  d.ranking.forEach((r: any, i: number) => {
    const p = `/sevs_decision/ranking/${i}`;
    if (!isObj(r)) return;
    if (refs.has(r.ref)) out.push({ path: p, message: `${r.ref} is ranked twice` });
    refs.add(r.ref);
    if (typeof r.rank === "number") {
      if (r.rank < last) out.push({ path: p, message: "ranking must be listed in rank order (ties share a rank)" });
      last = r.rank;
    }
  });
  return out;
}

export type Result = { ok: boolean; kind: Kind | undefined; errors: Issue[] };

/** Schema check first, then the semantic rules the schema cannot express. */
export async function validateDoc(doc: unknown, kind?: Kind): Promise<Result> {
  const k = kind ?? detectKind(doc);
  if (!k) return { ok: false, kind: undefined, errors: [{ path: "/", message: `not a SEVS document: expected one of the top-level keys ${Object.values(KINDS).join(", ")}` }] };
  if (!(isObj(doc) && KINDS[k] in doc)) return { ok: false, kind: k, errors: [{ path: "/", message: `a ${k} has the top-level key ${KINDS[k]}` }] };
  const vocab = await loadVocabulary();
  let errors: Issue[] = k === "vocabulary" ? checkVocabulary(doc) : (validateSchema(await loadSchema(k), doc) as SchemaError[]);
  if (!errors.length) errors = k === "assessment" ? checkAssessment(doc, vocab) : k === "profile" ? checkProfile(doc, vocab) : k === "decision" ? checkDecision(doc) : errors;
  return { ok: errors.length === 0, kind: k, errors };
}

// ---- Compact notation: [SEVS IMP5 URG4 EFF2] (ordinal-5) and [SEVS/8 IMP7 URG6 EFF3] (ordinal-8) ----

const TOKEN = String.raw`(?:[a-z][a-z0-9-]*:)?[A-Z]{3}(?:[1-8]|[?!-])`;
export const COMPACT = new RegExp(String.raw`^\[SEVS(?:/(5|8))?((?: ${TOKEN})+)\]\s+`);

export type Compact = { scale: string; criteria: Record<string, number | { status: Status }>; prefix: string; title: string };

export function parseCompact(text: string, vocab?: Vocabulary): Compact {
  const m = COMPACT.exec(text);
  if (!m) throw new Error("no SEVS Compact prefix: expected [SEVS CODE<level> …] or [SEVS/8 CODE<level> …] followed by a space");
  const scale = `ordinal-${m[1] ?? "5"}`;
  const max = SCALES[scale]!;
  const criteria: Compact["criteria"] = {};
  const core = vocab && new Set(vocab.criteria.map((c) => c.code));
  for (const tok of m[2]!.trim().split(" ")) {
    const code = tok.slice(0, -1);
    const last = tok.at(-1)!;
    if (code in criteria) throw new Error(`duplicate criterion ${code}`);
    if (core && CORE.test(code) && !core.has(code)) throw new Error(`${code} is not a registered SEVS Core code`);
    if (/\d/.test(last)) {
      if (Number(last) > max) throw new Error(`${code}${last} is outside ${scale} (1 to ${max})`);
      criteria[code] = Number(last);
    } else criteria[code] = { status: (Object.entries(STATUS_MARK).find(([, mk]) => mk === last)![0]) as Status };
  }
  return { scale, criteria, prefix: m[0].trimEnd(), title: text.slice(m[0].length) };
}

const level = (code: string, v: number, scale: string): number => {
  if (!Number.isInteger(v) || v < 1 || v > SCALES[scale]!) throw new Error(`${code} is ${v}: Compact carries whole levels 1 to ${SCALES[scale]} on ${scale}, so it cannot be written`);
  return v;
};

/** Format the ordinal and status entries of an assessment as a Compact prefix; refuses entries Compact cannot carry. */
export function formatCompact(doc: any): string {
  const s = doc?.sevs;
  const scale = s?.scale ?? DEFAULT_SCALE;
  if (!(scale in SCALES)) throw new Error(`Compact carries ordinal-5 or ordinal-8, not ${scale}`);
  const toks: string[] = [];
  const entries = { ...(s.criteria ?? {}), ...(s.assessments ?? {}) } as Record<string, any>;
  for (const [code, e] of Object.entries(entries)) {
    if (Number.isInteger(e)) toks.push(`${code}${level(code, e, scale)}`);
    else if (isObj(e) && e.status) toks.push(`${code}${STATUS_MARK[e.status as Status]}`);
    else if (isObj(e) && Number.isInteger(e.value) && !e.unit && (e.type ?? "ordinal") === "ordinal" && (e.scale ?? scale) === scale) toks.push(`${code}${level(code, e.value, scale)}`);
    else throw new Error(`${code} is not an ordinal value on ${scale} (or a status), so Compact cannot carry it; use Structured`);
  }
  if (!toks.length) throw new Error("no criteria to write");
  return `[SEVS${scale === "ordinal-8" ? "/8" : ""} ${toks.join(" ")}]`;
}

// ---- Braille Tally display: a cell is a display of one SEVS criterion on ordinal-8 ----

/** Informative map from ordinal-5 to the eight tally levels. Lossy: assess on ordinal-8 where the tally matters. */
export const ORDINAL5_TO_8: Record<number, number> = { 1: 1, 2: 3, 3: 4, 4: 6, 5: 8 };

/**
 * The tally level (1 to 8) of one ordinal value: the value itself on ordinal-8, mapped from ordinal-5, and flipped (9 - level)
 * when the profile's preference for the criterion is `minimize`, so a taller column always means "sooner" or "better".
 */
export function tallyLevel(value: number, scale: string, preference: "maximize" | "minimize"): number {
  const max = SCALES[scale];
  if (!max || !Number.isInteger(value) || value < 1 || value > max) throw new Error(`${value} is not on ${scale}`);
  const level = scale === "ordinal-8" ? value : ORDINAL5_TO_8[value]!;
  return preference === "minimize" ? 9 - level : level;
}

export function tallyLevels(assessment: any, profile: any, axes: string[]): number[] {
  const s = assessment?.sevs;
  const p = profile?.sevs_profile;
  if (!s || !p) throw new Error("needs an assessment and a profile");
  const scale = s.scale ?? DEFAULT_SCALE;
  return axes.map((code) => {
    const e = { ...(s.criteria ?? {}), ...(s.assessments ?? {}) }[code];
    const pref = p.criteria?.[code]?.preference;
    if (!pref) throw new Error(`profile ${p.name} states no preference for ${code}: the flip cannot be decided`);
    if (e === undefined) throw new Error(`${code} is not assessed`);
    if (isObj(e) && e.status) throw new Error(`${code} is ${e.status}: a tally cell cannot be drawn for it (unknown is not low)`);
    const value = isObj(e) ? e.value : e;
    const eScale = isObj(e) && e.scale ? e.scale : scale;
    if (isObj(e) && e.type && e.type !== "ordinal") throw new Error(`${code} is ${e.type}: only ordinal values have a tally cell`);
    return tallyLevel(value as number, eScale, pref);
  });
}
