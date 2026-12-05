# SEVS Core specification

**Software Engineering Evaluation Vocabulary Standard, version 0.1.0 (proposed).**

## 1. Status and scope

**SEVS is a proposal, not an industry standard.** It is a name and a specification proposed in a ChatGPT conversation with the repository's owner, whose v0.1.0 text this plugin turns into files; no standards body publishes or maintains it, and nothing outside this repository adopts it. Its parts that restate other work say so in section 11, with the source quoted.

SEVS standardises the **language of evaluation**: what each criterion means, which way a number points, what a missing value means, and how an assessment is written down. It does not say which criteria to use, how to weigh them or which method to rank with: a profile (section 7) and a decision record (section 8) carry those choices. The same vocabulary can then describe an issue, a pull request, a commit, a release, a document or an agent's task, while each project keeps its own policy.

The words MUST, SHOULD and MAY are used as in RFC 2119. The normative parts are sections 3 to 6 and 10; sections 7 and 8 define the shape of two records and leave their content to the project; section 9 is the relation to the Braille Tally; section 11 is the evidence for every claim about an outside standard.

## 2. Components

| Component | Responsibility | Where it lives |
| --- | --- | --- |
| SEVS Core | The registered vocabulary and its semantic definitions | [`vocabulary.yaml`](../vocabulary.yaml), [`VOCABULARY.md`](./VOCABULARY.md) |
| SEVS Schema | Machine-readable structure of the three records | [`schemas/`](../schemas/) |
| SEVS Profile | One project's criteria, preferences, weights and policies | a `sevs_profile` document |
| SEVS Assessment | The evaluation of one artifact | a `sevs` document, or a Compact prefix |
| SEVS Decision Record | The method, trade-offs, ranking and resulting decision | a `sevs_decision` document |

SEVS sits beside, and does not replace, the conventions it meets (section 11 quotes each): the decision methods of **MCDA** are what a profile selects among; **JSON Schema** is the language of the three schemas; **git trailers** and **Conventional Commits** footers carry an assessment on a commit.

## 3. The vocabulary

Core has **56 criteria** in seven domains. [`vocabulary.yaml`](../vocabulary.yaml) is the registry; [`VOCABULARY.md`](./VOCABULARY.md) is generated from it and lists every code with its standard evaluation question.

| Domain | Name | Codes |
| --- | --- | --- |
| A | Value and significance | IMP VAL RCH ALN PNL OPP LRN |
| B | Time and urgency | URG COD DUR AGE DDL |
| C | Implementation and resource requirements | EFF CPX CST RES FRI AUT HUM |
| D | Risk and safety | RSK SEV LIK EXP RRD REV BLR SEC CMP |
| E | Dependencies and execution readiness | DEP RDY CPL IND PAR CRT |
| F | Software engineering quality | COR REL MNT TST PER SCL EXT DEB ROB OBS PRT REU INT |
| G | Knowledge and epistemic quality | CNF EVD UNC CLR COV ACC FRS TRC RPD |

Rules:

1. A Core code is **three capital letters** and is registered in `vocabulary.yaml`. A code that looks like a Core code but is not registered is invalid (extend with a namespaced code, section 6).
2. A criterion's meaning is its name and its **standard evaluation question**. An implementation MUST NOT redefine either; it MAY narrow the question's scope in a profile or a rationale, never its meaning.
3. An assessor evaluates only the criteria relevant to the artifact and the decision. No assessment is required to cover the vocabulary.
4. There is **no Core code for Simplicity** (`SIM`). It overlaps complexity and effort, so a consumer derives it, for example from the inverse of `CPX` or `EFF`, and the profile says which; the two are not treated as interchangeable.
5. Dependencies between artifacts are stored explicitly as relations. The dependency scores (`DEP`, `CPL`, `IND`) describe them and never replace them.
6. Domain G exists so that an agent can evaluate the quality of the information it decides on, not only the software.

## 4. Measurement semantics

**A value is the magnitude of the named property, never a judgement of whether that property is good.** `EFF5` is much work, `RSK5` is high risk, `CNF5` is high confidence. No consumer may read `EFF5` as "excellent effort" or `RSK5` as "excellent safety". Which direction is preferable belongs to the profile (section 7).

### 4.1 Declared scales

A measurement is on a **declared scale**. The default is `ordinal-5`; `ordinal-8` is the scale of the Braille Tally (section 9). Where a value could be on either, the scale MUST be stated: an assessment states it once (`scale`) and an entry MAY override it. An ordinal value outside its scale is invalid, so a `6` is an error until `ordinal-8` is declared.

