# Architecture

> **Status:** Draft v0.1 (Phase 0). Decisions referenced here are recorded as ADRs in [adr/](adr/).

## 1. Summary

- **Two halves.** The **platform**, which handles users, problems, contests and ratings, is one modular monolith with a web front end. The **judge** is a separate fleet of stateless workers that drive disposable microVMs.
- **They talk through a narrow, signed interface.** The platform never runs submissions. Workers never touch the database.
- **One language for now: TypeScript**, across the web app, API, judge worker, CLI and most checkers. Checkers are *processes with a JSON contract*, so tools in other languages (Schemathesis, ZAP, k6) plug in without changing the stack. See [ADR-0007](adr/0007-checkers-as-processes-with-json-contract.md).
- **Postgres is the only stateful service** in MVP. It holds the data and the job queue. Object storage holds snapshots, packages, logs and reports.
- **MicroVMs come from a runner interface.** Phase 1 uses E2B (managed Firecracker) plus a local Docker backend for development. Self-hosted Firecracker comes later. See [ADR-0005](adr/0005-runner-abstraction-e2b-first.md).

## 2. System context

```mermaid
flowchart LR
  C[Contestant] -->|web, git push / repo URL, CLI| P[EPIQ BUILD platform]
  S[Problem setter] -->|Problem Studio, CLI| P
  R[Recruiter - Phase 4] --> P
  P -->|jobs| J[Judge fleet]
  J -->|microVMs| E2B[(E2B / Firecracker hosts)]
  J -->|Phase 3 LLM review| LLM[(Claude API)]
  P -->|OAuth| ID[(GitHub / Telegram / email)]
  P -->|fetch commit| GH[(GitHub / git host)]
```

## 3. Containers (deployable units)

| Unit | Tech (default) | Responsibility |
|---|---|---|
| `apps/web` | Next.js (App Router), i18n uz/ru/en | UI: archive, contests, live judge progress, reports, profiles, Problem Studio |
| `apps/api` | NestJS on Fastify, Postgres | Modular monolith: business logic, auth, judge control plane, Judge Gateway API |
| `apps/judge-worker` | Node.js (TypeScript), E2B SDK | Pulls jobs, drives sandboxes, runs the pipeline, posts results |
| `tester-image/` | Dockerfile (dev); the E2B tester template is built in code with the same tool versions | Toolchain for the tester sandbox. Today: Node 24 for the checker harness, Schemathesis and k6. Playwright and Chromium, ZAP and Nuclei come later. |
| Target sandbox guest | `docker:29-dind` (dev); an Ubuntu 24.04 E2B template built in code | Docker Engine and Compose for the contestant's project. The runner starts the daemon and runs the egress probe; on E2B it also installs a host firewall. |
| `tools/cli` (`epiq`) | Node.js | Phase 1: `epiq judge <dir> --problem <pkg> [--mode FULL\|PRETEST] [--keep] [--json]`, `epiq problem lint \| validate \| calibrate`, `epiq dev cleanup`, `epiq e2b templates`, each with `--runner docker-insecure-dev \| e2b`. Later: `epiq submit` and a public-tests-only local judge. |
| Postgres | 16+ | All relational data and the job queue (pg-boss); see [ADR-0006](adr/0006-typescript-monorepo-postgres-queue.md) |
| Object storage | S3-compatible (managed S3/R2 in production; **SeaweedFS** locally, not MinIO; see LICENSES.md) | Snapshots, packages, logs, evidence, reports; content-addressed |
| Build allowlist | E2B's egress filter over exact hostnames of registries and package mirrors (npm, PyPI, Go, Maven, crates, Debian/Alpine, base images); an optional Docker Hub pull-through cache (dev: a local `registry:2` mirror) | The only build-time egress. The sandbox provider enforces it; there is no proxy of our own. |

## 4. Life of a submission

