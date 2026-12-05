// A small JSON Schema (2020-12 subset) validator with no dependencies, so the plugin installs with nothing to fetch.
// It supports exactly the keywords the SEVS schemas use and THROWS on any other assertion keyword, so a schema can
// never silently pass because a keyword was ignored. The schemas stay standard 2020-12: any full validator accepts them.

export type Schema = { [k: string]: unknown };
export type SchemaError = { path: string; message: string };

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "$defs", "title", "description", "default", "examples"]);
const SUPPORTED = new Set([
  "$ref", "type", "enum", "const", "properties", "required", "additionalProperties", "patternProperties", "propertyNames",
  "items", "minItems", "uniqueItems", "minimum", "maximum", "exclusiveMinimum", "minLength", "pattern", "oneOf", "anyOf", "allOf", "not",
  ...ANNOTATIONS,
]);

export function unsupportedKeywords(schema: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) schema.forEach((s) => unsupportedKeywords(s, found));
  else if (schema && typeof schema === "object") {
    for (const [k, v] of Object.entries(schema)) {
      if (!SUPPORTED.has(k) && !["properties", "patternProperties", "$defs"].includes(k)) found.add(k);
      if (k === "properties" || k === "patternProperties" || k === "$defs") Object.values(v as object).forEach((s) => unsupportedKeywords(s, found));
      else if (!ANNOTATIONS.has(k) && k !== "enum" && k !== "const" && k !== "required") unsupportedKeywords(v, found);
    }
  }
  return found;
}

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v === "number" ? "number" : typeof v;
// NaN and Infinity are not JSON numbers; a YAML .nan or .inf must not pass as one.
const isType = (v: unknown, t: string) => (t === "number" ? typeof v === "number" && Number.isFinite(v) : typeOf(v) === t);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function resolve(root: Schema, ref: string): Schema {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}: only local #/ pointers`);
  let cur: unknown = root;
  for (const part of ref.slice(2).split("/")) cur = (cur as Schema)?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  if (!cur || typeof cur !== "object") throw new Error(`unresolvable $ref ${ref}`);
  return cur as Schema;
}

export function validate(root: Schema, data: unknown): SchemaError[] {
  const bad = unsupportedKeywords(root);
  if (bad.size) throw new Error(`schema uses keywords this validator does not implement: ${[...bad].join(", ")}`);
  const errors: SchemaError[] = [];
  walk(root, root, data, "", errors);
  return errors;
}

function walk(root: Schema, s: Schema, v: unknown, path: string, out: SchemaError[]): void {
  const err = (message: string) => out.push({ path: path || "/", message });
  if (typeof s.$ref === "string") walk(root, resolve(root, s.$ref), v, path, out);
  if ("const" in s && !same(v, s.const)) err(`must be ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e) => same(e, v))) err(`must be one of ${JSON.stringify(s.enum)}`);
  if (s.type !== undefined) {
    const ts = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!ts.some((t) => isType(v, t))) { err(`must be of type ${ts.join(" or ")}, not ${typeOf(v)}`); return; }
  }
  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) err(`must be >= ${s.minimum}`);
    if (typeof s.maximum === "number" && v > s.maximum) err(`must be <= ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) err(`must be > ${s.exclusiveMinimum}`);
  }
  if (typeof v === "string") {
    if (typeof s.minLength === "number" && v.length < s.minLength) err(`must have at least ${s.minLength} characters`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(v)) err(`must match ${s.pattern}`);
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) err(`must have at least ${s.minItems} items`);
    if (s.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) err("items must be unique");
    if (s.items && typeof s.items === "object") v.forEach((x, i) => walk(root, s.items as Schema, x, `${path}/${i}`, out));
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const r of (s.required as string[] | undefined) ?? []) if (!(r in o)) err(`is missing required property "${r}"`);
    const props = (s.properties as Record<string, Schema> | undefined) ?? {};
    const pats = Object.entries((s.patternProperties as Record<string, Schema> | undefined) ?? {});
    for (const [k, x] of Object.entries(o)) {
      const sub = `${path}/${k}`;
      let matched = false;
      if (k in props) { matched = true; walk(root, props[k]!, x, sub, out); }
      for (const [p, ps] of pats) if (new RegExp(p, "u").test(k)) { matched = true; walk(root, ps, x, sub, out); }
      if (s.propertyNames && walkQuiet(root, s.propertyNames as Schema, k).length) out.push({ path: sub, message: `property name "${k}" is not allowed` });
      if (!matched) {
        if (s.additionalProperties === false) out.push({ path: sub, message: "is not an allowed property" });
        else if (s.additionalProperties && typeof s.additionalProperties === "object") walk(root, s.additionalProperties as Schema, x, sub, out);
      }
    }
  }
  for (const key of ["allOf"] as const) for (const sub of (s[key] as Schema[] | undefined) ?? []) walk(root, sub, v, path, out);
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => walkQuiet(root, sub as Schema, v).length === 0)) err("matches none of the allowed shapes (anyOf)");
  if (Array.isArray(s.oneOf)) {
    const n = s.oneOf.filter((sub) => walkQuiet(root, sub as Schema, v).length === 0).length;
    if (n !== 1) err(`must match exactly one allowed shape (oneOf), matches ${n}`);
  }
  if (s.not && walkQuiet(root, s.not as Schema, v).length === 0) err("matches a shape that is not allowed");
}

function walkQuiet(root: Schema, s: Schema, v: unknown): SchemaError[] {
  const out: SchemaError[] = [];
  walk(root, s, v, "", out);
  return out;
}
