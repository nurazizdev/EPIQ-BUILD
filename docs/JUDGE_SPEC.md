# Judge Specification

> **Status:** Draft v0.1 (Phase 0). **Owner:** engineering. **Audience:** founder, problem setters, engineers.
> This is the most important document in the repo. It defines what a submission must look like, what the judge does to it, and how verdicts and points are decided.

## 1. Summary

- A submission is a **git commit** containing a `compose.yaml` that follows the **EPIQ Compose Profile** (§3). The judge builds and runs it in a disposable microVM, with no internet access at runtime.
- The judge tests the app **only through the problem's contract**: an OpenAPI spec, plus a UI contract for full-stack problems. It works the same way whatever language or framework the app is written in.
- The judge runs fixed **gates** in order: intake → build → boot. After boot, five **test stages** run: contract, functional, security, performance and reliability. Every check is deterministic code.
- **"Accepted" is a gate, not a score.** It requires that all functional checks pass, that no critical or high-severity exploit succeeds, and that no blocking reliability check fails. **Points** rank Accepted and non-Accepted submissions in contests.
- **An LLM never decides a verdict.** LLM review (Phase 3) can only add quality points.
- The app sees every request the judge sends, so it could record the hidden tests. During contests we therefore **never return runtime logs or raw evidence from hidden stages** (§9).

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Problem package** | Everything a problem needs: statement, contract, tests, reference solutions. See [PROBLEM_PACKAGE_SPEC.md](PROBLEM_PACKAGE_SPEC.md). |
| **Contract** | The machine-testable interface every submission must implement: run contract, API contract and UI contract. |
| **Run** | One execution of the judge pipeline on one submission, against one problem version and one judge version. |
| **Check** | One test with a single outcome, e.g. `S.idor.read-foreign-wallet`. |
| **Group** | A set of checks that is scored together, e.g. the functional subtask `F2-transfers`. |
| **Target sandbox** | The microVM where the submission is built and runs. Treated as **hostile**. |
| **Tester sandbox** | A separate microVM that runs our checkers against the target. Trusted code, but it handles hostile responses. |
| **Static sandbox** | A short-lived microVM that runs source-level scanners on the submitted code. It holds no hidden tests. |
| **Pretest / system test** | A cheap subset of checks run during a contest, and the full suite run after it, the same split Codeforces uses (§8). |

## 3. The run contract (EPIQ Compose Profile)

The contestant provides a `compose.yaml` at the repository root. It contains only the contestant's own services, built from source. The judge adds the backing services that the problem declares (e.g. Postgres) and injects their connection details.

### 3.1 Rules (enforced by the intake validator)

