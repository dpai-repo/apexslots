# Archived audit & fix-plan records

Historical records of the codebase audit and the phased remediation that
followed it. **All sessions and phases below are implemented and test-locked**;
these documents are kept for provenance, not as active work lists. For current
project documentation see [`../../README.md`](../../README.md) and the live
operations runbook [`../../OPERATIONS.md`](../../OPERATIONS.md).

Internal cross-references in these files use the original repo-root paths
(e.g. `OPERATIONS.md`, `README.md`); those live documents remain at the repo
root, two levels up from this directory.

## Contents

| File | What it is | Scope | Status |
|---|---|---|---|
| [`ANALYSIS_REPORT.md`](ANALYSIS_REPORT.md) | Original full-codebase analysis (findings #1–#22) that triggered the work | Audit baseline at `9f10f81` | Superseded — evaluated in the fix plan below |
| [`EVALUATION_AND_FIX_PLAN.md`](EVALUATION_AND_FIX_PLAN.md) | Evaluation of the report + Sessions 1–8 fix plan (with handoff prompts) | Sessions 1–8 (`e3a6871`…`0371e48`) | Implemented |
| [`REMAINING_ISSUES_PLAN.md`](REMAINING_ISSUES_PLAN.md) | Severity-ordered Phases 1–5 for residuals after Sessions 1–8 | Phases 1–5 (`6f0e43e`…`0cba92f`) | Implemented |
| [`FOLLOWUP_PLAN.md`](FOLLOWUP_PLAN.md) | Phases 6–8 security/robustness follow-up (with handoff prompts) | Phases 6–8 (`f47df5b`…`fb769bf`) | Implemented |

## Outcome

- The report's severities were re-verified against the code (several `H`
  findings downgraded; two refuted; two proposed fixes rejected as unsafe) —
  see the findings register in `EVALUATION_AND_FIX_PLAN.md`.
- Remediation landed across Sessions 1–8 and Phases 1–8, each test-locked.
- The admin-token rotation gate was verified on the live host and recorded in
  `OPERATIONS.md` (rotation log + Phase 8 reconnect attestation).
- Verification suites: `test:sim`, `test:client`, `test:server`, `socktest`,
  `test:soak`, plus `bench:boot` / `bench-editor-latency`.

Remaining backlog items (editor validation latency, legacy `chicane-curved`
shape decision, `adminToken` XSS blast radius, minor hygiene) are recorded in
`FOLLOWUP_PLAN.md` and are not security or correctness blockers.