| `ordinal-5` | Magnitude | `ordinal-8` | Magnitude |
| --- | --- | --- | --- |
| `1` | Very low | `1` | Lowest |
| `2` | Low | `2` to `7` | Increasing |
| `3` | Moderate | `8` | Highest |
| `4` | High | | |
| `5` | Very high | | |

The `ordinal-8` levels are ordered, with `1` the lowest magnitude and `8` the highest; unlike `ordinal-5` they carry no names, because eight named steps would not stay stable between assessors.

### 4.2 Measurement types

A criterion is not restricted to an ordinal scale.

| Type | Value | Needs | Example |
| --- | --- | --- | --- |
| `ordinal` | integer within the scale | the scale | `IMP: 5` |
| `ratio` | non-negative number | `unit` | `EFF: 12 person-hours` |
| `percentage` | 0 to 100 | | `AUT: 90` |
| `probability` | 0 to 1 | | `LIK: 0.15` |
| `monetary-rate` | non-negative number | `unit` | `COD: 500 CAD/day` |
| `duration` | non-negative number | `unit` | `DUR: 4 hours` |
| `timestamp` | ISO 8601 date or date-time | | `DDL: 2027-01-15` |
| `boolean` | `true` or `false` | | a prerequisite is satisfied |
| `categorical` | a non-empty string | | a risk class |
| `interval` | `{min, max}` with `min <= max` | `unit` | an estimate of 4 to 8 hours |

A measurement SHOULD carry its scale or unit wherever there is ambiguity. A value given without a `type` is read as ordinal when it is an integer without a unit, as `ratio` when it is a number with a unit, as `boolean` or `interval` by its shape, and is otherwise invalid.

### 4.3 Missing values

An entry is either a value or a **status**, never both and never neither:

| Status | Meaning |
| --- | --- |
| `unknown` | The property applies and has a value that nobody has determined |
| `unavailable` | The value exists but cannot be obtained now, for example the data is behind a gate |
| `not-applicable` | The property does not apply to this artifact |

The three are kept apart from each other and from every value. **Unknown importance MUST NOT be read as low importance**, and a consumer MUST NOT substitute a default for a status. A status MAY carry a `reason`.

### 4.4 What an extended entry may add

| Field | Meaning |
| --- | --- |
| `basis` | `measured`, `estimate`, `assumption` or `judgment`: a measured fact, an estimate, an assumption and a subjective judgment are different things and MUST NOT be presented as the same |
| `confidence` | the assessor's confidence in this entry, 1 to 5 (`ordinal-5`) |
| `rationale`, `evidence` | why, and a list of references that support it |

An assessment states its **perspective**: `prospective` (before the work), `retrospective` (after it) or `current-state` (of what exists now). The same artifact may carry all three.

## 5. Notations

One assessment has three representations; they carry the same vocabulary and differ in how much they carry.

| Notation | Purpose | Example |
| --- | --- | --- |
| Compact | Human scanning, where a profile puts it | `[SEVS IMP5 URG4 EFF2]` |
| Structured | Machine consumption | YAML or JSON |
| Extended | Evidence and decision traceability | a Structured document with `assessments` |

### 5.1 Compact

A prefix at the start of a line of text, followed by a space: `[SEVS IMP5 URG5 EFF1] Fix authentication bypass`. This is the display notation of the v0.1.0 proposal, and it is not a default for titles: **a profile chooses where Compact appears, if anywhere.** Where a Braille Tally title rule applies (a repository whose issue titles start with a tally, glyph alone), the title carries the tally and the SEVS codes go in the body or a structured field; Compact is for places with no such rule. The grammar:

```
^\[SEVS(?:/(5|8))?((?: (?:[a-z][a-z0-9-]*:)?[A-Z]{3}(?:[1-8]|[?!-]))+)\]\s+
```

- `[SEVS …]` is `ordinal-5`; `[SEVS/8 …]` is `ordinal-8`. A level above the scale is invalid.
- Each token is a code and one level digit, or a status mark: `?` unknown, `!` unavailable, `-` not applicable.
- A parser MUST verify that Core codes are registered and MUST reject a duplicated criterion.
- Compact carries ordinal values and statuses only. A criterion with a unit, a type other than ordinal or a second scale needs Structured, and a writer MUST refuse it rather than drop it.
- A writer MUST validate the levels against the declared scale before writing: a level outside it, or not a whole number, is refused, not emitted.
- Compact is a display format. It is not a query language of any host that shows it.

### 5.2 Structured

The minimal machine-readable form, validated by [`assessment.schema.json`](../schemas/assessment.schema.json):

```yaml
sevs:
  version: "0.1.0"
  scale: ordinal-5
  perspective: prospective
  criteria:
    IMP: 5
    URG: 4
    EFF: 2
    CNF: { status: unknown }
```

### 5.3 Extended

