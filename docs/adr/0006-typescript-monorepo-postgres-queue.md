# ADR-0006: TypeScript monorepo; Next.js + NestJS; Postgres with a Postgres-backed queue

- **Status:** Accepted for Phase 1 tooling (judge-core, worker, CLI). Web and API specifics are confirmed at the start of Phase 2.
- **Date:** 2026-12-19

## Context

The team is small, and AI-assisted development benefits from one language with strong types. E2B has a first-class JS SDK. Playwright and k6 are JS-native. The founder's machine has Node 24 and pnpm 10.

## Decision

- **Monorepo:** a pnpm workspace with strict TypeScript, ESLint plus import-boundary rules, Prettier and Vitest.
- **Web:** Next.js. **API:** NestJS on the Fastify adapter. NestJS modules map one-to-one to the boundaries in ADR-0002.
- **Database:** Postgres 16+. **Queue:** pg-boss (Graphile Worker is the alternative; see LICENSES.md). There's **no Redis and no Temporal** until a measured need appears.
- **Schemas** (problem.yaml, check results, reports) live in `packages/contracts` as Zod schemas, which generate JSON Schema for setters and checkers in other languages.
- The ORM choice (Drizzle vs Prisma) is deferred to a Phase 2 ADR.

## Consequences

- One language across the platform, worker and CLI. Pure logic shared between CLI and worker guarantees the same verdicts locally and in production.
- Python appears only inside the tester image (Schemathesis) and in the optional second reference solution.
