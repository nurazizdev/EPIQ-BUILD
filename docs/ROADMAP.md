# Roadmap

> **Status:** Draft v0.1. Durations are rough estimates for one engineer with AI assistance, and will be refined at each stop point. Anything not listed in a phase is **out of scope** for that phase.

## Phase 0: Design ✅ (this deliverable)

The docs in this folder, the first ADRs and the open questions. **Stop: founder review.**

## Phase 1: Judge vertical slice (CLI only), ~3–5 weeks

| Milestone | Scope | Done when |
|---|---|---|
| 1.1 Repo foundation | pnpm monorepo, strict TS, lint, Vitest, CI; `packages/contracts` (Zod schemas for problem.yaml, check results, report) | CI green on an empty pipeline |
| 1.2 Runner spike | `Runner` interface; `docker-insecure-dev` (WSL2) and `e2b` backends; Docker-enabled target template; network allowlist → deny-all → probe | A hello-world compose app builds, boots, gets locked down and answers the tester on E2B |
| 1.3 Pipeline + verdicts | `judge-core` pipeline and `VerdictEngine` (pure, unit-tested against JUDGE_SPEC §7); intake and Compose Profile validator | Table-driven tests cover every verdict and the precedence order |
| 1.4 Checker SDK + adapters | `@epiq/checker-sdk`; adapters for Schemathesis, k6, gitleaks, OSV-Scanner; canary service; control channel (kill/pause/inspect) | Each adapter emits valid `epiq/check-results@1` |
| 1.5 Team Wallet package | Statement (en at minimum), OpenAPI spec, hidden suites, CR1, correct reference in TS **and Python**, ≥5 flawed references | `epiq problem validate` passes: correct 10/10 with no flakes, flawed references exact |
| 1.6 Sandbox self-tests | Hostile submissions from THREAT_MODEL §7 | All contained or blocked on `e2b` |
| 1.7 Reports + cost | JSON and human reports; measured cost and duration per stage | COST_MODEL updated with real numbers |

**Stop: demo to the founder.** Show the validated package, the self-test results, measured cost and time per run, and the remaining risks.

## Phase 2: Platform MVP, ~6–10 weeks

- Web app (Next.js) with uz/ru/en; auth by email, GitHub OAuth and Telegram login; profiles.
- API (NestJS modular monolith), Postgres, pg-boss queue, Judge Gateway, live progress over SSE.
- Problem archive and Practice mode; submission by repo URL plus SHA, or by archive upload.
- Sprint contests: registration, pretests, system tests, scoreboard and freeze, CR release.
- OpenSkill ratings and divisions; a basic skill profile.
- Problem Studio: upload, validate, preview, publish, with embargo.
- Three more seed problems (Notes API, Link Shortener, File Drop).
- **Authorization-check generator:** OpenAPI ownership annotations (`x-epiq-owner`) auto-generate IDOR and role checks.
- Quotas, fair queueing, budget alarms, an admin console.
- Our own app tested against ASVS Level 2, including tenant-isolation tests in CI.

**Stop.**

## Phase 3: Differentiators, ~6–8 weeks

- Build → Break → Fix marathons: hack SDK, verification, root-cause deduplication, fix phase; hacks feed into packages.
- Advisory LLM review experiment: Haiku vs Sonnet against human ratings; batching.
- Change-request design B experiment (agent-implemented CR as a measure of changeability).
- Editorials with mistake statistics; streaks, coins, badges.
- Self-hosted Firecracker backend **if** COST_MODEL triggers are hit; hypervisor-level crash tests.
- Seed problems 5–6 (full-stack Multi-tenant Helpdesk, Seat Booking).

**Stop.**

## Phase 4: Recruiter side

- Organisations, private problems and private assessments.
- Verified track: ID check, recorded session, async walkthrough.
- Shareable reports, candidate search by skill profile, sponsored contests.
- Pilot with Uzbek IT Park companies.

## Deferred (no phase yet)

Mobile apps (emulator farms), desktop apps, team contests, ML/data problems, a marketplace with payouts for problem setters, ATS integrations, multi-region, Kubernetes/Temporal (each needs an ADR and a measured need).