The same document with `assessments` in place of, or beside, `criteria`, so each criterion carries its own scale or unit, `basis`, `confidence`, `rationale` and `evidence`, and the document carries `subject`, `context` and `provenance` (assessor, `assessed_at`, `review_required`). A criterion MUST appear in only one of `criteria` and `assessments`. [`examples/assessment-extended.yaml`](../examples/assessment-extended.yaml) is a complete one.

### 5.4 On a commit

A commit keeps its Conventional Commits subject and carries the assessment in trailers (section 11 quotes both conventions):

```
fix(auth): resolve token expiration race condition

Refs: #1023
SEVS-Version: 0.1.0
SEVS-Scale: ordinal-5
SEVS-Assessment: retrospective
SEVS-RSK: 2
SEVS-CPX: 3
SEVS-CNF: 4
```

A trailer is `SEVS-` and the code, with a value that is a level on the declared scale or a status word. A namespaced code is written `SEVS-<namespace>-<CODE>`. `git log -1 --format=%B | git interpret-trailers --parse` reads them.

### 5.5 Differences from the v0.1.0 text

The proposal's text is the base. These are additions or changes made when writing this specification, listed so that a reader can tell them from the original:

| Item | Proposal | This specification |
| --- | --- | --- |
| Compact header and grammar | `[SEVS …]` with levels 1 to 5 only | also `[SEVS/8 …]` with levels 1 to 8, status marks `?` `!` `-`, and namespaced tokens; the proposal's examples still parse |
| Where Compact appears | "Titles and human scanning" | a profile chooses; not a default for titles (section 5.1) |
| Trailers | `SEVS-Version`, `SEVS-<CODE>`, `SEVS-Assessment` | adds `SEVS-Scale` and the form `SEVS-<namespace>-<CODE>` |
| `ordinal-8` | named as a scale of the Braille Tally users | defined in section 4.1 with its level wording |
| Extension declaration | `code`, `name`, optionally `question` and `unit` | `question` is required; extension codes are `namespace:` and three capitals |
| Tally display | not in the proposal | section 9, including the informative ordinal-5 map (1, 3, 4, 6, 8) |
| Criteria per artifact, example profiles | tables of suggestions | not adopted |

## 6. Extension mechanism

A project that needs a parameter Core does not have defines an **extension** and MUST NOT change a Core code.

- An extension code is `<namespace>:<CODE>`: a lowercase namespace that may contain digits and hyphens, a colon and **three capital letters**, for example `quant:FCT`.
- It is declared before use, in the `extensions` of the document that uses it, with a `code`, a `name`, a `question` and optionally a `unit`:

```yaml
extensions:
  quant.forecastability:
    code: "quant:FCT"
    name: Forecastability
    question: To what extent can the target variable be forecast with useful accuracy?
  infra.recovery_time:
    code: "infra:RTO"
    name: Estimated Recovery Time
    question: How long until service is restored?
    unit: minutes
```

- Because the namespace is part of the code, an extension can never collide with Core. A declaration whose code is a Core code is invalid.
- An extension is local to its namespace until it is **promoted**: a later SEVS version registers it as a Core code with the same meaning, and the namespaced form stays readable.
- An agent MAY propose extensions. It MUST NOT redefine, narrow or reuse a Core code to suit a local need.

## 7. Profiles

A **profile** says how a project uses the vocabulary: the criteria it applies, the preferred direction of each, an optional weight, the decision model, the constraints and the governance of agents ([`profile.schema.json`](../schemas/profile.schema.json), [`examples/profile.yaml`](../examples/profile.yaml)).

- `preference` (`maximize` or `minimize`) is required for each criterion. It is the only place a direction is stated, since a value is only a magnitude (section 4).
- `weight` is optional and meaningful only to a weighted method. A profile that ranks by Pareto fronts, or by any other non-compensatory method, declares none.
- A profile MAY declare non-compensatory methods and explicit constraints. A release that fails a mandatory security requirement does not become acceptable by scoring high on value.
- `governance` records whether an agent may select criteria, propose extensions or select the method, and whether a change of method must be documented.

A profile for one particular project is that project's own file, not part of SEVS Core.

## 8. Decision records

A **decision record** states how a set of assessed artifacts was ranked and what was decided ([`decision.schema.json`](../schemas/decision.schema.json), [`examples/decision.yaml`](../examples/decision.yaml)): the profile used, the assessments, the method and why, the constraints applied, the ranking (ranks start at 1, ties share a rank, listed in rank order, each artifact once, with an optional Pareto `front`), the trade-offs accepted, the outcome and when to reassess. It exists so a ranking can be traced and repeated, and so a method change is visible.

## 9. Relation to the Braille Tally

