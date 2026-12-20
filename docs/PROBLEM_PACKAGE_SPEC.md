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
├── statement/
│   ├── en.md  uz.md  ru.md      # en is canonical; uz/ru may lag but are required for publishing
├── contract/
│   ├── openapi.yaml             # public API contract (OpenAPI 3.1)
│   ├── ui-contract.yaml         # full-stack problems only
│   └── compose.dev.yaml         # public: local backing services matching the judge's
├── tests/
│   ├── public/                  # sample checks contestants can run locally
│   ├── functional/              # hidden, grouped into subtasks
│   ├── security/                # hidden exploit pairs (positive control + attack)
│   ├── reliability/             # hidden: races, idempotency, durability, faults
│   └── load/                    # k6 workload profile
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
subtasks:
  - { id: F1-auth,      points: 10, checks: "functional/auth/*" }
  - { id: F2-wallets,   points: 10, checks: "functional/wallets/*" }
  - { id: F3-transfers, points: 15, checks: "functional/transfers/*" }
  - { id: F4-history,   points: 5,  checks: "functional/history/*" }
slo:
  workload: tests/load/mixed.js
  p95_ms: { floor: 300, reference_multiplier: 3 }
  max_error_rate: 0.01
pretest:                       # which checks run in PRETEST mode
  include: ["public/*", "functional/auth/*", "functional/transfers/basic-*", "security/smoke-*"]
```

## 4. Team Wallet: what the problem asks for

**Brief.** Build an API for shared team wallets. Users register and log in. A wallet has an owner, plus members with the roles `member` or `viewer`. Owners and members can deposit (simulated) and transfer money between wallets. Viewers can only read. Every money-moving request carries an `Idempotency-Key` header. Amounts are decimal strings with 2 places (`"12.34"`). A wallet can never go negative. There's a paginated transaction history.

| Hidden check family | Examples | Maps to |
|---|---|---|
| Functional | register/login; create wallet; add a member; deposit; transfer; balances; pagination; validation errors | `WRONG_BEHAVIOR` |
| Security: authorization (heaviest weight) | read a wallet you're not a member of (CWE-639); a viewer makes a transfer (CWE-285); a transfer *from* a foreign wallet (CWE-639); mass assignment of `balance` at create (CWE-915) | `SECURITY_BREACH` |
| Security: other | JWT forged with a common secret or `alg: none` (CWE-347/798); SQL injection in sort/filter (CWE-89); passwords stored in plain text (white-box, CWE-256); unlimited login attempts (CWE-307, medium); negative-amount transfer that steals funds (CWE-840) | `SECURITY_BREACH` |
| Reliability | 50 parallel transfers of the full balance → exactly one succeeds and the total is conserved (CWE-362); the same `Idempotency-Key` twice → one transfer; `kill -9` right after a `201` → the transfer survives a restart; DB paused → 503 rather than a crash, and recovery after resume; malformed JSON → 400, not 500 | `RELIABILITY_FAILURE` |
| Performance | 60 s mixed workload; p95 within the relative SLO; error rate < 1% | `PERFORMANCE_LIMIT_EXCEEDED` |
| **CR1** (released later) | Multi-currency wallets with a fixed FX table; cross-currency transfers convert with banker's rounding; **every old check still passes** | `WRONG_BEHAVIOR` / `REGRESSION` |

**Rate-limit rule.** All tester traffic comes from one IP (JUDGE_SPEC §3.5). The statement therefore defines the brute-force limit **per account**: after 10 failed logins for one account within 60 s, the API returns `429` for that account. Per-IP limits are not required. The load profile uses at least 50 accounts and stays under every per-account limit.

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

## 5. Checker contract

A checker is any executable in the tester image or the package. It is invoked as:

```text
<checker> --config /work/config.json --out /work/results.json
```

**`config.json`** (written by the judge):

```json
{
  "target_base_url": "https://…",
  "canary_base_url": "http://canary.epiq.internal",
  "run_id": "run_…",
  "seed": 1234,
  "selection": ["security/authz/*"],
  "time_budget_s": 300,
  "control": {"endpoint": "http://control.local", "token": "…"}
}
```

`control` is present only for checkers that need kill, pause or inspect actions. Those requests go to the worker, never to the target.

**`results.json`** (written by the checker):

```json
{
  "schema": "epiq/check-results@1",
  "results": [
    {
      "id": "S.authz.read-foreign-wallet",
      "outcome": "FAIL",
      "positive_control": "PASS",
      "severity": "critical", "cwe": "CWE-639", "asvs": "…", "blocking": true,
      "public_message": "Another user could read your wallet.",
      "evidence": {"requests": ["…"], "notes": "…"},
      "duration_ms": 412
    }
  ]
}
```

- **Rules.** Checkers must be deterministic given `seed`. They create their own users with random names, never assume an empty database, finish within `time_budget_s`, and report `ERROR` rather than guessing.
- **SDK (Phase 1):** `@epiq/checker-sdk` for TypeScript and `epiq-checker` for Python. They provide HTTP clients that record evidence, a user factory, a race helper (`parallel(n, fn)`), the positive-control/attack pair helper, and canary helpers.

## 6. Validation (`epiq problem validate`)

A package can be **published** only if all of these pass:

1. The schemas are valid (problem.yaml, the OpenAPI spec, the checker metadata). Every security check declares `cwe`, `asvs`, `severity` and `blocking`.
2. `reference/correct/*` is `ACCEPTED` in **10 out of 10** runs with **zero flaky checks**.
3. Every `reference/flawed/*` gets **exactly** the verdict in its `expected.yaml`. The expected failing check ids must fail, and **no other blocking check may fail** (otherwise the flawed reference is testing the wrong thing).
4. The `correct-cr1` reference passes CR1, and `flawed/cr1-regression` gets `REGRESSION`.
5. The SLO is calibrated: the correct reference's p95 is measured on the target runner class, and the result is stored.
6. Statements exist in en, uz and ru, and the editorial exists.
7. **Coverage report:** every ASVS requirement the problem claims to test is covered by at least one check.

## 7. Versioning

- `problem_version` is the content hash of the package. A human-readable `semver` goes in `CHANGELOG.md`.
- **New tests produce a new version.** Accepted results on older versions keep their label (*"Accepted on v3"*), and practice submissions can opt into a rejudge.
- Hacks verified in Break-it rounds land in `tests/security/hacks/` with credit to their author.
