# ADR-0008: Team Wallet is the Phase 1 vertical-slice problem

- **Status:** Accepted, approved by the founder on 2026-12-19, including TypeScript and Python reference solutions
- **Date:** 2026-12-19

## Context

Phase 1 proves the judge on one problem end to end. The brief offered Team Wallet or Notes API.

## Decision

**Team Wallet.**

- It exercises every judge stage: authorization (IDOR, roles), white-box checks (password storage), **concurrency** (double-spend), idempotency, crash durability, a DB fault, decimal precision and a meaningful change request (multi-currency).
- These are exactly the failures that UI-only "vibe judges" can't see, so it's the most persuasive demo of our difference.
- The correct reference ships in **TypeScript and Python** to prove stack-agnostic judging. Flawed references are TypeScript only.

## Consequences

- More test-authoring work than Notes API, roughly 1–2 extra days.
- Notes API becomes the first Phase 2 problem and the "easy" warm-up.

## Alternatives considered

- **Notes API:** faster, but it doesn't exercise the reliability stage.
