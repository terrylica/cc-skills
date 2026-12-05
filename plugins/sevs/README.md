# sevs

**SEVS Core**, the Software Engineering Evaluation Vocabulary Standard, version 0.1.0: a shared, extensible, machine-readable vocabulary for evaluating software engineering artifacts, for people and for AI coding agents.

> **SEVS is a proposal, not an outside industry standard.** It is the v0.1.0 text proposed in a ChatGPT conversation with the repository's owner. No standards body publishes it. Where it relies on another convention (MCDA, JSON Schema, git trailers, Conventional Commits), [the specification](./spec/SPECIFICATION.md#11-references-for-claims-about-outside-standards) quotes the source.

The principle: **standardise the language of evaluation, decentralise its application.** Every agent reads `IMP` and `EFF` the same way; each project chooses its criteria, weights and method.

```
[SEVS IMP5 URG4 EFF2] Fix token expiration
```

That is the Compact display notation of the proposal. A profile chooses where it appears; it is not a default for titles, and a repository that uses the Braille Tally keeps its titles as the glyph alone, with the SEVS codes in the body.

## What the plugin gives you

| Part | What it is |
| --- | --- |
| [`spec/SPECIFICATION.md`](./spec/SPECIFICATION.md) | The normative text: vocabulary, measurement semantics, the three notations, the extension mechanism, profiles, decision records, the relation to the Braille Tally |
| [`vocabulary.yaml`](./vocabulary.yaml), [`spec/VOCABULARY.md`](./spec/VOCABULARY.md) | The 56 Core criteria in seven domains (A to G), each with its code and standard question; the Markdown is generated from the YAML |
| [`schemas/`](./schemas/) | JSON Schema 2020-12 for an assessment, a profile and a decision record |
| [`scripts/sevs.ts`](./scripts/sevs.ts) | `validate`, `compact`, `vocab`, `levels` and `spec`, over [`lib/sevs.ts`](./lib/sevs.ts) (no dependencies) |
| [`examples/`](./examples/) | One valid file of each kind |
| Skill `sevs` | How an agent uses it |

## Measurement in one screen

- A value is the **magnitude** of the named property: `EFF5` is much work, not good work.
- `unknown`, `unavailable` and `not-applicable` are kept apart, and none of them is a low value.
- The scale is declared: `ordinal-5` by default, `ordinal-8` for Braille Tally users.
- Extend with namespaced codes (`quant:FCT`); a Core code is never redefined.

## With the Braille Tally

A [Braille Tally](../braille-tally/README.md) cell is a display of one SEVS criterion on `ordinal-8`, flipped to `9 − value` where the profile's preference for the criterion is `minimize` (effort 2 is shown as level 7). The axes are never merged. This plugin changes nothing in `braille-tally`.

```bash
bun scripts/sevs.ts levels examples/assessment.yaml examples/profile.yaml --axes IMP,URG,EFF   # 8 6 7
```

## Out of scope

A particular project's profile, and the per-artifact criteria for issues, pull requests or documents, belong to the project that uses them. The proposal's artifact table gives starting points only, and this plugin does not adopt it.

## Tests

```bash
cd plugins/sevs && bun test tests
```

The marketplace gate (`moon run repo:check`) runs them with the rest.
