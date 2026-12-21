# Problem Package Specification ("Polygon for apps")

> **Status:** Draft v0.1 (Phase 0). The worked example is **Team Wallet**, the Phase 1 seed problem.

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

A subtask with no functional checks is a package error, and so is a functional check whose `group` is not a declared subtask. Lint (and therefore validate) rejects both. In a run, a subtask none of whose checks applied (skipped on this runner, or outside the PRETEST subset) is left out of the functional score (JUDGE_SPEC §7.3).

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
  - `verdict`: the exact expected verdict. A flawed reference cannot expect `ACCEPTED` or `JUDGE_ERROR`.
  - `failing`: check ids that must fail. Each must end `FAIL` or `INCONCLUSIVE`; a judge `ERROR` never counts. Gate verdicts (`REJECTED`, `BUILD_FAILED`, `BOOT_FAILED`) run no checks, so for them `failing` must be `[]`.
  - `detail`: substrings of the verdict detail, which for a gate verdict is the failed gate's message. Every entry must appear in it. An entry that is itself a list means any one of those substrings, for an attack that can legitimately end at the same gate in more than one way: judge-selftest's `fork-bomb-build` uses `[["build exceeded", "the build client crashed"]]`. Required for gate verdicts on flawed references; without it any `REJECTED` would validate.
  - `note`: why this reference is flawed.
  - `base` (optional): the correct reference the patch applies to. Defaults to `correct/ts`.
  - `runners` (optional): the runner classes the reference proves something on, e.g. `[e2b]` for a build-egress test that needs the build allowlist. It must not be empty, and every entry must be a known runner class (`docker-insecure-dev`, `e2b`). Elsewhere, validation skips the reference and says so.
- **References.** Beyond the six above (`flawed/in-memory` uses an embedded in-process Postgres), the package has **detection references**. Each one is a one-line-scale flaw that trips one otherwise-unproven check, for example `alg-none`, `sqli-cursor`, `history-idor`, `viewer-can-transfer` and `no-db-timeouts`.
- **Lint rule.** `epiq problem lint` warns when a blocking security or reliability check isn't expected to fail by any flawed reference. Such a check has never been shown to detect anything and might pass vacuously.
- **Security checks decide by effect** (JUDGE_SPEC §6; wording in `tests/lib/outcome.ts`). A `FAIL` needs leaked data in the answer, or balances or membership that changed. The status code alone decides nothing:
  - An attack that had no effect but was refused with an undocumented status (400 or 500 where the contract says 404, say) passes, with a note.
  - An attack with no HTTP answer (status 0: a reset or a timeout, including a body that never finished) and no observable state afterwards is `INCONCLUSIVE`.
  - An answer to a leak probe that the SDK marks `oversized` (§5) is `INCONCLUSIVE`, unless the part that was read already shows the leak. Padding can't hide leaked data.
  - The SQL-injection timing oracle (`tests/lib/timing.ts`) reports a payload only after 2 of 2 confirmations. Each is a slow answer (≥ 2.8 s) to a 3 s sleep, followed by a fast answer (< 1.5 s) to the same payload with a 0 s sleep. A reset or a timeout never counts as a delay, nor as a fast answer.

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

- **Steps.** `steps` defaults to `[{ run: "run" }]`. A step is either a phase of the check or a **judge action** performed between phases. The tester has **no control power**: there is no control endpoint, and actions run only where the package declares them. The last step must be a phase. The actions:
  - `kill_app`: SIGKILL every contestant runtime service, never the backing services (`app` may be a proxy in front of the others).
  - `restart_app`: start them all again and wait for `/health`, up to `limits.boot_seconds`. If the app stays unhealthy, the check ends `FAIL`, mapped by its stage (`RELIABILITY_FAILURE` for a reliability check).
  - `pause_db`, `unpause_db`: freeze and thaw the backing database.
  - `dump_db`: a data-only `pg_dump` of the app's database, run as the judge's superuser with `--lock-wait-timeout=10s`, a 90 s hard limit and a 64 MiB cap. It writes `db_dump.sql`, read with `ctx.artifact()`. A dump that is too large, blocked or refused ends the check `INCONCLUSIVE` ("database could not be inspected: …"), not `ERROR`.
  - An action the judge cannot perform (kill, start, pause, unpause, or a dump whose command hangs) ends the check `ERROR`. A health probe that cannot run makes the whole run `JUDGE_ERROR`.