The [Braille Tally](../../braille-tally/skills/braille-tally/SKILL.md) is a display. **A tally cell is a display of one SEVS criterion on `ordinal-8`**, and SEVS adds no rule to it and takes none from it.

1. **One cell, one criterion, level 1 to 8.** The default tally axes Importance · Urgency · Simplicity are shown from `IMP`, `URG` and a derived simplicity (section 3, rule 4), for example `IMP`, `URG` and `EFF` flipped.
2. **The flip.** A tally's taller column always means "sooner" or "better", while a SEVS value is only a magnitude. Where the profile's `preference` for the criterion is `minimize`, the cell shows **`9 − value`**. An `EFF` of 2 on `ordinal-8` is shown as level 7 (`⣾`); an `EFF` of 8 as level 1 (`⡀`). The flip is a property of the display, never of the stored assessment.
3. **`ordinal-5` values** are shown through the informative map 1→1, 2→3, 3→4, 4→6, 5→8, then flipped as above. The map is lossy: assess on `ordinal-8` where a tally is the goal.
4. **No cell for a status.** An `unknown`, `unavailable` or `not-applicable` entry has no level, so no cell is drawn for it, and a non-ordinal value has none either: unknown is not low.
5. **The axes are never merged.** Cells are never summed or weighted into one number; items are ranked by Pareto front exactly as the tally's own rules say. SEVS profiles that declare weights are for methods that need them and are not how a tally ranks.

```bash
sevs levels examples/assessment.yaml examples/profile.yaml --axes IMP,URG,EFF   # 8 6 7
bun "$(cc-plugin-root braille-tally)/scripts/braille-tally.ts" tally 8 6 7        # ⣿⣶⣾
```

## 10. Conformance and versioning

- A **conforming assessment, profile or decision record** validates against its schema and passes the semantic rules that a schema cannot state: Core codes are registered; namespaced codes are declared and do not redefine Core; an ordinal value is inside its scale; a unit is present where a type needs one; a criterion is not both a value and a status; ranks are in order. `scripts/sevs.ts validate` checks both.
- A **consumer** MUST preserve the registered meaning, direction and magnitude of every criterion, MUST keep unknown, unavailable and not-applicable apart, and MUST NOT redefine a Core code.
- `version` is SemVer-shaped. This validator reads `0.1.x`. A change of meaning is a new major version; a new Core code is a minor one.
- The three schemas are standard JSON Schema 2020-12. The bundled validator implements the subset they use and throws on any other keyword, so the schemas cannot pass for the wrong reason.

## 11. References for claims about outside standards

Each is quoted verbatim and was fetched on 2026-12-05. The first three claims rest on living documents that the publisher can edit, so the quote is what was checked; the git source is pinned to the tag `v2.47.0` and the Conventional Commits source to a commit.

1. **MCDA is a set of techniques for decisions with several criteria.** Thokala et al., "Multiple Criteria Decision Analysis for Health Care Decision Making--An Introduction: Report 1 of the ISPOR MCDA Emerging Good Practices Task Force", *Value in Health* 19(1), [doi:10.1016/j.jval.2015.12.003](https://doi.org/10.1016/j.jval.2015.12.003), abstract at [Europe PMC](https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:26797229&format=json&resultType=core): "a set of techniques, known under the collective heading multiple criteria decision analysis (MCDA), are useful for this purpose". This is why a profile selects a method and SEVS does not fix one. The report is about health care; SEVS borrows the general idea only.
2. **ISPOR's report surveys the methods and steps, not one algorithm.** Same source: "provides an overview of the principal methods of MCDA; and describes the key steps involved".
3. **JSON Schema describes the structure of JSON data.** "JSON Schema: A Media Type for Describing JSON Documents", the 2020-12 core specification, [json-schema.org/draft/2020-12/json-schema-core](https://json-schema.org/draft/2020-12/json-schema-core): "JSON Schema defines the media type "application/schema+json", a JSON-based format for describing the structure of JSON data."
4. **Git trailers are key and value lines at the end of a commit message.** `git-interpret-trailers` documentation, [git v2.47.0](https://raw.githubusercontent.com/git/git/v2.47.0/Documentation/git-interpret-trailers.txt): "Add or parse 'trailer' lines that look similar to RFC 822 e-mail headers, at the end of the otherwise free-form part of a commit message."
5. **Conventional Commits footers follow the trailer convention.** Conventional Commits 1.0.0, [source at commit 42b627e](https://raw.githubusercontent.com/conventional-commits/conventionalcommits.org/42b627eb4071345cca4f2a1628da93d3420dc645/content/v1.0.0/index.md): "Each footer MUST consist of a word token, followed by either a `:<space>` or `<space>#` separator, followed by a string value".
