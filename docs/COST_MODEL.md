# Cost Model

> **Status:** Draft v0.1 (Phase 0). These are **estimates**. Phase 1 must replace them with measured numbers; every run already records `cost_json`.
> **Price inputs (Dec 2026, verify before budgeting):**
>
> - **E2B:** $0.000014 per vCPU-second and $0.0000045 per GiB-second, billed only while running. Hobby is free with $100 of one-time credit. Pro is $150/month and raises limits, not rates. ([E2B pricing](https://e2b.dev/pricing))
> - **Hetzner AX42 dedicated server:** about €97–99/month plus a €49 one-time setup fee after the 2026 repricing. ([Hetzner](https://www.hetzner.com/dedicated-rootserver/ax42/))
> - **Claude API**, per million tokens (input / output, cache read):
>   - Opus 5.5: $4 / $20, cache read $0.20
>   - Sonnet 5.5: $2 / $10, cache read $0.10
>   - Haiku 5.5: $0.10 / $0.50
>
>   Cache writes cost about 1.25× input. The Batch API costs 50%.

## 1. Summary

| What | Estimate |
|---|---|
| **One FULL judge run** (E2B) | **≈ $0.07** |
| **One PRETEST run** (E2B) | **≈ $0.03** |
| LLM review per submission (Phase 3; 3 samples, cached) | Haiku ≈ $0.03 · Sonnet ≈ $0.31 ($0.16 batched) · Opus ≈ $0.62 ($0.31 batched) |
| **Cost per *Accepted* submission** (≈4 FULL runs per Accepted + one batched Sonnet review) | **≈ $0.45** |
| 300-person Sprint contest (pretests, system tests, a CR, reviews) | **≈ $90–110**, or about **$0.35 per participant** |
| Phase 1 total sandbox spend | **< $100**, covered by E2B's free credit |

**Three conclusions:**

1. Sandbox compute is cheap per run. A judge run costs roughly a thousand times more than a C++ run on RoboContest, but it's still cents.
2. **LLM review is the expensive part.** A Sonnet review costs about 4× a full sandbox run. It must run only on submissions that pass the gates, and use batching and caching.
3. **E2B makes sense until roughly 15–20k runs per month.** Beyond that, self-hosted Firecracker on bare metal is roughly 2–3× cheaper per run, but it needs real engineering and operations time.

## 2. Per-run breakdown (E2B, defaults from JUDGE_SPEC)

Sandbox sizes: target and tester are 2 vCPU / 4 GiB, which costs **$0.000046/s**. The static sandbox is 1 vCPU / 1 GiB, which costs **$0.0000185/s**.

| Stage | Sandbox | FULL (s) | FULL ($) | PRETEST (s) | PRETEST ($) |
|---|---|---|---|---|---|
| Build | target | 240 | 0.0110 | 240 | 0.0110 |
| Boot | target | 30 | 0.0014 | 30 | 0.0014 |
| Contract + functional | target + tester | 150 | 0.0138 | 90 | 0.0083 |
| Security (exploits + DAST) | target + tester | 240 | 0.0221 | 30 | 0.0028 |
| Performance | target + tester | 90 | 0.0083 | — | — |
| Reliability | target + tester | 90 | 0.0083 | — | — |
| Static and quality | static | 120 | 0.0022 | 40 | 0.0007 |
| **Total** | | **~16 min wall** | **≈ $0.067** | **~6 min wall** | **≈ $0.024** |

**Builds dominate pretest cost.** Two optimisations for Phase 2:

- Reuse built images when the commit SHA hasn't changed.
- Share Docker layer caches through our registry.

Together these could roughly halve pretest cost.

### 2a. Measured in Phase 1 (docker-insecure-dev), 2026-12-19 to 2026-12-21

Team Wallet, FULL mode, the 23-check package (before stages 3a and 5a). Source: all 295 runs of that package saved under `.epiq/runs/` with every gate passed and no `JUDGE_ERROR`, some of them run two at a time on one WSL2 machine (10 GB). Earlier development runs with 6 or 9 checks are excluded.

| Phase | p50 | p95 | max |
|---|---|---|---|
| Build (`npm ci` inside `docker build`; base images from the local registry mirror) | 8.4 s | 11.5 s | 16.6 s |
| Boot (postgres healthy, then the app's `/health`) | 5.0 s | 7.6 s | 10.4 s |
| All checks (functional, security, reliability; sum of check durations) | 21.0 s | 26.2 s | 30.0 s |
| **Total wall time**, including sandbox creation, upload and network lock | **45.7 s** | **53.7 s** | **60.5 s** |

**With stages 3a and 5a (25 checks), 2026-12-19, late.** Contract fuzzing is time-boxed at 30 s, and the k6 load test runs 20 s at 100 requests/s plus setup. Measured on the same machine, one run at a time, correct references:

| Part | Typical |
|---|---|
| `C.contract.openapi` | 31 s |
| `P.load.mixed` | 23 s (flawed apps that can't keep up: 34 s) |
| All checks | 71–83 s |
| **Total wall time** | **94–128 s** (flawed references 92–153 s) |

**Final hardened judge, 2026-12-21** (the numbers to use). All 46 validate runs of the final chain, one at a time, laptop on AC power. Source: [evidence/2026-12-21-final-hardened.txt](evidence/2026-12-21-final-hardened.txt).

| Part | Correct (27 runs) p50 / p95 | Flawed (19 runs) p50 / p95 |
|---|---|---|
| Build (Docker's layer cache warm) | 6.9 s / 7.7 s | 7.0 s / 10.2 s |
| Boot | 1.5 s / 1.7 s | 1.2 s / 3.8 s |
| `C.contract.openapi` | 31.0 s / 31.1 s | 31.1 s / 31.3 s |
| `P.load.mixed` | 21.6 s / 21.9 s | 21.8 s / 28.6 s |
| **Total wall time** | **99.8 s / 103.3 s** (max 105.1 s) | **97.2 s / 113.0 s** |

On battery the same runs take 120–143 s, and the laptop's lid must stay open: Modern Standby suspends WSL, and the judge then reports `JUDGE_ERROR` rather than a verdict.

At one run at a time, a 21-reference package takes about 35 minutes per validation round. A 10× validation is about 6 hours, an argument for parallel E2B sandboxes in Phase 2.

**E2B projection (not yet measured).** Assume both sandboxes live about 2.5 minutes **for the 23-check judge, or about 3.5 minutes with stages 3a and 5a (≈ $0.02 per run)**. That allows for cold sandbox starts and pulls through the build allowlist instead of a local mirror. Two sandboxes at 2 vCPU / 4 GiB then cost **about $0.014 per run**. The §2 table assumes ~$0.067 because it includes DAST and static analysis, which Phase 1 doesn't run yet. The E2B spike (`spikes/e2b`) measures the real cold-start and build times; this section gets replaced with measured E2B numbers once it runs.

## 3. LLM review (Phase 3)

Assumptions: about 60k input tokens of repo code plus rubric, and about 5k output tokens including thinking. Three samples per submission. The first sample writes the cache and the next two read from it.

| Model | First sample | Each of samples 2–3 | **Per submission** | Batched (50%) |
|---|---|---|---|---|
| Haiku 5.5 | $0.009 | $0.009 | **$0.026** | $0.013 |
| Sonnet 5.5 | $0.20 | $0.056 | **$0.31** | $0.16 |
| Opus 5.5 | $0.40 | $0.112 | **$0.62** | $0.31 |

**Recommendation for the Phase 3 experiment:** run reviews only on gate-passing **final** submissions, through the **Batch API** after the contest (latency doesn't matter there). Compare Haiku and Sonnet against human ratings before committing to either.

## 4. Scenarios

| Scenario | Volume | Monthly or per-event cost |
|---|---|---|
| **A. Phase 1 development** | ~1,500 runs (validation is about 27 runs per package; plus development iteration) | ~$100, **covered by the free credit** |
| **B. 300-person Sprint contest** | 1,800 pretests ($43) + 300 system tests ($20) + 300 CR runs ($20) + ~100 batched Sonnet reviews ($16) | **≈ $100 per contest** |
| **C. Practice archive, 2,000 monthly active users** | 30,000 FULL-equivalent runs/month | E2B ≈ $2,000/month vs **~€700–800/month self-hosted** (7–8 AX42 at 50% utilisation) plus operations |
| **D. Fixed platform costs (Phase 2)** | E2B Pro, app hosting, managed Postgres, object storage | ≈ $250–400/month |

## 5. Self-hosting break-even (Phase 3 decision)

- **AX42 capacity.** Assume about 8 cores / 16 threads; **the core count is unverified, so check Hetzner's page**. A run needs about 5 vCPU **without CPU overcommit**, because load tests have to be fair. That leaves room for about 3 concurrent runs of ~16 min each, or ~11 runs/hour. At 50% utilisation that's ~4,000 runs/month, or about **€0.025 per run**.
- **On compute alone**, one box pays for itself at ~1,600 runs/month.
- **But self-hosting carries engineering and operations costs:**
  - a custom guest kernel with Docker support
  - tap networking and egress control
  - snapshotting, monitoring, patching.

  Estimate **3–6 engineer-weeks** up front plus ongoing on-call. **Trigger:** E2B spend above about **$1,000–1,500/month**, or a need for hypervisor-level crash tests (THREAT_MODEL §5).

## 6. Controls (built in from Phase 2)

| Control | Default |
|---|---|
| Quota, free tier | 30 PRETEST + 5 FULL per user per day; at most 1 run in flight per user |
| Contest rate limit | 1 pretest per user every 2 minutes; system tests only on each contestant's final submission |
| Cheap work first | Gates fail fast; LLM review only after the gates pass |
| Build reuse | Cache by commit SHA |
| Budget alarms | Daily spend alerts at 50% / 80% / 100% of budget; automatic pause of practice FULL runs at 100% |
| Fair queueing | Per-user round-robin so nobody can flood the queue at the end of a contest |

## 7. Unknowns to measure in Phase 1

- Real build times for typical AI-generated Node and Python apps.
- ZAP and Nuclei durations within the time budget.
- E2B cold-start times for the custom templates (Docker-enabled target, Playwright tester).
- E2B concurrency limits per plan versus contest peaks.
- Performance variance between runs, which sets how relative SLOs behave.
