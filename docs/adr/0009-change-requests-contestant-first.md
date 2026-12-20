# ADR-0009: Change requests: the contestant implements them (MVP); agent-implemented as an experiment

- **Status:** Accepted for MVP; design B is a Phase 3 experiment
- **Date:** 2026-12-19

## Context

Maintainability is best measured by whether code absorbs change without regressions (SWE-CI). There are two ways to apply the change:

- **A.** The contestant implements it.
- **B.** A fixed-budget platform agent implements it on the contestant's code.

B isolates how changeable the code is from the contestant's skill, but it costs LLM tokens, gives nondeterministic results, and is unproven.

## Decision

The MVP uses **design A**. The CR is released on a schedule (Sprint) or after Accepted (Practice). The judge re-runs old and new suites, and any old failure gives `REGRESSION`. **Design B** is prototyped in Phase 3 with *N* = 3 runs per submission and a fixed model, prompt and token budget, and is compared with design A results on the same submissions.

## Consequences

- Simple and cheap to start. Design B, if it works, becomes a unique "maintainability score" for the recruiter product.
