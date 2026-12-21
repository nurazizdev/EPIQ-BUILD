# ADR-0007: Checkers are processes with a JSON contract, packaged in a versioned tester image

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The best tools come from different ecosystems: Schemathesis (Python), Playwright (TS/Python), k6 (JS/Go), ZAP (Java), Nuclei and gitleaks (Go). Committing to one harness language would either exclude tools or force rewrites.

## Decision

- Checks run as **processes with a JSON contract** (PROBLEM_PACKAGE_SPEC §5). As implemented, the process is the checker SDK's harness, which loads TypeScript check modules: `node harness.ts run --tests … --config config.json --ids A,B --phase P --final 0|1 --out results.jsonl [--budget-ms N] [--phase-cap-ms N]`.
- **Results are JSONL:** one `epiq/check-results@1` CheckResult object per line, appended as each check finishes, so a batch that is killed keeps the checks it finished. The harness bounds what it writes: messages at 2,000 characters, evidence at 64 KiB serialized, metrics to finite numbers.
- **Every phase has a cap** (default 120 s). At the cap the check is cancelled (its `ctx.signal` aborts, and its requests with it) and recorded as "time limit exceeded": `FAIL`, or `INCONCLUSIVE` for security and reliability checks. `--budget-ms` stops the whole batch in time.
- **Third-party tools** (Schemathesis, k6) are driven by ordinary checks that run the tool and translate its report into a result (Team Wallet's `tests/contract/report.ts` and `tests/performance/summary.ts`). There are no separate adapter processes yet. The single-document `CheckResultsFile` schema (`{ schema, results }`) is still defined in `@epiq/contracts`, but nothing emits or reads it.
- Problem-specific tests are written with `@epiq/checker-sdk` (TS). A Python SDK (`epiq-checker`) is planned.
- All tools ship in **one tester image**: `tester-image/Dockerfile` on `docker-insecure-dev`, and an E2B tester template that installs the same versions. Every report records which one ran (`provenance.testerImage`: the image id or tag plus Dockerfile hash, or the template name) and a content hash of the checker SDK (`provenance.checkerSdk`). Neither is pinned by digest yet.

## Consequences

- We can add or swap tools without touching the judge.
- Phase 1's tester image is small: Node 24, Schemathesis and k6. Chromium and a JVM for ZAP would make it large and cost cold-start time. When they arrive, we'll measure that and split the image into a light one and a full one if needed.