```mermaid
sequenceDiagram
  autonumber
  participant U as Contestant
  participant API as API (submissions + judging)
  participant DB as Postgres (+ queue)
  participant W as Judge worker
  participant OS as Object storage
  participant T as Target sandbox
  participant X as Tester sandbox
  U->>API: submit(repo URL, commit SHA, problem, mode)
  API->>API: quota check, Compose Profile pre-check
  API->>OS: store snapshot (content hash)
  API->>DB: insert submission + judge_job (queued)
  W->>API: pull job (worker credential)
  API-->>W: job + scoped token + presigned URLs
  W->>T: create (network: registry allowlist)
  W->>T: upload snapshot, compose build
  W->>T: network → deny-all, egress probe
  W->>T: start backing services, compose up, wait /health
  W->>T: run contestant's own tests (before any hidden check)
  W->>X: create tester (egress: target port URL only), write hidden tests via file API
  X->>T: contract, functional, security, performance checks (HTTP via port URL)
  W->>T: control channel: kill / pause / inspect / read canary (reliability, white-box)
  X->>T: reliability checks
  W->>X: read results (JSONL) via runner API
  W->>OS: upload logs, evidence, report
  W->>API: signed result callback (stage events + final report)
  API->>DB: persist run, checks, verdict, score
  API-->>U: live progress (SSE) and final report
  W->>T: destroy
  W->>X: destroy
```

Workers stream **stage events** (`build_started`, `boot_ok`, `security_done`…) to the API, which forwards them to the browser over Server-Sent Events. That gives contestants the live "judging…" feel RoboContest users expect.

## 5. Platform modules (modular monolith)

Each module owns its own tables in its own Postgres schema and exposes a typed service interface. **Modules never read each other's tables.** A lint rule on import boundaries enforces this.

| Module | Owns | Depends on |
|---|---|---|
| `identity` | users, credentials, OAuth identities (GitHub, Telegram), sessions | — |
| `orgs` | organisations, memberships, roles (*designed now, used in Phase 4*) | identity |
| `problems` | problems, versions, packages, Problem Studio workflow, embargo | identity, orgs |
| `submissions` | submissions, snapshots, quotas | identity, problems |
| `judging` | judge jobs, runs, check results, worker registry, Judge Gateway API | submissions, problems |
| `contests` | contests, registrations, scoreboard, freeze, CR release schedule | problems, submissions, judging |
| `ratings` | rating history, OpenSkill state, divisions, skill profiles | contests |
| `engagement` (Phase 3) | streaks, coins, badges | contests, ratings |
| `notifications` | email, Telegram bot, in-app | identity |
| `audit` | append-only audit log for security-relevant actions | all (write-only) |

## 6. Data model (core, simplified)

```mermaid
erDiagram
  USER ||--o{ IDENTITY : has
  USER ||--o{ MEMBERSHIP : has
  ORG ||--o{ MEMBERSHIP : has
  PROBLEM ||--o{ PROBLEM_VERSION : has
  ORG |o--o{ PROBLEM : "owns (private)"
  USER ||--o{ SUBMISSION : makes
  PROBLEM_VERSION ||--o{ SUBMISSION : targets
  CONTEST |o--o{ SUBMISSION : "in (optional)"
  SUBMISSION ||--o{ JUDGE_RUN : "judged by"
  JUDGE_RUN ||--o{ CHECK_RESULT : contains
  CONTEST ||--o{ CONTEST_PROBLEM : includes
  CONTEST ||--o{ REGISTRATION : has
  USER ||--o{ RATING_CHANGE : has
  CONTEST ||--o{ RATING_CHANGE : produces
```

Key fields:

- **`submission`:** `mode`, `repo_url`, `commit_sha`, `snapshot_hash`, `contest_id?`, `parent_submission_id?` (for CR submissions).
- **`judge_run`:** `judge_version`, `tester_image_digest`, `runner_class`, `status`, `verdict`, `score_json`, `cost_json`, timings.
- **`check_result`:** `check_id`, `stage`, `outcome`, `severity`, `cwe`, `asvs`, `blocking`, `evidence_ref`, `evidence_visibility`.
- Every tenant-scoped table carries `org_id`. **Tenant isolation is enforced in the data-access layer and tested in CI**, the same thing we judge others on.

