# Problem Package Specification ("Polygon for apps")

> **Status:** Draft v0.1 (Phase 0). The worked example is **Team Wallet**, the proposed Phase 1 seed problem.

## 1. Summary

- A problem is a **versioned directory** (and later a signed archive). It holds the statement, the public contract, hidden tests, change requests, reference solutions and the editorial.
- **A package is valid only if the judge gives every reference solution its declared verdict.** One correct reference must be `ACCEPTED`, and at least four deliberately flawed references must each get their exact expected verdict. This is how we prove the tests discriminate, the same way Polygon tags correct and wrong solutions.
- Tests are written as **checkers**: programs that follow a small JSON contract (§5). Setters can write them in TypeScript or Python with our SDK.

## 2. Layout

```text
team-wallet/
├── problem.yaml                 # metadata, limits, scoring, SLOs, services
├── calibration.yaml             # written by `epiq problem calibrate`; not part of the package hash
├── statement/
│   ├── en.md  uz.md  ru.md      # en is canonical; uz/ru may lag but are required for publishing
├── contract/
│   ├── openapi.yaml             # public API contract (OpenAPI 3.1)
│   ├── schemathesis_hooks.py    # public: the hook the contract stage runs, so contestants can run it too
│   ├── ui-contract.yaml         # full-stack problems only
│   └── compose.dev.yaml         # public: local backing services matching the judge's
├── tests/
│   ├── public/                  # sample checks contestants can run locally
│   ├── functional/              # hidden, grouped into subtasks
│   ├── security/                # hidden exploit pairs (positive control + attack)
│   ├── reliability/             # hidden: races, idempotency, durability, faults
│   ├── contract/                # Schemathesis run against contract/openapi.yaml (stage 3a)
│   └── performance/             # k6 workload profile + the check that judges it (stage 5a)
├── change_requests/
│   └── cr1/ statement/{en,uz,ru}.md  openapi.patch.yaml  tests/
├── reference/
│   ├── correct/ts/              # MUST be ACCEPTED
│   ├── correct/python/          # recommended: proves stack-agnostic judging
│   ├── correct-cr1/ts/          # correct + CR1 implemented; MUST be ACCEPTED on the CR1 part
│   └── flawed/<name>/           # each holds expected.yaml with its expected verdict
├── editorial/{en,uz,ru}.md      # model solution walkthrough, published after the contest
└── CHANGELOG.md
```

## 3. `problem.yaml`

```yaml
schema: epiq/problem@1
id: team-wallet
title: { en: "Team Wallet", uz: "Jamoaviy hamyon", ru: "Командный кошелёк" }
difficulty: medium             # easy | medium | hard
tags: [authorization, concurrency, money, idempotency]
kind: api                      # api | fullstack
services: [postgres]           # backing services the judge provides
limits:
  build_seconds: 600
  boot_seconds: 90
  target: { vcpu: 2, memory_gib: 4 }
  total_seconds: 1500
scoring:                       # defaults from JUDGE_SPEC §7.3 unless overridden
  functional: 40
  security: 30
  reliability: 15
  performance: 5
  quality: 10
  change_request: 30
subtasks:                      # functional points, all-or-nothing per subtask (IOI style)
  - { id: F1-auth,      points: 20 }
  - { id: F2-wallets,   points: 20 }
  - { id: F3-transfers, points: 40 }
  - { id: F4-history,   points: 20 }
performance:                   # relative SLO, JUDGE_SPEC §7.4; all three default to these values
  k: 3                         # p95 limit = max(floor_p95_ms, k × calibrated reference p95)
  floor_p95_ms: 200
  max_error_rate: 0.01
```

The schema is strict: unknown keys are errors. Two memberships live on the checks, not here:

- **Subtask membership.** A functional check belongs to the subtask whose `id` equals its `meta.group`.
- **PRETEST membership.** A check runs in PRETEST mode when its `meta.pretest` is `true` (§5).

A subtask with no checks earns nothing, and lint reports it as a package bug.

## 4. Team Wallet: what the problem asks for

