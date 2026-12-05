---
name: sevs
description: SEVS Core, the Software Engineering Evaluation Vocabulary Standard v0.1.0 (a proposal, not an industry standard) - a shared vocabulary of 56 evaluation criteria (IMP importance, URG urgency, EFF effort, CPX complexity, RSK risk, CNF confidence ...), measurement semantics (a value is a magnitude; unknown, unavailable and not-applicable are kept apart; ordinal-5 default, ordinal-8 for Braille Tally), three notations (Compact [SEVS IMP5 URG4 EFF2], Structured, Extended), namespaced extensions, JSON Schemas for an assessment, a profile and a decision record, and a validator CLI. Use when assessing or ranking issues, PRs, commits, releases, docs or agent tasks with shared criteria, validating a SEVS file, or relating a Braille Tally cell to a criterion. TRIGGERS - SEVS, evaluation vocabulary, assessment criteria, IMP URG EFF, ordinal-5, ordinal-8, SEVS assessment, SEVS profile, SEVS decision record, compact notation, evaluation codes.
allowed-tools: Bash, Read
---

# SEVS Core

> **Self-Evolving Skill**: This skill improves through use. If a rule below proves wrong, the vocabulary needs a correction or a command fails: fix this file, `spec/SPECIFICATION.md`, `vocabulary.yaml` and the tests at once, don't defer. Only update for real, reproducible issues.

SEVS standardises the **language of evaluation**, and leaves its application to each project. **It is a proposal from a conversation, not an outside industry standard.** Read [`spec/SPECIFICATION.md`](../../spec/SPECIFICATION.md) for the normative text; this page is how to use it.

## The five rules to keep

1. **A value is a magnitude, never a verdict.** `EFF5` is much work, `RSK5` is high risk. Which direction is better is stated by a profile's `preference`.
2. **Unknown is not low.** `unknown`, `unavailable` and `not-applicable` are statuses, not values, and nothing substitutes a default for one.
3. **State the scale.** `ordinal-5` is the default; `ordinal-8` is the Braille Tally's scale. A `6` is invalid until `ordinal-8` is declared.
4. **Never redefine a Core code.** Extend with a declared, namespaced code (`quant:FCT`).
5. **Don't merge the axes.** Rank with Pareto fronts or another non-compensatory method; weights belong only to the methods that need them.

## Commands

```bash
SEVS="$(cc-plugin-root sevs)/scripts/sevs.ts"
bun "$SEVS" vocab                       # every criterion and its question
bun "$SEVS" vocab EFF                   # one criterion, as JSON
bun "$SEVS" validate assessment.yaml    # schema + semantic rules; the kind is read from the top-level key
bun "$SEVS" compact parse "[SEVS IMP5 URG4 EFF2] Fix token expiry"
bun "$SEVS" compact format assessment.yaml        # [SEVS/8 IMP8 URG6 EFF2 …]; an invalid assessment is refused
bun "$SEVS" levels assessment.yaml profile.yaml --axes IMP,URG,EFF   # 8 6 7, for braille-tally
bun "$SEVS" spec                        # the command set as JSON
```

`validate` exits 0 when valid and 1 when not, printing each error with its path. Examples to copy are in [`examples/`](../../examples/).

## Choosing what to write

| You have | Write |
| --- | --- |
| A line of text where the profile allows it | Compact: `[SEVS IMP5 URG4 EFF2] Fix token expiry`. Not a default for titles: where a Braille Tally title rule applies, the title is the glyph alone and the SEVS codes go in the body |
| An assessment a program reads | Structured (`sevs:` with `criteria`) |
| One that must be defended later | Extended (`assessments` with `basis`, `confidence`, `rationale`, `evidence`, `provenance`) |
| A commit | Conventional Commits subject plus `SEVS-` trailers ([spec 5.4](../../spec/SPECIFICATION.md#54-on-a-commit)) |
| A ranking of several artifacts | A decision record (`sevs_decision`) that names the profile and method |

## With the Braille Tally

A tally cell displays one criterion on `ordinal-8`, shown as `9 − value` where the profile's preference is `minimize` (`EFF` 2 is level 7). Cells are never merged. Use `sevs levels` to get the numbers and `braille-tally tally` to draw them. Details in [spec section 9](../../spec/SPECIFICATION.md#9-relation-to-the-braille-tally). SEVS does not change the Braille Tally's rules or guards.

## Post-Execution Reflection

After using this skill, check before closing the task:

1. **Did a validator error mislead, or a valid document fail?** Reproduce it as a test in `tests/sevs.test.ts` and fix `lib/sevs.ts` or the schema together with the specification.
2. **Did an assessment need a criterion Core does not have?** Declare a namespaced extension first; propose promotion only if several projects need it.
3. **Did a value get read as a verdict, or a status as a low value?** Tighten the wording of the rule that allowed it in `spec/SPECIFICATION.md` section 4.
