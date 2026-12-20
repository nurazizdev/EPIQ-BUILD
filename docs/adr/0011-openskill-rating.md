# ADR-0011: OpenSkill (Plackett-Luce) for contest ratings

- **Status:** Proposed (Phase 2). Licence verified: openskill.js and openskill.py are both MIT (LICENSES.md).
- **Date:** 2026-12-19

## Context

Contests have many participants who are ranked by points. Elo and Glicko-2 were designed for two-player games. OpenSkill is a published, open multi-player Bayesian rating system with a Plackett-Luce model suited to ranked free-for-all results, and it supports skill decay for inactive players.

## Decision

- Use OpenSkill Plackett-Luce, computed from final standings after system testing.
- Display `round(μ − 3σ)`, scaled to a familiar range (e.g. 1500 to start), as the EPIQ rating, with divisions by rating band.
- Store the full μ and σ history.
- **Separately**, compute a per-dimension **skill profile** (functionality, security, reliability, maintainability) from historical bucket scores. It isn't a rating, but it's the signal recruiters will value.

## Consequences

- Fair handling of variable contest sizes.
- The rating scale must be explained to users who are used to Codeforces numbers.