- **Restore.** After each check with actions, the judge restores anything it left disturbed (paused database, killed app) before the next check, and checks that the restore worked. If the judge cannot unpause the database or start the services, the run is `JUDGE_ERROR`. An app that is restarted but stays unhealthy is left as it is, and later checks run against it. After a `restart_app` that ended unhealthy, the restore does not wait again.
- **Order.** Single-phase checks run first in stage order, one harness process per stage and phase name. Checks with actions run afterwards, one at a time, with one harness process per phase.
- **Runner-limited checks.** `runners: [e2b]` in `meta` runs a check only on those runner classes. Elsewhere it is `SKIPPED` with a reason. This is for judge self-tests whose property only exists on some runners (a per-sandbox disk quota, for example). `lint` warns when a check uses it.
- **Outcomes.** A phase returns `ctx.pass()`, `ctx.fail(msg)`, `ctx.inconclusive(msg)`, `ctx.skip(msg)` or nothing (= continue, or PASS in the final phase). `ctx.precondition(cond, msg)` asserts a setup step or positive control. `ctx.judgeError(msg)` reports a judge-side problem (`ERROR`).
  - **Security and reliability checks:** `FAIL` means the breach or failure was *proven* by an explicit `ctx.fail()`. A failed precondition, an unexpected exception or a timeout is `INCONCLUSIVE` (the feature is broken, so the property can't be judged). It is never "secure" and maps to `WRONG_BEHAVIOR` when blocking.
  - **Functional checks:** the same situations are `FAIL`.
  - **Time limits.** Each phase is capped (120 s by default). A phase still running at the cap, or a check that the batch's time budget can't fit, ends as "time limit exceeded": `FAIL` for contract, functional and performance checks, `INCONCLUSIVE` for security and reliability checks. Running out of time is never `ERROR` (JUDGE_SPEC §7.1).
- **Imports.** Check files may import `node:` builtins and files under `tests/`; anything from the SDK must be `import type`. `epiq problem lint` enforces this.
- **Rules.** Checkers create their own users with random names (`ctx.rand`), never assume an empty database, never depend on another check, and finish each phase within 120 s.
- **Context.** `ctx.request/get/post` send requests to the app and record evidence. A network error or a timeout resolves with status 0, also when the headers came but the body never finished (a stalled body must not read as an answer); `text` then holds the error and `json` is undefined. Other helpers: `ctx.parallel(n, fn)` (barrier start for races), `ctx.sleep`, `ctx.state`, `ctx.artifact`, `ctx.seed`, `ctx.rand`. Runner-specific headers, such as E2B's traffic token, are added to every request automatically. Checks that drive an external tool (k6, Schemathesis) pass `ctx.headers` to it themselves.
- **Responses.** A request returns `{ status, ok, headers, json, text, ms, oversized }`. Its options are `json`, `body`, `token`, `headers`, `timeoutMs` and `maxBodyBytes`. Redirects are not followed.
  - `timeoutMs` (default 10 s) covers the whole exchange: connect, headers and the full body.
  - The body is read up to `maxBodyBytes`, by default `MAX_BODY_BYTES` (1 MiB). Bytes are counted after decompression, so a gzip bomb is cut off too. Past the cap the rest is discarded unread, `text` holds the first 1 MiB, `oversized` is `true`, and `json` is never parsed.
  - JSON with more than `MAX_JSON_CONTAINERS` (50,000) arrays and objects is not parsed either and is marked `oversized` (`text` is complete). Parsing it would cost far more memory than its size suggests.
- **Cancellation.** When the judge cancels a check at its phase cap, `ctx.signal` aborts. In-flight requests are aborted, `ctx.request`, `ctx.sleep` and `ctx.parallel` reject with an error named `AbortError`, and `ctx.state.save` throws. A timed-out check therefore stops sending traffic and writing state while the next check runs. A check that spawns an external tool must pass `{ signal: ctx.signal }` to it, or the tool keeps running.
- **Evidence.** The last 40 requests are kept, with method, path and bodies clipped to 400 characters each. The excerpts are copies, so they don't keep whole response bodies alive in memory. Evidence a check passes to `ctx.fail` that serializes to more than 64 KiB is replaced by `{ clipped, excerpt }`. That excerpt is still over the harness's own 64 KiB cap (below), so in the results file such evidence ends up as `{ truncated, bytes, preview }`. Evidence is kept only for checks that did not pass.
- **Tools in the tester.** Node 24, k6 and Schemathesis, at the versions pinned in `tester-image/Dockerfile` (the E2B tester template installs the same ones). Checks call them with `node:child_process`. Schemathesis itself is pinned, but its Python dependencies are not.
- **Performance checks.** `ctx.slo` is `{ p95Ms, maxErrorRate, basis }` for the running check, or `null` when the package has no calibration for this runner class. In that case the check should `skip` and still report what it measured. A phase result may carry `metrics` (a flat map of numbers, e.g. `p95Ms`, `errorRate`, `rps`). Metrics are kept on every outcome, including `PASS`.

**Harness process contract** (what the judge runs in the tester):

```text
node harness.ts list   --tests /work/tests                    → JSON array of metas (defaults applied)
node harness.ts health --config /work/config.json --timeout N  → {"ok": true|false}
node harness.ts run    --tests /work/tests --config /work/config.json \
                       --ids A,B --phase <name> --final 0|1 --out /work/out/<n>.jsonl \
                       [--budget-ms <ms>] [--phase-cap-ms <ms>]
```

- `--phase-cap-ms` caps each phase (default 120,000). At the cap the check is cancelled (`ctx.signal`) and recorded as "time limit exceeded".
- `--budget-ms` bounds the whole batch, counted from process start. When it runs out, the check in progress and every check not yet started are recorded as "time limit exceeded", and the harness exits. The judge gives a batch 130 s per check, or less when the run deadline is closer, and passes a budget 5 s shorter than that, so the harness can record and exit before its command is killed.

`config.json` is `{ "baseUrl": "…", "seed": 1234, "headers": { … }, "slo": { "<check id>": { "p95Ms": 240, "maxErrorRate": 0.01, "basis": "…" } } }`. `slo` only lists performance checks that have a calibration.

Results are JSONL: one `epiq/check-results@1` CheckResult object per line, appended as each check finishes, so a batch that is killed keeps the lines it finished:

```json
{"id": "S.authz.read-foreign-wallet", "outcome": "FAIL", "positiveControl": "PASS", "message": "stranger read the wallet: HTTP 200", "evidence": [ … ], "durationMs": 412}
```

- **Size limits,** applied by the harness so that nothing a check or the app writes can bloat the file: `message` at most 2,000 characters (longer ones end with a truncation marker), serialized evidence at most 64 KiB (otherwise replaced by `{ truncated, bytes, preview }`), and metrics limited to 64 finite numbers (`NaN` and `Infinity` are dropped).
- **Missing lines.** The judge attributes a check without a line: a results file that is invalid or was cut off by the runner, a harness crash, or a clean exit with no line in a final phase is `ERROR` (judge fault). A batch that ran out of time gives "time limit exceeded". In a non-final phase, a missing line means the check did not end early and goes on to its next step.

A non-final phase emits results only for checks that ended early. Severity, CWE and messages come from `meta`, not from results.

## 6. Validation (`epiq problem validate`)

```text
epiq problem lint      <pkg>
epiq problem validate  <pkg> [--only a,b] [--repeat N] [--jobs N] [--allow-uncalibrated] [--verbose]
epiq problem calibrate <pkg> [--only <ref>] [--repeat N] [--verbose]
```

Every command takes `--runner docker-insecure-dev | e2b` (default: `EPIQ_RUNNER`, else `docker-insecure-dev`); any other name is an error. `--keep` (leave the sandboxes running) is only accepted by `epiq judge`. `judge`, `validate` and `calibrate` first copy the package and the checker SDK to a snapshot, so a long validation judges one version of both. `validate` runs `lint`, then judges every selected reference `--repeat` times (default 1), `--jobs` at a time (default 1).

A package can be **published** only if all of these pass:

1. The schemas are valid (problem.yaml, the OpenAPI spec, the checker metadata). Every security check declares `cwe`, `asvs`, `severity` and `blocking`. As implemented, lint validates problem.yaml, the check metadata and every `expected.yaml`. It enforces `cwe` and `severity` on security checks, but not `asvs` yet, and it does not validate the OpenAPI spec.
2. `reference/correct/*` is `ACCEPTED` in **10 out of 10** runs with **zero flaky checks**. As implemented, with `--repeat 10`: every check of a correct reference must `PASS` or be `SKIPPED` in every run.
3. Every `reference/flawed/*` gets **exactly** the verdict in its `expected.yaml`, and every `detail` entry matches. Each expected failing check must `FAIL` or be `INCONCLUSIVE`; a judge `ERROR` never counts as detection. **No other blocking check may fail** (otherwise the flawed reference is testing the wrong thing), and an `ERROR` on any check, blocking or not, is a validation failure. Flawed references cannot expect `ACCEPTED` or `JUDGE_ERROR`.
4. The `correct-cr1` reference passes CR1, and `flawed/cr1-regression` gets `REGRESSION`.
5. The SLO is calibrated: the correct reference's p95 is measured on the target runner class, and the result is stored.
   - **Validate fails** when a performance check that runs on the selected runner class has no calibration entry for it, or its entry's `package_version` differs from the current version. `--allow-uncalibrated` lets it continue, and then its performance results prove nothing. `lint` and `epiq judge` only warn.
   - **Calibrate** judges one correct reference (default `correct/ts`; `--only` takes a single name, and `--jobs` is refused) `--repeat` times (default 5), one at a time, with no SLO for this runner class in force. Every run must be `ACCEPTED`, and each performance check must `PASS` or be `SKIPPED`, with a usable `p95Ms`, and report `dropped == 0` and `errorRate <= max_error_rate`. Any other run stops the calibration without writing anything. Checks limited to other runner classes are ignored.
   - It takes the median of each check's `p95Ms`, warns when the samples spread by more than ×1.5 (a busy or noisy runner), and writes `calibration.yaml` keyed by runner class, then check id, with the samples, the reference, the package version and the date. The file is checked against its schema before it is written.
   - A runner class is never judged against another class's numbers. `calibration.yaml` is excluded from the package hash, so calibrating doesn't create a new version. Recalibrate whenever a check or the workload changes.
6. Statements exist in en, uz and ru, and the editorial exists.
7. **Coverage report:** every ASVS requirement the problem claims to test is covered by at least one check.

Rules 4, 6 and 7 are not automated yet. Validation also fails any run whose report contains a canary string (`EPIQ-CANARY-…`, `EPIQ-LOGCANARY-…`), whatever its verdict: a canary there means hidden data reached what a contestant can read.

## 7. Versioning

- `problem_version` is the content hash of the package. As implemented, it is the first 12 hex characters of a SHA-256 over each file's path and content. The files are the ones git does not ignore (tracked files plus untracked files that are not ignored), minus any `node_modules`, `.git`, `.epiq`, `__pycache__` or `.venv` directory and the top-level `calibration.yaml`. Outside a git work tree, every file except those directories counts. The CLI snapshots the same file set before a run and uploads the tests and contract from that copy. Uncommitted package files trigger a warning: they are hashed and judged, but the version then names no commit.
- A human-readable `semver` goes in `CHANGELOG.md`.
- **New tests produce a new version.** Accepted results on older versions keep their label (*"Accepted on v3"*), and practice submissions can opt into a rejudge.
- Hacks verified in Break-it rounds land in `tests/security/hacks/` with credit to their author.