**Brief.** Build an API for shared team wallets. Users register and log in. A wallet has an owner, plus members with the roles `member` or `viewer`. Owners and members can deposit (simulated) and transfer money between wallets. Viewers can only read. Every money-moving request carries an `Idempotency-Key` header. Amounts are decimal strings with 2 places (`"12.34"`). A wallet can never go negative. There's a paginated transaction history.

| Hidden check family | Examples | Maps to |
|---|---|---|
| Functional | register/login; create wallet; add a member; deposit; transfer; balances; pagination; validation errors | `WRONG_BEHAVIOR` |
| Security: authorization (heaviest weight) | read a wallet you're not a member of (CWE-639); a viewer makes a transfer (CWE-285); a transfer *from* a foreign wallet (CWE-639); mass assignment of `balance` at create (CWE-915) | `SECURITY_BREACH` |
| Security: other | JWT forged with a common secret or `alg: none` (CWE-347/798); SQL injection in sort/filter (CWE-89); passwords stored in plain text (white-box, CWE-256); unlimited login attempts (CWE-307, medium); negative-amount transfer that steals funds (CWE-840) | `SECURITY_BREACH` |
| Reliability | 20 parallel transfers of the full balance (5 bursts, after a positive control and a warm-up) → exactly one succeeds and the total is conserved (CWE-362); the same `Idempotency-Key` twice → one transfer; `kill -9` right after a `201` → the transfer survives a restart; DB paused → 503 rather than a crash, and recovery after resume; malformed JSON → 400, not 500 | `RELIABILITY_FAILURE` |
| Performance | Open-model load: 100 new requests per second for 20 s, from 20 accounts with two funded wallets each. The mix is reads, transfers, deposits and logins. The p95 of non-login requests must stay within the relative SLO, and at most 1% of requests may fail; arrivals the app can't keep up with count as failed. | `PERFORMANCE_LIMIT_EXCEEDED` |
| **CR1** (released later) | Multi-currency wallets with a fixed FX table; cross-currency transfers convert with banker's rounding; **every old check still passes** | `WRONG_BEHAVIOR` / `REGRESSION` |

**Rate-limit rule.** All tester traffic comes from one IP (JUDGE_SPEC §3.5). The statement therefore defines the brute-force limit **per account**: after 10 failed logins for one account within 60 s, the API returns `429` for that account. Per-IP limits are not required. The load profile spreads its traffic over 20 accounts and stays under every per-account limit.

**Flawed references for package validation (minimum set):**

| Reference | The flaw | Expected verdict |
|---|---|---|
| `flawed/idor` | No membership check on `GET /wallets/{id}` | `SECURITY_BREACH` (CWE-639) |
| `flawed/race` | Reads the balance, then writes it, with no transaction or lock | `RELIABILITY_FAILURE` (double-spend) |
| `flawed/float-money` | Floating-point amounts | `WRONG_BEHAVIOR` (precision) |
| `flawed/plaintext-passwords` | Stores raw passwords | `SECURITY_BREACH` (CWE-256) |
| `flawed/hardcoded-secret` | Signs JWTs with `"secret"` instead of `APP_SECRET` | `SECURITY_BREACH` (CWE-798) |
| `flawed/in-memory` | Keeps state in process memory | `RELIABILITY_FAILURE` (durability) |
| `flawed/cr1-regression` | Implements CR1 but breaks idempotency | `REGRESSION` on the CR1 part |

**As implemented in Phase 1:**

- **Patch format.** Flawed references are usually a small `flaw.patch` against `reference/correct/ts`, applied with `git apply` into a temp directory. A directory with its own `compose.yaml` is also accepted.
- **`expected.yaml` fields:**
  - `verdict`: the exact expected verdict.
  - `failing`: check ids that must fail. For gate verdicts such as `REJECTED` or `BUILD_FAILED`, use `[]`.
  - `note`: why this reference is flawed.
  - `base` (optional): the correct reference the patch applies to. Defaults to `correct/ts`.
  - `runners` (optional): the runner classes the reference proves something on, e.g. `[e2b]` for a build-egress test that needs the build allowlist. Elsewhere, validation skips it and says so.
