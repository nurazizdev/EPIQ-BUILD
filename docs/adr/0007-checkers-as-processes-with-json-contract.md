# ADR-0007: Checkers are processes with a JSON contract, packaged in a versioned tester image

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The best tools come from different ecosystems: Schemathesis (Python), Playwright (TS/Python), k6 (JS/Go), ZAP (Java), Nuclei and gitleaks (Go). Committing to one harness language would either exclude tools or force rewrites.

## Decision

- A **checker** is any executable invoked as `<checker> --config config.json --out results.json` (PROBLEM_PACKAGE_SPEC §5).
- Third-party tools get thin **adapters** that translate their output into `epiq/check-results@1`.
- Problem-specific tests are written with `@epiq/checker-sdk` (TS) or `epiq-checker` (Python).
- All tools and adapters ship in **one tester image** (also the E2B tester template), versioned by digest and recorded on every run.

## Consequences

- We can add or swap tools without touching the judge.
- The tester image is large (Chromium, a JVM for ZAP), which costs cold-start time. We'll measure it in Phase 1 and split it into a light image and a full image if needed.
