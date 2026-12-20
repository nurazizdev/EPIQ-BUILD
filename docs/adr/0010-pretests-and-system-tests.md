# ADR-0010: Pretests during contests, system tests after (the Codeforces model), with restricted feedback

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

A FULL run takes about 15 minutes and costs about $0.07, so live contests can't run it on every submission. Separately, the app receives every hidden test request, so runtime logs or evidence returned during a contest would leak the hidden tests.

## Decision

- **Sprint contests:** submissions run in `PRETEST` mode (about 5 minutes and $0.03). After the contest, each contestant's final submission runs the `FULL` suite ("system testing"), which decides the standings.
- **Practice:** `FULL` runs, within quotas.
- **During contests**, the report shows verdict, points, per-group status, public messages, the build log and the boot log only. No runtime logs or raw evidence. Everything is revealed after the contest for upsolving.

## Consequences

- A familiar format for competitive programmers, fast feedback and controlled cost.
- A solution can pass pretests and fail system tests, which is accepted and well understood in the competitive programming community.