- **References.** Beyond the six above (`flawed/in-memory` uses an embedded in-process Postgres), the package has **detection references**. Each one is a one-line-scale flaw that trips one otherwise-unproven check, for example `alg-none`, `sqli-cursor`, `history-idor`, `viewer-can-transfer` and `no-db-timeouts`.
- **Lint rule.** `epiq problem lint` warns when a blocking security or reliability check isn't expected to fail by any flawed reference. Such a check has never been shown to detect anything and might pass vacuously.

## 5. Checker contract

As implemented in Phase 1 ([ADR-0007](adr/0007-checkers-as-processes-with-json-contract.md)). Checkers are TypeScript modules run by the zero-dependency harness in `@epiq/checker-sdk` inside the tester sandbox, on plain Node 24 (type stripping). A Python SDK is planned; the process contract below stays the same.

**A check** is a file `tests/**/<name>.check.ts` whose default export is `{ meta, phases }`:

```ts
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts"; // type-only: erased at runtime

export default {
  meta: {
    id: "R.durability.kill-after-commit",  // ^[A-Z][A-Za-z0-9]*(\.[a-z0-9-]+)+$
    stage: "reliability",                    // contract | functional | security | performance | reliability | quality
    group: "durability",                     // functional checks: the subtask id, e.g. "F3-transfers"
    title: "Confirmed transfers survive kill -9 and a restart",
    publicMessage: "Data confirmed with 201 was lost after your process was killed…",
    severity: "critical", cwe: "CWE-404",    // required for security checks
    blocking: true,
    pretest: false,                          // part of the contest-time pretest subset?
    steps: [{ run: "setup" }, { action: "kill_app" }, { action: "restart_app" }, { run: "verify" }],
  },
  phases: {
    async setup(ctx) { /* … */ ctx.state.save({ /* … */ }); },
    async verify(ctx) { const s = ctx.state.load(); /* … */ return ctx.fail("…"); },
  },
} satisfies CheckModule;
```

