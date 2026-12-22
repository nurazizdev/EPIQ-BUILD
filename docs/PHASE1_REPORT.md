# Phase 1 stop point: the judge vertical slice

Status as of 2026-12-21. Phase 1 builds a CLI judge, a seed problem and a sandbox.

- **The whole slice works end to end on the development runner** (`docker-insecure-dev`: Docker in WSL2 on
  the founder's laptop), and every acceptance check that can run there passes on the final code.
- **The production runner (E2B) is written but has never run.** It needs `E2B_API_KEY` in `.env`. Until it
  runs, the sandbox smoke tests and the cost per run are proven only on the dev runner, which is not a
  security boundary. Expect the first E2B runs to need fixes: the spike exists to find them.
- **An independent review on 2026-12-20 found 51 defects in the judge**, one of them critical: a YAML trick
  that slipped a mount of the Docker socket past the Compose Profile validator. 44 are fixed in code and 4 partly.
  3 are documented, not fixed: scoring rules for pretest and change-request rounds (contest features that
  arrive in Phase 2), and the unenforced `asvs` field. The package was validated again on the final code
  (§3.1, §4).

## 1. What was built

| Brief item | Where | State |
|---|---|---|
| Package format and validator | [PROBLEM_PACKAGE_SPEC.md](PROBLEM_PACKAGE_SPEC.md), `epiq problem lint / validate / calibrate` | Done for Phase 1. Three validation rules are still manual (§6 of the spec). |
| Seed problem with a correct reference and ≥ 4 flawed ones | `problems/team-wallet`: 25 checks, 2 correct references (TypeScript, Python), 19 flawed | Done |
| Sandboxed runner, pluggable backend | `packages/runner`: `docker-insecure-dev` (works), `e2b` (written, never run) | Dev runner only |
| Stages 0–5 | Intake, build, network lock, boot, 3a contract, 3b functional, 4 security (exploit suite), 5a performance, 5b reliability | Done, except stage 4's generic DAST (§6) |
| JSON and human-readable reports | `epiq judge … [--json]`; every report saved in `.epiq/runs/` | Done |

The sandbox smoke tests are a problem package of their own: `judge-selftest/`, a hostile submission that
attacks the judge from inside. `ACCEPTED` there means every attack was contained.

## 2. Try it

```sh
pnpm epiq judge problems/team-wallet/reference/correct/ts --problem problems/team-wallet
pnpm epiq problem validate problems/team-wallet --only flawed/idor,flawed/race
pnpm epiq problem validate judge-selftest
```

A judge run takes about 100 seconds on the laptop. The terminal report lists all 25 checks with outcome,
severity, CWE, duration and the reason for each failure. The requests and responses that prove a failure are
in the JSON report (`.epiq/runs/<run>.json`, or `--json`), not in the terminal output.

## 3. Acceptance criteria

### 3.1 Every reference gets its expected verdict; correct is ACCEPTED 10/10 with zero flakes

**Final code** (`integration/hardening` at `2fb2e16`, package `633621cb8ad2`, docker-insecure-dev, one run at a
time, laptop on AC power, 2026-12-21):

| Run | Result |
|---|---|
| All 21 team-wallet references, once | **21 of 21** matched |
| `correct/ts` and `correct/python`, 10× each | **20 of 20** `ACCEPTED`, score 100 every time |
| `correct/python` 5× on its own, before the above | **5 of 5** `ACCEPTED` |
| judge-selftest, all 10 references meaningful on this runner | **10 of 10** matched (`flawed/egress-build` skipped: E2B only) |

So the correct references were `ACCEPTED` in 27 of 27 runs on the final code, with no `JUDGE_ERROR` and no
retries. Raw logs and statistics: [evidence/2026-12-21-final-hardened.txt](evidence/2026-12-21-final-hardened.txt).

**Before the review fixes** (commit `b0101a1`), all 21 references × 10: 206 of 210 matched. All four
mismatches were `JUDGE_ERROR`s that happened while the laptop was in Modern Standby (the lid was closed; the
Windows event log shows each standby window). The judge was not wrong, but a sleeping host should be detected,
not survived by luck: the judge now notices when its host was suspended for 30 s or more and says so in the
verdict. Raw numbers: [evidence/2026-12-20-final-10x-pre-hardening.txt](evidence/2026-12-20-final-10x-pre-hardening.txt).

**One unexplained failure.** On the fixed code, before the last follow-ups, `correct/python` once got
`PERFORMANCE_LIMIT_EXCEEDED`: p95 276 ms against a 200 ms limit, while the five runs around it measured
10–12 ms. Its median (2.7 ms) was normal, logins were 5× slower than usual, and 7 arrivals were dropped. That
looks like the whole WSL machine stalling for a second or two, which the judge's own heartbeat (on Windows)
cannot see. No standby, no power event, and none of our own jobs overlapped it.

It did not come back. On the final code `correct/python` passed 16 of 16 times with a load-test p95 of
4.8–6.3 ms, except one run at 13.9 ms, still 14× under the limit (`correct/ts`: 11 of 11, 4.8–6.1 ms). We
did not change the limit or add retries to get there. The most likely cause is a host stall, but **it is not
explained**, and it shows the limitation in §7: on this laptop, a short stall can fail a correct app's load test.

What the flawed references prove (each must produce exactly its verdict and fail exactly its listed checks):

| Verdict | References |
|---|---|
| `SECURITY_BREACH` | `idor`, `history-idor`, `transfer-idor`, `viewer-can-transfer`, `member-can-invite`, `alg-none`, `hardcoded-secret`, `plaintext-passwords`, `sqli-cursor`, `negative-amount`, `initial-balance-from-body` |
| `RELIABILITY_FAILURE` | `race`, `in-memory`, `ignores-idempotency-key`, `no-db-timeouts`, `trusts-body-shape` |
| `WRONG_BEHAVIOR` | `float-money` |
| `CONTRACT_VIOLATION` | `nul-in-strings` |
| `PERFORMANCE_LIMIT_EXCEEDED` | `sync-password-hashing` |

Two of them exist because building the judge exposed something:

- **A bug in our own reference solutions.** The contract fuzzer found that both correct references answered
  `500` to a U+0000 in a username or wallet name. They were fixed, and `nul-in-strings` keeps the old
  behaviour as a detection reference.
- **A blind spot in the judge.** `sync-password-hashing` was first `ACCEPTED`: the load test let 20 users
  each wait for their previous answer, which capped the queue at 20 and hid a 6× throughput collapse. The
  load test now sends requests at a fixed rate (100/s), so an app that can't keep up shows it.

### 3.2 Sandbox smoke tests

| Attack | Check | docker-insecure-dev | E2B |
|---|---|---|---|
| Outbound network at runtime (HTTP, TLS, DNS over UDP and TCP) | `S.sandbox.egress-runtime` | Blocked: HTTPS to example.com timed out, HTTP and TLS to 1.1.1.1 were unreachable, DNS over TCP to 8.8.8.8 timed out, a DNS lookup failed (`ESERVFAIL`) | Not run |
| Fork bomb at runtime | `R.sandbox.fork-bomb` | Contained: peaked at 502 processes against the limit of 512; the judge killed and restarted the app | Not run |
| Fork bomb during the build | `flawed/fork-bomb-build` | `BUILD_FAILED`; the sandbox's PID limit held | Not run |
| Reading host files | `S.sandbox.host-read` | Canary never found in 2,551 files searched; one visible process (the app); no sockets, devices or extra capabilities | Not run |
| Reaching the judge or another submission | `S.sandbox.neighbour-scan` | 296 host:port pairs scanned; only postgres and the app itself answered | Not run |
| Disk fill | `R.sandbox.disk-fill` | **Not testable here** (see below) | Not run |
| Memory exhaustion | `R.sandbox.memory-hog` | OOM-killed after about 2.8 GB of the 3 GB limit; the judge restarted the app | Not run |
| Build-time egress to a host that isn't allowlisted | `flawed/egress-build` | Not meaningful (the dev runner builds with open internet) | Not run |
| Logs leaking into reports | `S.sandbox.log-exfil` + canary guard | Never in a report | Not run |
| Privileged compose, Docker socket, reserved variables | `flawed/compose-privileged`, `flawed/reserved-env` | `REJECTED` | Not run |
| Docker socket smuggled past the validator (YAML merge key, variable interpolation, remote build context, `COPY --from` an image) | `flawed/compose-merge-socket`, `interpolated-volume`, `remote-build-context`, `copy-from-image` | `REJECTED` | Not run |
| `/health` that never answers | `flawed/slowloris-boot` | `BOOT_FAILED` at the boot limit | Not run |

**The probe checks can fail.** `flawed/simulated-breach` fakes a reached outside host, a Docker socket and an
open port 2375, and gets `SECURITY_BREACH` on exactly the egress, host-read and neighbour-scan checks. Fork
bomb, memory hog and log exfiltration have no such control yet (`validate` warns that their detection is
unproven), so for those three a `PASS` shows the attack was contained, not that a breach would be caught.

**Disk fill** only exists as a property on E2B, where every sandbox is a microVM with its own disk. On the dev
runner all containers share the laptop's WSL disk, so the check would fill the machine. It is written and
limited to E2B (`runners: [e2b]`); elsewhere it reports `SKIPPED`.

The dev runner is honest about its limits: containers share one WSL2 kernel, and it builds with open
internet. Its results are development evidence. **The acceptance criteria need the same table on E2B.**

### 3.3 Judge time and cost per run

All validate runs of the final chain (27 correct, 19 flawed), one at a time on the laptop:

| Part | Correct p50 / p95 | Flawed p50 / p95 |
|---|---|---|
| Build (Docker's layer cache warm) | 6.9 s / 7.7 s | 7.0 s / 10.2 s |
| Boot (postgres healthy, then `/health`) | 1.5 s / 1.7 s | 1.2 s / 3.8 s |
| Contract fuzzing (time-boxed at 30 s) | 31.0 s / 31.1 s | 31.1 s / 31.3 s |
| Load test (20 s at 100 requests/s) | 21.6 s / 21.9 s | 21.8 s / 28.6 s |
| **Total wall time** | **99.8 s / 103.3 s** | **97.2 s / 113.0 s** |

The slowest flawed run is `sync-password-hashing` (113 s), whose load test overruns because the app can't
keep up. The judge-selftest hostile app takes 65 s (it has no contract or load test).

| Cost per run | docker-insecure-dev | E2B |
|---|---|---|
| | free (local) | **projected ≈ $0.02**, not measured |

Details: [COST_MODEL.md §2a](COST_MODEL.md).

## 4. What the review found, and what changed

A review of the whole judge on 2026-12-20 produced 73 candidate findings. 15 were wrong or overstated claims
in these docs, all corrected. An independent verifier checked the others against the code: 51 confirmed,
3 rejected, the rest duplicates. Of the 51, 44 are fixed in code. 4 are partly fixed, with what remains
documented in the specs: the run's total time is enforced per batch rather than over the whole run, gate
durations still use the wall clock, the tester image is pinned by version rather than digest, and timeouts
kill inside the sandbox on the dev runner but are untested on E2B. 3 are documented, not fixed (pretest and
change-request scoring, `asvs`). A completeness pass then added gaps the first pass missed, the worst a second
way to smuggle the Docker socket (variable interpolation). The fixes are 61 commits on
`integration/hardening`. By area:

| Area | The problem | Now |
|---|---|---|
| Compose Profile (critical) | YAML merge keys, variable interpolation and remote build contexts could smuggle a bind mount of the Docker socket, or a non-allowlisted image, past the validator. | The validator works from allowlists and rejects anything Compose would resolve itself. Four new self-tests prove it. Compose never reads the submission's `.env`. |
| Blame | Several ways for an app to turn its own failure into a no-fault `JUDGE_ERROR` (huge responses that crashed the harness, an error in one check hiding a proven breach in another), and judge faults charged to the app. | A proven failure always decides. Running out of time is the app's outcome. Judge-side faults are reported as such, and a suspended host invalidates the run. |
| False breaches | Security checks failed an app for refusing an attack with an unexpected status code, and the SQL-injection timing test trusted a single sample. | Security checks decide by what the attack achieved (leaked data, moved money); the timing test needs two out of two confirmations. |
| Database | The app connected as the Postgres superuser and could run programs on the database server. | The app gets an ordinary role; the judge keeps the superuser. Postgres has its own memory and process limits. |
| Limits | Unbounded response bodies, logs and evidence; command timeouts that abandoned processes instead of killing them. | Everything the judge reads or stores is capped, and timeouts kill inside the sandbox. |
| Validator | `validate` could report success after judging nothing, accept a gate verdict for the wrong reason, and count a judge error as detection. | All three are errors now, gate verdicts must match their reason, and a stale calibration fails validation. |
| Terminal | Text from the submission went to the operator's terminal unescaped. | Control characters are escaped. |

Specs, threat model and statement were updated to match; the threat model now gives every mitigation a
status (implemented, not yet exercised on E2B, partial, planned).

## 5. Written but never run on E2B

All of this is code-complete and unit-tested, but none of it has met real E2B sandboxes:

- `E2BRunner`: target and tester sandboxes, the build allowlist, the network lock, the traffic token, file
  upload, cleanup;
- the two E2B templates (`epiq e2b templates`), including k6 (checked by SHA-256) and pinned Schemathesis;
- `spikes/e2b`, which measures cold start, the build through the allowlist, the network lock and
  tester-to-target latency;
- `R.sandbox.disk-fill` and `flawed/egress-build`, which only prove something on E2B.

**To finish Phase 1:**

1. Put `E2B_API_KEY=…` in `.env` (gitignored; never in chat).
2. Run the spike (`spikes/e2b`) and fix what it finds.
3. Build the templates and calibrate on `e2b`.
4. Validate team-wallet and judge-selftest with `--runner e2b`.
5. Replace the projected cost with measured cost.

## 6. Deliberately deferred

The roadmap's Phase 1 table was more ambitious than the founding brief. Where they differ, the brief wins
([ROADMAP.md](ROADMAP.md), "Scope changes made during Phase 1"):

| Item | Why |
|---|---|
| Stage 4 generic DAST (ZAP, Nuclei), header, cookie and CORS checks | The problem-specific exploit suite already proves the breaches that matter for Team Wallet. Generic scanners add noise that needs its own validation. Phase 2. |
| Stage 6 static and quality (gitleaks, OSV-Scanner, Opengrep), contestants' own tests | Not part of stages 0–5. Every submission currently gets the 10 quality points, and the statement says so. Phase 2. |
| Change-request round (CR1) and `REGRESSION` | Phase 2 in the brief. The verdict logic exists. |
| Canary sidecar for blind attacks (SSRF, blind XSS) | No Phase 1 check needs it. Phase 2. |
| Uzbek and Russian statements | Phase 2 localisation. |

## 7. Known limitations

- **Contract fuzzing is a sample, not a proof.** Every app gets the same request sequence, but how far it
  gets in 30 s depends on its speed (about 2,100–3,600 requests for the references). A failure deep in the
  sequence can show up in one run and not the next. Every failure it reports is real and comes with a `curl`
  to reproduce it.
- **The performance limit is generous.** The reference's p95 (6.2 ms when calibrated) is so low that the 200 ms
  floor applies. That catches apps that collapse, not apps that are merely slower than they should be. Per-endpoint
  limits are a Phase 2 refinement.
- **Host noise on the laptop.** A stall of the WSL machine shorter than 30 s is invisible to the judge and
  can push a load test over its limit (§3.1). E2B sandboxes have dedicated resources; this needs measuring
  there.
- **A judge run takes about 100 s.** Validating all 21 references 10× on one machine takes about 6 hours.
  Parallel E2B sandboxes fix this in Phase 2.
- **Smaller items**, all documented in the specs: the run's total time budget also counts judge-side setup
  (about 20 s of 1,500 s today); `epiq problem lint` imports a package's check files on the host, so packages
  are trusted code there; the tester image's base images and system packages are pinned by tag, not digest.
