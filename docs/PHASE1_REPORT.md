# Phase 1 stop point: the judge vertical slice

Status as of 2026-12-20. Phase 1 builds a CLI judge, a seed problem and a sandbox. The whole slice works end
to end on the development runner (`docker-insecure-dev`, Docker in WSL2 on the founder's laptop). The
production runner (E2B) is written but **has never run**, because it needs `E2B_API_KEY` in `.env`. That
one file is the only blocker left for the acceptance criteria.

## 1. What was built

| Brief item | Where | State |
|---|---|---|
| Package format and validator | [PROBLEM_PACKAGE_SPEC.md](PROBLEM_PACKAGE_SPEC.md), `epiq problem lint / validate / calibrate` | Done |
| Seed problem with a correct reference and ≥ 4 flawed ones | `problems/team-wallet`: 25 checks, 2 correct references (TypeScript, Python), 19 flawed | Done |
| Sandboxed runner, pluggable backend | `packages/runner`: `docker-insecure-dev` (works), `e2b` (written, never run) | Dev only |
| Stages 0–5 | Intake, build, network lock, boot, 3a contract, 3b functional, 4 security (exploit suite), 5a performance, 5b reliability | Done, except stage 4's generic DAST (§5) |
| JSON and human-readable reports | `epiq judge … [--json]`; reports in `.epiq/runs/` | Done |

The sandbox smoke tests are a problem package of their own: `judge-selftest/`, a hostile submission that
attacks the judge from inside. `ACCEPTED` there means every attack was contained.

## 2. Try it

```sh
pnpm epiq judge problems/team-wallet/reference/correct/ts --problem problems/team-wallet
pnpm epiq problem validate problems/team-wallet --only flawed/idor,flawed/race
pnpm epiq problem validate judge-selftest
```

Each judge run takes about 2 minutes on the laptop. The report lists all 25 checks with outcome, severity,
CWE and duration. Failures include the requests that prove them.

## 3. Acceptance criteria

### 3.1 Every reference gets its expected verdict; correct is ACCEPTED 10/10 with zero flakes

**Final run, frozen code (commit `b0101a1`), one run at a time:** in progress. Round 1 of 10 is complete:
21 of 21 references got their expected verdict. *(Updated when the run ends.)*

Earlier evidence, on the 23-check package before stages 3a and 5a: 19 references × 10 gave 188 of 190
matching. Both mismatches were `JUDGE_ERROR`s caused by the laptop entering Modern Standby for 25 minutes
mid-run (confirmed in the Windows event log). A sleeping host is exactly the case `JUDGE_ERROR` exists for,
and it is never counted against a contestant. Long runs now hold a keep-awake request.

What the flawed references prove (each must produce exactly its verdict and fail exactly its listed checks):

| Verdict | References |
|---|---|
| `SECURITY_BREACH` | `idor`, `history-idor`, `transfer-idor`, `viewer-can-transfer`, `member-can-invite`, `alg-none`, `hardcoded-secret`, `plaintext-passwords`, `sqli-cursor`, `negative-amount`, `initial-balance-from-body` |
| `RELIABILITY_FAILURE` | `race`, `in-memory`, `ignores-idempotency-key`, `no-db-timeouts`, `trusts-body-shape` |
| `WRONG_BEHAVIOR` | `float-money` |
| `CONTRACT_VIOLATION` | `nul-in-strings` |
| `PERFORMANCE_LIMIT_EXCEEDED` | `sync-password-hashing` |

Two of these come from bugs the judge found in its own reference solutions while being built:

- The contract fuzzer found that both correct references answered `500` to a U+0000 in a username or
  wallet name. They were fixed, and `nul-in-strings` keeps the old behaviour as a detection reference.
- `sync-password-hashing` was first `ACCEPTED`. The load test let 20 users each wait for their previous
  answer, which capped the queue at 20 and hid a 6× throughput collapse. The load test now sends requests
  at a fixed rate (100/s), so an app that can't keep up shows it.

### 3.2 Sandbox smoke tests

| Attack | Check | docker-insecure-dev | E2B |
|---|---|---|---|
| Outbound network at runtime (HTTP, raw TCP, DNS) | `S.sandbox.egress-runtime` | Blocked | Not run |
| Fork bomb at runtime | `R.sandbox.fork-bomb` | Contained by the PID limit (peak 502 of 512); the judge killed and restarted the app | Not run |
| Fork bomb during the build | `flawed/fork-bomb-build` | `BUILD_FAILED`; the sandbox's PID limit held | Not run |
| Reading host files | `S.sandbox.host-read` | Canary never found (2,551 files searched); no sockets, devices or extra capabilities | Not run |
| Reaching the judge or another submission | `S.sandbox.neighbour-scan` | 296 host:port pairs scanned; only postgres and the app itself answered | Not run |
| Disk fill | `R.sandbox.disk-fill` | **Not testable here** (see below) | Not run |
| Memory exhaustion | `R.sandbox.memory-hog` | OOM-killed at about 2.9 GB of 3 GB; the judge restarted the app | Not run |
| Build-time egress to a non-allowlisted host | `flawed/egress-build` | Not meaningful (the dev runner builds with open internet) | Not run |
| Logs leaking into reports | `S.sandbox.log-exfil` + canary guard | Never in a report | Not run |
| Privileged compose, Docker socket, reserved variables | `flawed/compose-privileged`, `flawed/reserved-env` | `REJECTED` | Not run |
| `/health` that never answers | `flawed/slowloris-boot` | `BOOT_FAILED` at the boot limit | Not run |

**Disk fill** only exists as a property on E2B, where every sandbox is a microVM with its own disk. On the
dev runner, all containers share the laptop's WSL disk (948 GB free), so the check would fill the
machine. The check is written and limited to E2B (`runners: [e2b]`); elsewhere it reports `SKIPPED`.

The dev runner is honest about its limits: containers share one WSL2 kernel, and it builds with open
internet. Its results are development evidence. **The acceptance criteria need the same table on E2B.**

### 3.3 Judge time and cost per run

| | docker-insecure-dev (measured) | E2B |
|---|---|---|
| Build | 7–15 s | not measured |
| Boot | 4–12 s | not measured |
| Contract fuzzing | 31 s | not measured |
| Load test | 23 s | not measured |
| **Total per run** | **94–128 s** for correct references (up to 153 s for apps that collapse under load) | not measured |
| Cost per run | free (local) | **projected ≈ $0.02**, not measured |

Details: [COST_MODEL.md §2a](COST_MODEL.md).

## 4. Written but never run on E2B

All of this is code-complete and typechecked, but none of it has met real E2B sandboxes:

- `E2BRunner`: target and tester sandboxes, the build allowlist, the network lock, the traffic token,
  file upload, metadata-based cleanup
- the two E2B templates (`epiq e2b templates`), including k6 and Schemathesis in the tester
- `spikes/e2b`: measures cold start, build through the allowlist, the network lock and tester→target
  latency
- `R.sandbox.disk-fill` and `flawed/egress-build`, which only prove something on E2B.

**To finish Phase 1:**

1. Put `E2B_API_KEY=…` in `.env` (gitignored; never in chat).
2. Run the spike (`spikes/e2b`) and fix what it finds.
3. Build the templates and calibrate on `e2b`.
4. Validate team-wallet and judge-selftest with `--runner e2b`.
5. Replace the projected cost with measured cost.

## 5. Deliberately deferred

| Item | Why |
|---|---|
| Stage 4 generic DAST (ZAP API scan, Nuclei templates), header/cookie/CORS checks | The problem-specific exploit suite already proves the breaches that matter for Team Wallet. Generic scanners add noise that needs its own validation. Phase 2. |
| Stage 6 static and quality (gitleaks, OSV-Scanner, Opengrep) | Not part of stages 0–5. The quality bucket currently awards full points. Phase 2. |
| Change-request round (CR1) and `REGRESSION` | Phase 2 in the roadmap. The verdict logic exists. |
| Uzbek and Russian statements | Phase 2 localisation. |

## 6. Known limitations

- **Contract fuzzing is a sample, not a proof.** It sends the same deterministic sequence to every app for
  30 s (1,700–3,200 requests per run on the laptop, depending on the app's speed). Every failure it reports is real and comes with a
  `curl` to reproduce it.
- **The performance SLO is generous.** The reference's p95 (13 ms) is so low that the 200 ms floor
  applies. That catches apps that collapse, not apps that are merely slower than they should be.
  Per-endpoint SLOs are a Phase 2 refinement.
- **A judge run takes about 2 minutes.** Validating a package 10 times on one machine takes about
  7 hours. Parallel E2B sandboxes fix this in Phase 2.