- **Steps.** `steps` defaults to `[{ run: "run" }]`. A step is either a phase of the check or a **judge action** performed between phases: `kill_app` (SIGKILL), `restart_app` (start, wait for `/health`), `pause_db`, `unpause_db`, `dump_db` (writes `db_dump.sql`, read with `ctx.artifact()`). The tester has **no control power**: there is no control endpoint, and actions run only where the package declares them. The last step must be a phase. The judge restores anything a check left disturbed (paused database, killed app) before the next check.
- **Order.** Single-phase checks run first in stage order (one harness process per stage). Checks with actions run afterwards, one at a time.
- **Runner-limited checks.** `runners: [e2b]` in `meta` runs a check only on those runner classes. Elsewhere it is `SKIPPED` with a reason. This is for judge self-tests whose property only exists on some runners (a per-sandbox disk quota, for example). `lint` warns when a check uses it.
- **Outcomes.** A phase returns `ctx.pass()`, `ctx.fail(msg)`, `ctx.inconclusive(msg)`, `ctx.skip(msg)` or nothing (= continue, or PASS in the final phase). `ctx.precondition(cond, msg)` asserts a setup step or positive control. `ctx.judgeError(msg)` reports a judge-side problem (`ERROR`).
  - **Security and reliability checks:** `FAIL` means the breach or failure was *proven* by an explicit `ctx.fail()`. A failed precondition, an unexpected exception or a timeout is `INCONCLUSIVE` (the feature is broken, so the property can't be judged). It is never "secure" and maps to `WRONG_BEHAVIOR` when blocking.
  - **Functional checks:** the same situations are `FAIL`.
- **Imports.** Check files may import `node:` builtins and files under `tests/`; anything from the SDK must be `import type`. `epiq problem lint` enforces this.
- **Rules.** Checkers create their own users with random names (`ctx.rand`), never assume an empty database, never depend on another check, and finish each phase within 120 s.
- **Context.** `ctx.request/get/post` record evidence (the last 40 requests, bodies clipped). Network errors resolve with status 0. Other helpers: `ctx.parallel(n, fn)` (barrier start for races), `ctx.sleep`, `ctx.state`, `ctx.artifact`, `ctx.seed`. Runner-specific headers, such as E2B's traffic token, are added to every request automatically. Checks that drive an external tool (k6, Schemathesis) pass `ctx.headers` to it themselves.
- **Tools in the tester.** Node 24, k6 and Schemathesis, at the versions pinned in `tester-image/Dockerfile` (the E2B tester template installs the same ones). Checks call them with `node:child_process`.
- **Performance checks.** `ctx.slo` is `{ p95Ms, maxErrorRate, basis }` for the running check, or `null` when the package has no calibration for this runner class. In that case the check should `skip` and still report what it measured. A phase result may carry `metrics` (a flat map of numbers, e.g. `p95Ms`, `errorRate`, `rps`). Metrics are kept on every outcome, including `PASS`.

**Harness process contract** (what the judge runs in the tester):

```text
node harness.ts list   --tests /work/tests                    → JSON array of metas (defaults applied)
node harness.ts health --config /work/config.json --timeout N  → {"ok": true|false}
node harness.ts run    --tests /work/tests --config /work/config.json \
                       --ids A,B --phase <name> --final 0|1 --out /work/out/<n>.json
```

`config.json` is `{ "baseUrl": "…", "seed": 1234, "headers": { … }, "slo": { "<check id>": { "p95Ms": 240, "maxErrorRate": 0.01, "basis": "…" } } }`. `slo` only lists performance checks that have a calibration. Results follow `epiq/check-results@1`:

```json
{
  "schema": "epiq/check-results@1",
  "results": [
    { "id": "S.authz.read-foreign-wallet", "outcome": "FAIL", "positiveControl": "PASS",
      "message": "stranger read the wallet: HTTP 200", "evidence": [ … ], "durationMs": 412 }
  ]
}
```

A non-final phase emits results only for checks that ended early. Severity, CWE and messages come from `meta`, not from results.

## 6. Validation (`epiq problem validate`)

A package can be **published** only if all of these pass:

1. The schemas are valid (problem.yaml, the OpenAPI spec, the checker metadata). Every security check declares `cwe`, `asvs`, `severity` and `blocking`.
2. `reference/correct/*` is `ACCEPTED` in **10 out of 10** runs with **zero flaky checks**.
3. Every `reference/flawed/*` gets **exactly** the verdict in its `expected.yaml`. The expected failing check ids must fail, and **no other blocking check may fail** (otherwise the flawed reference is testing the wrong thing).
4. The `correct-cr1` reference passes CR1, and `flawed/cr1-regression` gets `REGRESSION`.
5. The SLO is calibrated: the correct reference's p95 is measured on the target runner class, and the result is stored. As implemented: `epiq problem calibrate <pkg> [--runner R] [--repeat 5]` judges `correct/ts` (or `--only <ref>`) 5 times with no SLO in force. It requires `ACCEPTED`, takes the median of each performance check's `p95Ms`, and writes `calibration.yaml` keyed by runner class, then check id, with the samples, package version and date. A runner class is never judged against another class's numbers. `calibration.yaml` is excluded from the package hash, so calibrating doesn't create a new version. Every entry records the package version it was measured on, and `epiq problem lint` / `validate` warn when that differs from the current one. Recalibrate whenever a check or the workload changes.
6. Statements exist in en, uz and ru, and the editorial exists.
7. **Coverage report:** every ASVS requirement the problem claims to test is covered by at least one check.

## 7. Versioning

- `problem_version` is the content hash of the package. A human-readable `semver` goes in `CHANGELOG.md`.
- **New tests produce a new version.** Accepted results on older versions keep their label (*"Accepted on v3"*), and practice submissions can opt into a rejudge.
- Hacks verified in Break-it rounds land in `tests/security/hacks/` with credit to their author.
