# sevs Plugin

> SEVS Core v0.1.0: a proposed shared vocabulary for evaluating software engineering artifacts, its JSON Schemas and a validator. A proposal, never described as an outside standard.

**Hub**: [Root CLAUDE.md](../../CLAUDE.md) | **Sibling**: [braille-tally CLAUDE.md](../braille-tally/CLAUDE.md)

## Files

| File | Role |
| --- | --- |
| [`spec/SPECIFICATION.md`](./spec/SPECIFICATION.md) | **SSoT of the semantics**, and the only place outside-standard claims live, each with a verbatim quote |
| [`vocabulary.yaml`](./vocabulary.yaml) | **SSoT of the registry**: 56 codes in domains A to G |
| [`spec/VOCABULARY.md`](./spec/VOCABULARY.md) | Generated from the YAML by `bun scripts/vocabulary-markdown.ts`; a test fails on drift, never edit by hand |
| [`schemas/*.schema.json`](./schemas/) | Assessment, profile, decision record (JSON Schema 2020-12) |
| [`lib/sevs.ts`](./lib/sevs.ts) | Semantic rules, Compact notation, tally levels |
| [`lib/jsonschema.ts`](./lib/jsonschema.ts) | Dependency-free validator for the schema subset used; throws on any other keyword |
| [`scripts/sevs.ts`](./scripts/sevs.ts) | CLI; `spec` prints its commands as JSON |
| [`tests/sevs.test.ts`](./tests/sevs.test.ts) | `bun test tests` from this directory; also collected by `moon run repo:test` |

## Invariants

- **A value is a magnitude, never a verdict.** The preferred direction lives only in a profile's `preference`.
- **Unknown, unavailable and not-applicable are statuses, never values**, and no code path substitutes a default.
- **Core codes are three capital letters and are never redefined.** Extensions are `namespace:ABC`, declared before use. Changing a Core meaning is a major version; adding a code is a minor one.
- **No Core `SIM`.** Simplicity is derived by the profile, and tests keep it out of the registry.
- **Adding a keyword to a schema needs the same keyword in `lib/jsonschema.ts`** (and a test); the validator refuses what it does not implement, so a schema never passes silently.
- **Braille Tally is a display, not a dependency.** `lib/` imports nothing from `braille-tally`; only a test does. Do not edit `braille-tally`'s rules or guards from here. The flip is `9 − value` where preference is `minimize`; the ordinal-5 map is informative and lossy.
- **A claim about an outside standard needs a verbatim quote and a URL fetched in the session that adds it** (the pr-evidence-standard skill). Today: MCDA and ISPOR, JSON Schema, git trailers, Conventional Commits; no others.
- **Nothing personal:** no names, clients or projects in examples. A project's own profile and per-artifact criteria live in that project.