| Allowed | Forbidden (submission is `REJECTED`) |
|---|---|
| Up to **3 runtime services**, each with `build:`. `context` is a relative path to a directory that exists in the submission (no URLs, git refs or `..`). `dockerfile` is a file in the submission inside that context. Plus an optional **test service** labelled `epiq.role: test` (§5, stage 6) | `image:` on contestant services (everything must build from source) |
| `command`, `entrypoint`, `environment`, `depends_on`, `healthcheck`, `user`, `working_dir`, `read_only`, `labels`, `init`, `stop_signal`, `stop_grace_period`, `restart`, `cap_drop`, and `x-*` extension fields | `privileged`, `cap_add`, `devices`, `security_opt`, `sysctls`, `pid`, `ipc`, `network_mode`, `userns_mode`, `runtime`, `cgroup_parent`, `ulimits`, `container_name`, `volumes_from` |
| Plain named volumes and `tmpfs`. Long-syntax volume entries need an explicit `type` (`volume` or `tmpfs`) | Bind mounts, the Docker socket, `secrets`, `configs`, `env_file`, `extends`, `include`, `profiles`, volumes with a driver, driver options or `external` |
| `expose` | `ports` (the judge controls what's exposed), `extra_hosts`, `dns`, custom networks |
| Build keys `context`, `dockerfile`, `args` and `target` | Every other build key (`dockerfile_inline`, `secrets`, `ssh`, `additional_contexts`, `network`, …), and build args named `BUILDKIT_*` (reserved) |
| Dockerfile `FROM` images in the **base-image allowlist** (official language and OS images, mirrored through our registry cache). `COPY --from`, `ADD --from` and `RUN --mount=…,from=` only for earlier stages | Any other base image, also through `--from` or `from=` |

The validator works from allowlists: an unknown key is an error. It also rejects:

- **YAML that Compose would read differently.** `compose.yaml` must not use variable interpolation (any `$`, including `$$`), YAML merge keys (`<<`), explicit tags (`!reset`, `!override`), YAML directives, duplicate or non-string keys, or more than one document. Compose resolves these itself, so the file intake checked would not be the file that runs.
- **Dockerfile features that reach past the allowlist or change how the file is parsed.** Parser directives (`# syntax=`, `# escape=`, `# check=`) are rejected, and so is any `# key=value` comment before the first instruction (for example `# NODE_ENV=production` above `FROM`). So are `ADD` from a URL or a git repository, `ONBUILD`, unknown instructions, `FROM` flags other than `--platform`, variable base images (`FROM $IMAGE`), a Dockerfile with no `FROM`, and heredocs that are never closed or whose body looks like an instruction that pulls from another image.
- **Names the judge owns.** Service names starting with `epiq`, and labels with the `com.docker.` prefix.

One service must be named **`app`**. It must listen on `$PORT` (always `8080`), and it's the only entry point the tester can reach. For full-stack problems, `app` serves both the UI and the API, or acts as a reverse proxy in front of the other services.

### 3.2 What the judge injects

| Variable | Purpose |
|---|---|
| `PORT` | `8080` |
| `PUBLIC_BASE_URL` | The URL the tester uses (needed for redirects, cookies and CORS) |
| `APP_SECRET` | 32 random bytes **regenerated for every run**. Apps must use it for signing and encryption. A hard-coded secret shows up as a token-forgery breach. |
| `DATABASE_URL`, `REDIS_URL`, `S3_*` | Connection details for the backing services this problem declares. Only Postgres (`DATABASE_URL`) exists so far. |
| `TZ=UTC` | Deterministic time handling |

Variables prefixed `EPIQ_` are reserved. A submission that sets them, under `environment:` or with `ENV` in a Dockerfile, is `REJECTED`.

The judge runs every compose command with its own empty `--env-file`, so Compose never reads the submission's `.env`. That file could otherwise set `COMPOSE_*` options or feed interpolation.

**The database belongs to the judge.** When a problem declares `postgres`, the judge adds `epiq-postgres` (`postgres:16-alpine`). Its superuser has a random per-run password that the app never sees. The app gets its own role, `epiq` (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`), which owns the database `epiq` and its `public` schema. `DATABASE_URL` uses that role. Apps must not need superuser features: `CREATE EXTENSION` of untrusted extensions, `COPY … TO/FROM PROGRAM`, `ALTER SYSTEM`. The database runs with `mem_limit: 512m` and `pids_limit: 256`, outside the contestant's budget. The contestant's runtime services share 3 GiB of memory, with a PID limit of 512 each.

### 3.3 No test backdoors

Problems **must not** require reset, seed or debug endpoints. A test-only endpoint is itself an attack surface, and security is what we judge. Checkers set up state **through the public API**: they register users with random names and create their own data. Isolation between checks comes from data namespacing. A check that runs past its phase cap is cancelled before the next check runs: its in-flight requests are aborted, and it can send no more through the SDK. Destructive checks run last (§5).

### 3.4 Readiness

`GET /health` must return `200` within **90 s** of start (problems may override this with `limits.boot_seconds`). Otherwise the verdict is `BOOT_FAILED`. The budget starts once the judge's own database is healthy and the app's role exists; `docker compose up` counts toward it.

### 3.5 One source IP

All tester traffic comes from **one IP address**. Problems must therefore define rate limits **per account or per API key, never per IP**. A per-IP limit would make the load test fail, and a missing limit is a finding (CWE-307). Load profiles must spread their traffic over many accounts and stay under the per-account limits.

## 4. API and UI contracts

- **API contract:** an OpenAPI 3.1 document in the package. It covers paths, methods, schemas, status codes, the auth scheme (normally bearer token or HTTP-only cookie session) and the **error format**. A shared default is the Problem Details style: `{type, title, status, detail}`.
- **UI contract** (full-stack problems only): the required routes, plus how checkers find each required element. **Accessible role and name come first** (e.g. "button named *Transfer*"), so the contract enforces accessibility at the same time. `data-testid` is the fallback for non-semantic elements.
- The contract is public. Tests built on it are hidden.

## 5. Pipeline

```mermaid
flowchart LR
  I[0 Intake] --> B[1 Build] --> U[2 Boot]
  U --> C[3a Contract]
  U --> F[3b Functional]
  C --> S[4 Security]
  F --> S
  S --> P[5a Performance] --> R[5b Reliability]
  I --> Q[6 Static and quality]
  R --> V[7 Verdict and report]
  Q --> V
```

**Gates 0–2 are hard gates**: if one fails, the run stops. After boot, **every stage runs** even if an earlier stage had failures, so the report is complete. The order is chosen so that destructive checks run last.

| # | Stage | Where | Checks | Fails with |
|---|---|---|---|---|
| 0 | **Intake** | control plane | Fetch the repo at the commit SHA and store an immutable snapshot keyed by content hash. Enforce size limits (repo ≤ 50 MB, ≤ 5,000 files). Run path and symlink sanity checks and validate the Compose Profile. | `REJECTED` |
| 1 | **Build** | target sandbox | `docker compose build`. Network access goes only through the **registry allowlist** (npm, PyPI, Go proxy, Maven Central, crates.io, Debian/Alpine mirrors, our base-image cache). Wall time ≤ 10 min. As implemented: on E2B the allowlist is E2B's own egress filter over exact hostnames (`BUILD_HOSTS` in `packages/runner/src/e2b.ts`), implemented but not yet exercised. `docker-insecure-dev` builds with open internet. If the build takes every PID in the sandbox and `docker compose` itself crashes (a Go goroutine dump), the message says "docker compose build failed: the build client crashed, usually because the build used up the sandbox's process limit". | `BUILD_FAILED` |
| — | *network lock* | target sandbox | Switch egress to **deny-all**, then run a probe that must fail to reach the internet (a probe host that is never allowlisted). If the probe gets an answer, the run aborts as `JUDGE_ERROR`; alerting is planned. As implemented, the probes fetch `http://1.1.1.1/` and `http://example.com/`. On E2B (not yet exercised), a probe whose result can't be classified also aborts the run, and the inner Docker daemon is restarted at the lock so that no build-time connection outlives it. | — |
| 2 | **Boot** | target sandbox | Start the backing services and create the app's database role, then `compose up` and wait for `/health` (§3.4). Boot logs are captured **only until health is reached**. | `BOOT_FAILED` |
| 3a | **Contract** | tester sandbox | Property-based fuzzing generated from the OpenAPI spec (Schemathesis): schema conformance, no 5xx on invalid input, documented status codes. As implemented: time-boxed (30 s) with positive and negative generation, deterministic generation and one worker, so every app gets the same sequence of requests. How far into it a run gets depends on the app's speed (about 2,100–3,600 requests per 30 s for the reference solutions on the laptop), so a failure deep in the sequence can show up in one run and not the next. A package hook gives each request a fresh `Idempotency-Key` and points generated ids at real resources, so success responses get checked too. Each failure comes with a reproducing `curl`. | `CONTRACT_VIOLATION` |
| 3b | **Functional** | tester sandbox | Hidden API scenario tests, plus Playwright E2E for full-stack problems. Organised into IOI-style **subtasks**. Playwright E2E is not built yet; no full-stack problem exists. | `WRONG_BEHAVIOR` |
| 4 | **Security** | tester + target | The problem's **exploit suite** (§6), generic DAST (ZAP API scan plus selected Nuclei templates, run with a time budget), checks on headers, cookies and CORS, and white-box checks (e.g. passwords stored in plain text). As implemented: the exploit suite and white-box checks. Generic DAST moves to Phase 2, and there are no generic header, cookie or CORS checks yet. | `SECURITY_BREACH` |
| 5a | **Performance** | tester sandbox | Load test (k6) on the problem's workload profile. Measures p95 latency and error rate against the SLO (§7.4). As implemented: an **open model** (requests arrive at a fixed rate, well under the reference's capacity), so an app that can't keep up builds a visible queue. A closed model with N users caps the queue at N and hid a 6× throughput collapse in testing. Arrivals k6 has to drop count as failed requests. The package decides which requests count toward p95; Team Wallet leaves out logins, whose speed depends on the password-hash cost. | `PERFORMANCE_LIMIT_EXCEEDED` |
| 5b | **Reliability** | tester + target | Race and concurrency invariants, idempotency, **crash durability** (`kill -9` every contestant runtime service, restart them, check the data), **dependency fault** (pause the DB, expect graceful errors, resume, expect recovery), malformed input. | `RELIABILITY_FAILURE` |
| 6 | **Static and quality** | static sandbox (runs alongside 1–5) | Secret scanning (gitleaks), dependency audit (OSV-Scanner), SAST (Opengrep with our own rules, **advisory only**), basic metrics. The LLM review comes in Phase 3. **The contestant's own tests** (the optional `epiq.role: test` service) run inside the target **right after boot, before any hidden check**. If they ran later, a test could print hidden requests the app had saved. Their output follows the same visibility rules as runtime logs (§9). **Not built yet:** no stage 6 tool runs, and intake accepts the test service but the judge never starts it. | — (points only) |
| 7 | **Verdict and report** | control plane | Apply §7. Write the JSON report and the human-readable report. | — |

**Limits per run (defaults):** target 2 vCPU / 4 GiB; tester 2 vCPU / 4 GiB; total wall time ≤ 25 min. Stage time budgets live in `problem.yaml`. The total (`limits.total_seconds`) counts from the start of the run, so build, boot, sandbox setup and uploads use it too. It is checked before each batch of checks, and checks that can't start in time end as "time limit exceeded" (§7.1). On `docker-insecure-dev` the tester gets 1 vCPU / 1 GiB, and the whole target is capped at 4,096 PIDs.

**Where checks run matters.** Checkers and hidden tests live **only** in the tester sandbox, never in the target. Actions that need to reach inside the target (kill, pause, white-box inspection) go through the runner's control channel. They are never run by code the contestant controls. Like every judge command in a sandbox, they are bounded inside the sandbox: a command that outlives its time limit is killed there, not just abandoned by the client (on E2B: implemented, not yet exercised). See the trust analysis in [THREAT_MODEL.md](THREAT_MODEL.md).

**Network paths on E2B.** E2B provides no private network between sandboxes. It blocks private address ranges.

- **Tester → target:** the tester reaches the target only through the target's **port URL**, protected by a traffic access token. The Phase 1 spike must verify this restriction.
- **The tester's egress allowlist is that one exact hostname.** Never a wildcard such as `*.e2b.app`: a contestant could open their own sandbox under the same domain and receive exfiltrated hidden tests.
- **Hidden tests go in, and the results file comes out, through the runner's own API** (file writes and command execution), driven by the worker. The tester needs no access to object storage or to the result callback.

## 6. Security checks: how exploits are judged

Every security check is a **pair**:

1. a **positive control**: the legitimate action works (the owner can read their own wallet), then
2. the **attack**: the illegitimate action is blocked (another user cannot read it).

| Positive control | Attack | Result |
|---|---|---|
| passes | blocked | `PASS` |
| passes | **succeeds** | `FAIL`: a confirmed vulnerability |
| fails | — | `INCONCLUSIVE`. The feature is broken, so we can't tell whether it's secure. Earns no points and **never counts as secure**. |
| passes | outcome can't be observed (no HTTP answer and no visible effect, or an answer too large to inspect whole) | `INCONCLUSIVE`. Unknown never counts as secure. |

Without this rule, a broken app would look secure. BaxBench avoids the same trap by measuring security only on functionally correct programs.

**Judged by effect, not by status code.** "Succeeds" means a demonstrated effect: protected data in the answer, or balances or membership that changed. An attack that had no such effect passes even when it was refused with an undocumented status (say 400 or 500 where the contract says 404). The report adds a note, because the status code is a contract matter, not a breach. PROBLEM_PACKAGE_SPEC §4 describes how Team Wallet applies this.

Each check declares `cwe`, `asvs` (OWASP ASVS 5.0 requirement id), `severity` (`critical | high | medium | low`) and `blocking` (normally true for critical and high). The schema requires `cwe` and `severity` on security checks and `blocking` on every check, with no default. It does not enforce `asvs` yet.

**Detecting blind attacks** (planned for Phase 2; no Phase 1 check needs it). An append-only **canary service** serves fake cloud-metadata credentials and logs every request. SSRF, blind XSS and webhook-abuse checks point the app at the canary, and a hit is proof. Stored-XSS checks render pages in the tester's browser as the victim and watch for payload execution.

Where does the canary live? The target has deny-all egress, so it can't be anywhere on the internet. **MVP choice:** a judge-injected **sidecar container** on the target's compose network, with the alias `canary.epiq.internal`. The worker reads its log through the control channel. This carries the same residual risk as THREAT_MODEL §5. **Fallback, if the spike finds problems:** a per-run canary endpoint on our own infrastructure, allowlisted in the target's runtime egress. The egress probe then targets a different host.

**Exploit success is final.** A succeeded attack is never retried away. Race-condition attacks run *K* attempts (default 5), and one invariant violation is enough to fail.

## 7. Verdicts and scoring

### 7.1 Verdicts

| Verdict | Meaning (plain language) |
|---|---|
| `ACCEPTED` | Meets the bar for production use **for this problem's spec**: all functional checks pass, no blocking security or reliability failure, SLO met |
| `REJECTED` | The submission breaks the rules (Compose Profile, size, reserved variables; committed live secrets once stage 6 exists) |
| `BUILD_FAILED` | Didn't build |
| `BOOT_FAILED` | Built, but never became healthy |
| `SECURITY_BREACH (CWE-…)` | At least one blocking exploit **succeeded** |
| `RELIABILITY_FAILURE` | Lost data, double-spent, crashed, or didn't recover |
| `WRONG_BEHAVIOR` | A functional check failed (the "Wrong Answer" of app-building) |
| `CONTRACT_VIOLATION` | Responses don't match the published contract |
| `PERFORMANCE_LIMIT_EXCEEDED` | Missed the SLO (the "Time Limit Exceeded" of app-building) |
| `REGRESSION` | In a change-request round, previously passing behaviour now fails |
| `JUDGE_ERROR` | Our fault. Never counted against the user. The platform will queue an automatic rejudge (Phase 2). |

**Precedence when several things fail:**
`REJECTED > BUILD_FAILED > BOOT_FAILED > SECURITY_BREACH > RELIABILITY_FAILURE > REGRESSION > WRONG_BEHAVIOR > CONTRACT_VIOLATION > PERFORMANCE_LIMIT_EXCEEDED > ACCEPTED`.
The headline shows the most important problem. The report always lists **all** failures.

**How check outcomes become a verdict** (`packages/judge-core/src/verdict.ts`):

- **A failed gate decides.** Intake, build or boot gives `REJECTED`, `BUILD_FAILED` or `BOOT_FAILED`, with 0 points.
- **A proven blocking `FAIL` decides,** even when other blocking checks ended `ERROR`. Each blocking `FAIL` proposes its stage's verdict: security → `SECURITY_BREACH`, reliability → `RELIABILITY_FAILURE`, functional → `WRONG_BEHAVIOR` (`REGRESSION` for old checks in a change-request round), contract → `CONTRACT_VIOLATION`, performance → `PERFORMANCE_LIMIT_EXCEEDED`.
- **`JUDGE_ERROR` only when blocking checks ended `ERROR` and no blocking `FAIL` decides.** `INCONCLUSIVE` does not outrank `ERROR`: the judge-side fault may be what broke the positive control (a database left paused, for example).
- **A blocking `INCONCLUSIVE`** proposes `WRONG_BEHAVIOR` (`REGRESSION` for old checks in a change-request round).
- **Quality-stage checks never affect the verdict,** whatever their outcome, even a blocking `ERROR`.
- **Checks that ended `ERROR`** while the verdict was decided anyway (by a proven `FAIL`, or because they are non-blocking or quality checks) are listed in the report's `erroredChecks`. This can happen on an `ACCEPTED` report too. A platform may rejudge such runs.
- **Running out of time is the submission's outcome.** The run deadline (`total_seconds`), a check batch's budget and a check's phase cap (120 s) all end the affected checks as "time limit exceeded": `FAIL` for contract, functional and performance checks, `INCONCLUSIVE` for security and reliability checks (so `WRONG_BEHAVIOR` when blocking). None of them gives `ERROR`. Judge-side breakdowns still do: a results file the runner cut off, a database dump whose exec hangs, a health probe that cannot run (§7.2).
- **A stalled judge host invalidates the run.** If the judge host was suspended or stalled for 30 s or more during the run (laptop standby, a paused VM), the verdict is `JUDGE_ERROR` with "the judge host was suspended for N s during the run (every timer expired at once); rerun". This overrides gates and checks, because every timer expired at once on resume.

**Scope of "Accepted".** The precise statement is *"Accepted on problem P vN by judge vM"*. It is evidence against a defined bar, not a general security certification. The UI must say so.

### 7.2 Check outcomes

`PASS | FAIL | INCONCLUSIVE | ERROR | SKIPPED`. `ERROR` means a judge-side failure: a package bug, a harness that crashed or wrote an invalid or cut-off results file, or a control action the judge could not perform. A blocking `ERROR` makes the run `JUDGE_ERROR` unless a proven `FAIL` decides (§7.1). `SKIPPED` means the check did not apply to this run: for example, it is limited to another runner class, or it is a performance check with no calibration for this one.

Some judge-side failures end the whole run as `JUDGE_ERROR` at once, and its check results are discarded: a health probe that cannot run, and a restore the judge cannot complete after a check (unpausing the database, starting the app's services). Control actions that the app can influence are decided per check (PROBLEM_PACKAGE_SPEC §5):

- An app that does not become healthy after `restart_app` makes that check `FAIL`, mapped by the check's stage. Today only reliability checks restart the app, so this gives `RELIABILITY_FAILURE`. Later checks run against the app as it is.
- A database dump that is too large (over 64 MiB), blocked by the app's locks or refused makes the check `INCONCLUSIVE` ("database could not be inspected: …"), not `ERROR`.

### 7.3 Points (defaults; overridable per problem)

| Bucket | Default weight | How it's computed |
|---|---|---|
| Functional | 40 | IOI subtasks, all-or-nothing per subtask |
| Security | 30 | Severity-weighted: critical 10, high 6, medium 3, low 1. Score = weight × (weights of `PASS` checks / total weights). `INCONCLUSIVE` earns 0. |
| Reliability | 15 | Equal weight per check, `PASS` only |
| Performance | 5 | 5 if the SLO is met, scaled down to 0 at 2× the SLO |
| Quality | 10 | Own tests present and passing (5), clean static scan (5). LLM review joins this bucket in Phase 3. |
| **Change request** | +30 (separate part) | New-feature checks, plus **all** old checks re-run. Any regression in old checks makes the part's verdict `REGRESSION`. |

What counts toward points:

- `SKIPPED` checks, and `ERROR`s of non-blocking or quality checks, are left out of both numerator and denominator. A judge-side failure must not cost a contestant points.
- A blocking `ERROR` reaches scoring only when a proven `FAIL` already decided the verdict. It keeps 0 credit, so an app that crashes the harness cannot turn an errored bucket into full points.
- A functional subtask with no applicable check in the run (skipped on this runner, not in the PRETEST subset, or only non-blocking `ERROR`s) is left out of both earned and total points.
- A bucket with no applicable checks gets full points. Today that means all 10 quality points (stage 6 is not built), and all performance points on a runner class with no calibration (the load check skips).
- A failed gate or a `JUDGE_ERROR` scores 0.

**Which submission counts** is always **one whole submission**, never the best result per subtask combined across submissions (that would reward an app that doesn't exist).

- **Sprint contests:** the **FULL (system-test) result of the contestant's final submission**. By default that's the last submission that passed its pretests. Whether contestants may *select* a different one is an open question (OPEN_QUESTIONS #12). Ties are broken by the submission time.
- **Practice:** the best FULL result across all submissions.

### 7.4 Performance SLOs are relative

Hardware differs between runner backends and over time. A problem's SLO is therefore defined as `max(absolute_floor, k × reference_p95)`, where `reference_p95` is measured for the package's **correct reference** on the **same runner class** (default *k* = 3). It is recalibrated whenever the runner class or the package changes. This mirrors how competitive programming sets time limits from the reference solution.

As implemented, `epiq problem calibrate` takes the median p95 over several runs of the correct reference. It uses only runs that were `ACCEPTED` and healthy under load: no dropped arrivals and an error rate within `max_error_rate`. Any other run stops the calibration. Details are in PROBLEM_PACKAGE_SPEC §6, rule 5.

## 8. Submission modes

| Mode | Checks | When used | Cost |
|---|---|---|---|
| `PRETEST` | Gates 0–2, public tests, a hidden functional subset, security smoke tests | During Sprint contests; unlimited-ish within quota | low (~5 min) |
| `FULL` | Everything | Practice archive; **system testing** of each contestant's final submission after a contest | full (~12–20 min) |
| `CHANGE_REQUEST` | `FULL` plus the CR suite | After the CR is released | full |
| `LOCAL` | Public tests only, on the contestant's own machine. Planned: Phase 1's `epiq judge` runs a package's whole suite and has no public-only filter yet | Any time | free (local Docker) |

Sprint contests follow the Codeforces model: pretests during the contest, system tests after it. That keeps live feedback fast and cost low, and it's a format RoboContest users already understand.

## 9. Feedback policy (what contestants see)

| Shown | During contest | After contest / practice |
|---|---|---|
| Verdict, points and status per group | ✅ | ✅ |
| Public description of each failed check (e.g. *"another user could read your wallet"*) | ✅ | ✅ |
| Build log (the tail, at most 64 KiB) | ✅ | ✅ |
| Boot log up to health | ✅ | ✅ |
| Runtime logs from test stages | ❌ | ✅ |
| Raw evidence (requests, responses, exploit scripts) | ❌ | ✅ (full upsolving) |

**Why the restriction?** The app receives every hidden request, so it can write them to its own logs. It can also echo request content into responses that would appear as evidence. Either would leak hidden tests while the contest is running.

**Size caps.** Every log excerpt the judge keeps (build output, app logs, error details) is capped by line count and at 64 KiB, because a hostile build can print one multi-megabyte line. Evidence is capped too (PROBLEM_PACKAGE_SPEC §5).

## 10. Determinism, flakiness, rejudging

- Every run records `judge_version`, `tester_image_digest`, `problem_version` (content hash), `runner_class` and the seeds used. As implemented, a report records `judgeVersion`, `problem.version` (PROBLEM_PACKAGE_SPEC §7), `runnerClass`, and `provenance`:
  - `checkerSdk`: the content hash of the checker SDK files uploaded to the tester;
  - `testerImage`: on `docker-insecure-dev` the local image id, or the tag plus the hash of the Dockerfile it is built from; on E2B the template name.

  Not yet: seeds are not recorded, and testers start from a tag or a template name, not a pinned digest.
- **Functional checks** that fail get one retry in the same run. If the retry passes, the result is `PASS` flagged *flaky* and counts toward the package's flake budget. A package whose correct reference shows any flake fails validation. Planned: Phase 1 has no retries. A correct reference must pass every check in every run instead (PROBLEM_PACKAGE_SPEC §6).
- **Security exploits** are never retried away (§6).
- **Rejudging:**
  - Practice submissions can be rejudged when a package gains new tests (e.g. tests added from successful hacks). Earlier Accepted results keep their version label.
  - Contest results are frozen once ratings are applied.

## 11. Change-request rounds (maintainability)

- Every problem ships 1–2 hidden CRs, released at a scheduled time (Sprint) or after Accepted (Practice).
- **Design A (MVP):** the contestant implements the CR within a time limit and submits a new commit. The judge re-runs **old and new** suites.
- **Design B (Phase 3 experiment):** a fixed-budget platform agent attempts the CR on the contestant's code, with the same model, prompt and budget for everyone and *N* runs. Success rate and cost measure **how changeable the code is**, separately from the contestant's skill. See [ADR-0009](adr/0009-change-requests-contestant-first.md).

## 12. Break-it rounds (Phase 3, outline)

- Accepted submissions are frozen and deployed as replicas inside our sandbox.
- A **hack** is an executable script written against a small SDK (`target_url`, helper clients), plus a claimed CWE. The judge runs it against the replica and checks the claim with the same pair logic as §6.
- Scoring follows BIBIFI: attacker gains, defender loses, deduplication by root cause, a cap on reports per attacker, and a fix phase where one fix credits all the duplicates it resolves.
- Verified hacks are added to the package's exploit suite in its next version.

## 13. LLM review rules (Phase 3)

- **Advisory and points-only.** It never changes a verdict.
- Uses a rubric of observable criteria and schema-constrained output that cites file and line. It runs 3 samples and takes the median, with prompt caching across samples.
- **Submitted code is untrusted data.** It is passed delimited. Text aimed at the judge (e.g. "ignore previous instructions") is detected and treated as an **integrity violation**.
- Calibrated by injecting known defects into the correct reference; scores must drop. Test-retest consistency is measured, and humans audit the top-N entries in rated contests.
- Runs only on submissions that pass the gates, to control cost (see [COST_MODEL.md](COST_MODEL.md)).

## 14. Report format

The canonical schema is `epiq/report@1`, defined as code in `packages/contracts/src/index.ts` and versioned. A trimmed example:

```json
{
  "schema": "epiq/report@1", "runId": "mxwqvsuz776f0d", "mode": "FULL",
  "problem": {"id": "team-wallet", "version": "b7afc5b883df"},
  "judgeVersion": "0.1.0", "runnerClass": "docker-insecure-dev",
  "verdict": "SECURITY_BREACH", "verdictDetail": ["CWE-639"],
  "score": {"total": 71.5, "functional": 40, "security": 16.5, "reliability": 5, "performance": 0, "quality": 10},
  "gates": [{"gate": "intake", "ok": true, "durationMs": 10}, {"gate": "build", "ok": true, "durationMs": 12195},
            {"gate": "boot", "ok": true, "durationMs": 1870}],
  "checks": [{"id": "S.authz.read-foreign-wallet", "stage": "security", "group": "authorization",
              "publicMessage": "Another user could read your wallet (object-level authorization missing).",
              "severity": "critical", "cwe": "CWE-639", "blocking": true, "outcome": "FAIL", "positiveControl": "PASS",
              "message": "stranger read the wallet: HTTP 200", "evidence": [ … ], "durationMs": 412}],
  "timings": {"startedAt": "2026-12-21T03:58:18.588Z", "finishedAt": "2026-12-21T04:00:21.325Z",
              "totalMs": 122737, "hostStall": {"maxGapMs": 16, "totalMs": 0}},
  "provenance": {"checkerSdk": "d1a44ad1587f", "testerImage": "epiq/tester:dev@sha256:…"}
}
```

- `verdictDetail` holds the failed gate's message, the ids of the checks behind the verdict, or the CWEs for `SECURITY_BREACH`. For `JUDGE_ERROR` it holds the error or the errored check ids.
- `erroredChecks` appears only when it is not empty (§7.1).
- Each entry in `checks` carries the check's full metadata plus its outcome, message, metrics and, for non-passing checks, evidence.
- `timings.totalMs` is measured on the monotonic clock, so a wall-clock step does not change it. `timings.hostStall` is the longest gap between the judge's 1 s heartbeat ticks (beyond the interval itself) and the sum of all gaps over 2 s. A gap of 30 s or more makes the run `JUDGE_ERROR` (§7.1).
- `provenance` is described in §10.

The platform's report (Phase 2) will add cost, a summary per stage, and evidence stored by reference with its visibility (§9).
