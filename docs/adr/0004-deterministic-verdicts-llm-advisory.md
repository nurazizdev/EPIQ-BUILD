# ADR-0004: Deterministic checks decide verdicts; LLMs are advisory only

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Verdicts will feed ratings and, later, hiring decisions, so they have to be reproducible and defensible. LLM judges have measurable problems: they over-reject correct code, they're inconsistent between runs, and comments in submitted code can manipulate them.

## Decision

- `ACCEPTED` and every failure verdict come only from deterministic checks: tests, exploit pairs, invariants, SLOs.
- LLM review (Phase 3) may add points only within the *quality* bucket. Its output is schema-constrained, cites evidence, is the median of 3 samples, is calibrated against injected defects, and is protected against prompt injection.
- Security checks are positive-control/attack pairs. If the positive control fails, the result is `INCONCLUSIVE`, which never counts as secure.

## Consequences

Verdicts are explainable, and they can be reproduced from the same snapshot and versions. Quality aspects that tests can't capture count for little until the LLM review is calibrated.
