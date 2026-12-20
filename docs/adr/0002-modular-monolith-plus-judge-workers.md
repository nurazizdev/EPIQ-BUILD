# ADR-0002: Modular monolith for the platform, separate stateless judge workers

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The platform (users, problems, contests, ratings) is ordinary web software with modest load. The judge runs hostile code, needs very different infrastructure (hosts with KVM, sandbox APIs), and has to scale with contest peaks. Microservices would add operational cost a small team can't afford.

## Decision

- **Platform:** one deployable modular monolith (NestJS API plus Next.js web). Modules (identity, orgs, problems, submissions, judging, contests, ratings, notifications, audit) each own their Postgres schema and talk only through typed service interfaces. Import-boundary lint rules enforce this.
- **Judge:** stateless workers deployed separately. They have **no database access**. They pull jobs from the Judge Gateway API with job-scoped tokens, use presigned object-storage URLs, and post results to a signed callback.

## Consequences

- Simple to run and refactor. A module can be split out later if it ever needs to be, because its boundaries already exist.
- A compromised worker can't read user data (see THREAT_MODEL T11).
- The Judge Gateway API becomes a versioned internal contract.

## Alternatives considered

- **Microservices:** premature.
- **Workers with direct database access:** simpler, but it puts user data one exploit away from hostile code.