## 7. Judge worker internals

```text
judge-worker
├── JobLoop           pull → lease → heartbeat → ack / fail (idempotent by run_id)
├── Pipeline          stage graph from JUDGE_SPEC §5; pure, testable, no I/O
├── Runner (iface)    createTarget, createTester; exec, uploadDir, writeFile, readFile, lockNetwork, destroy
│   ├── E2BRunner           Phase 1 production candidate (written, not yet run)
│   ├── DockerDevRunner     local only; refuses to start if NODE_ENV=production
│   └── FirecrackerRunner   Phase 3 (likely a separate Go service behind the same interface)
├── CheckerHost       runs checker processes in the tester, collects their JSONL results
├── VerdictEngine     JUDGE_SPEC §7; pure function of check results + problem.yaml
└── Reporter          JSON + human report, evidence upload, signed callback
```

`Pipeline` and `VerdictEngine` are **pure TypeScript in `packages/judge-core`**. The CLI (`epiq judge`) and the worker share them, so the verdict a contestant gets locally from public tests uses exactly the same logic as production.

## 8. Repository layout (target)

```text
apps/            web, api, judge-worker
packages/        contracts (schemas, report types), judge-core, runner, problem-kit, ui
checkers/        adapters: api-scenarios, playwright, schemathesis, zap, nuclei, k6, gitleaks, osv, opengrep, whitebox
tester-image/    target-image/
problems/        team-wallet/ (Phase 1), more seed problems (Phase 2)
judge-selftest/  hostile reference submissions (THREAT_MODEL §7)
tools/cli/
docs/            this folder; ADRs in docs/adr/
```

## 9. Environments

| Environment | Runner | Notes |
|---|---|---|
| **Founder's laptop** (Windows 11; WSL2 Ubuntu 26.04 with systemd and `/dev/kvm`) | `docker-insecure-dev`: Docker 29.1.3 and Compose 2.40 inside WSL2, from Ubuntu's own packages because Docker's apt repo has no 26.04 builds yet. `.wslconfig` memory is 10 GB. | Node and pnpm run **on Windows only**; never run `pnpm install` from WSL against `/mnt/e`. On Windows the CLI reaches Docker through `wsl.exe -d Ubuntu --exec docker` unless `EPIQ_DOCKER_CMD` names another command. The target sandbox is a privileged `docker:dind` container, mirroring E2B's VM-with-Docker shape; the tester is an unprivileged container with every capability dropped. Files are uploaded as tar streams over `docker exec -i`. KVM in WSL2 also allows Firecracker experiments later. |
| **CI** (GitHub Actions or similar) | `docker-insecure-dev` for unit and integration tests; `e2b` for nightly self-tests | Self-tests from THREAT_MODEL §7 must pass on `e2b`. Today CI runs typecheck, lint, format and unit tests only, with no sandbox. |
| **Staging / production** | `e2b` (Phase 1–2), then self-hosted Firecracker on bare metal (Phase 3+, cost-driven) | Platform on a managed container host plus managed Postgres. Judge workers on their own small VMs with no database network path. |

## 10. Observability

- Structured JSON logs carry `run_id`, `submission_id` and `stage`.
- **Metrics:** queue depth, time to first verdict, stage durations, `JUDGE_ERROR` rate, flake rate per package, cost per run, egress-probe failures (this must stay at zero).
- Trace a run end to end from submission to report with OpenTelemetry.

## 11. What is deliberately *not* here yet

Microservices, Kubernetes, Temporal, Redis and multi-region. Each needs an ADR and a measured need first. See [ROADMAP.md](ROADMAP.md).
