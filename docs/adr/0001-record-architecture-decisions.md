# ADR-0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

EPIQ BUILD's pitch is that we judge whether software is maintainable. Our own decisions need to be traceable, so later contributors (human or AI) know *why* things are the way they are.

## Decision

We record every significant decision as an ADR in `docs/adr/NNNN-title.md`. Each ADR follows this template: Status (Proposed / Accepted / Superseded by ADR-XXXX), Date, Context, Decision, Consequences, Alternatives considered. ADRs are short (under one page) and never deleted. A changed decision gets a new ADR that supersedes the old one.

## Consequences

Decisions get reviewed in pull requests, like code. Anything marked *Proposed* needs the founder's approval before work that depends on it starts.
