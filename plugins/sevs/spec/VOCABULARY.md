# SEVS Core vocabulary

Version 0.1.0 (a proposal). Generated from [`vocabulary.yaml`](../vocabulary.yaml) by `bun scripts/vocabulary-markdown.ts`: edit the YAML, never this file. The meaning of the columns is in [SPECIFICATION.md](./SPECIFICATION.md#3-the-vocabulary).

## A. Value and significance

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `IMP` | Importance | How consequential is this to the relevant objectives? |
| `VAL` | Value | How much benefit would successful implementation create? |
| `RCH` | Reach | How many users, components or systems would benefit? |
| `ALN` | Strategic Alignment | How closely does this align with established objectives? |
| `PNL` | Penalty | What negative consequences arise if this remains unresolved? |
| `OPP` | Opportunity Enablement | What future opportunities would this unlock? |
| `LRN` | Learning Value | How much useful knowledge or uncertainty reduction would this provide? |

## B. Time and urgency

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `URG` | Urgency | How sensitive is the outcome to postponement? |
| `COD` | Cost of Delay | How much value is lost per unit of delay? |
| `DUR` | Duration | How much elapsed time is required? |
| `AGE` | Age | How long has this remained outstanding? |
| `DDL` | Deadline | By what date must this be completed? |

## C. Implementation and resource requirements

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `EFF` | Effort | How much work is required? |
| `CPX` | Complexity | How technically or cognitively difficult is this? |
| `CST` | Cost | How much financial or computational expenditure is required? |
| `RES` | Resource Demand | How many constrained resources are required? |
| `FRI` | Implementation Friction | How much procedural, organizational or environmental resistance exists? |
| `AUT` | Automatability | To what extent can this be completed autonomously? |
| `HUM` | Human Dependency | To what extent does this require human intervention? |

## D. Risk and safety

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `RSK` | Implementation Risk | What adverse consequences could implementation introduce? |
| `SEV` | Severity | How serious are the consequences of the relevant failure? |
| `LIK` | Likelihood | How probable is the specified adverse event? |
| `EXP` | Exposure | To what extent is the system currently exposed to the risk? |
| `RRD` | Risk Reduction | How much existing risk would successful completion eliminate? |
| `REV` | Reversibility | How easily could the change be reversed? |
| `BLR` | Blast Radius | How extensively could a failure propagate? |
| `SEC` | Security Posture | How adequately are applicable security requirements satisfied? |
| `CMP` | Compliance | To what extent are applicable obligations satisfied? |

## E. Dependencies and execution readiness

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `DEP` | Dependency Impact | How much other work would completion unblock? |
| `RDY` | Readiness | To what extent are prerequisites satisfied? |
| `CPL` | Coupling | How strongly is this connected to other components? |
| `IND` | Independence | To what extent can this be executed independently? |
| `PAR` | Parallelizability | To what extent can this be executed concurrently? |
| `CRT` | Criticality | How essential is this to continued system or project operation? |

## F. Software engineering quality

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `COR` | Correctness | To what extent does this satisfy its specification? |
| `REL` | Reliability | How consistently does this behave as intended? |
| `MNT` | Maintainability | How easily can this be understood, modified and maintained? |
| `TST` | Testability | How effectively can its behaviour be verified? |
| `PER` | Performance | To what extent does this satisfy performance objectives? |
| `SCL` | Scalability | How effectively can this accommodate increased demand? |
| `EXT` | Extensibility | How easily can this accommodate future functionality? |
| `DEB` | Technical Debt | How much outstanding technical debt exists within the assessed scope? |
| `ROB` | Robustness | How well does this tolerate unexpected conditions? |
| `OBS` | Observability | How effectively can internal behaviour be understood externally? |
| `PRT` | Portability | How easily can this operate in different environments? |
| `REU` | Reusability | To what extent can this be reused elsewhere? |
| `INT` | Interoperability | How effectively does this integrate with other systems? |

## G. Knowledge and epistemic quality

| Code | Parameter | Standard evaluation question |
| --- | --- | --- |
| `CNF` | Confidence | How confident is the evaluator in the assessment? |
| `EVD` | Evidence Strength | How strongly does available evidence support the assessment? |
| `UNC` | Uncertainty | How much material uncertainty remains? |
| `CLR` | Clarity | How unambiguous is the relevant information? |
| `COV` | Coverage | To what extent is the relevant scope addressed? |
| `ACC` | Accuracy | How closely does the information correspond to verified facts? |
| `FRS` | Freshness | How current is the information? |
| `TRC` | Traceability | How effectively can conclusions be traced to their sources? |
| `RPD` | Reproducibility | How reliably can the results be independently reproduced? |
