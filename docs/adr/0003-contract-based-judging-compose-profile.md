# ADR-0003: Contract-based, stack-agnostic judging via the EPIQ Compose Profile

- **Status:** Accepted (deviates slightly from the brief; flagged for founder review)
- **Date:** 2026-12-19

## Context

We must grade arbitrary apps automatically, in any language. Benchmarks that judge apps from natural-language specs with browser agents are noisy: WebGen-Bench topped out at 27.8% and Vibe Code Bench at about 60%. BaxBench shows that a precise API contract makes judging framework-agnostic. The brief suggested plain `docker compose up`, but unrestricted compose files allow privileged containers, host mounts and arbitrary images.

## Decision

1. **Every problem publishes a contract:**
   - an OpenAPI 3.1 spec
   - a UI contract (accessible roles and names first, `data-testid` as fallback)
   - a run contract: service `app` on `$PORT=8080`, `GET /health`.
2. **Submissions provide a `compose.yaml` in a restricted profile.** It allows at most 3 runtime services (plus an optional test service), each built from source with allowlisted base images. Privileged mode, capabilities, devices, host mounts, `ports` and `image:` are forbidden.
3. **The judge provides the backing services** the problem declares (Postgres, Redis, S3) and injects their connection details. This gives every contestant the same database, and it lets the judge pause and inspect the database for reliability and white-box checks.
4. **No test backdoors.** Checkers set up state through the public API only.

## Consequences

- One judge works for every stack. Contestants keep familiar tooling, because compose is what AI tools already generate.
- Contestants can't choose exotic data stores unless a problem offers them.
- Each problem ships a public `compose.dev.yaml` so contestants can run the same backing services locally.

## Alternatives considered

- **Unrestricted compose:** unsafe.
- **Single Dockerfile only:** too limiting for full-stack apps.
- **Browser-agent judging from prose specs:** too flaky to decide verdicts on.
