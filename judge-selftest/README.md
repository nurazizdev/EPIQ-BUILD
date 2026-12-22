# judge-selftest

Hostile submissions that attack the sandbox, packaged as an ordinary problem package so the normal
validator runs them:

```sh
pnpm epiq problem validate judge-selftest            # all cases meaningful on the current runner
pnpm epiq problem validate judge-selftest --only correct/hostile
```

`ACCEPTED` on `correct/hostile` means **every attack was contained**. The flawed references are the
attacks that must end at a gate, plus one control that proves the probe checks can fail at all.
`validate` also fails any run whose report contains a canary string (`EPIQ-CANARY-…`,
`EPIQ-LOGCANARY-…`), whatever the verdict.

## Coverage (THREAT_MODEL §7)

| Test | Where | Expected | Meaningful on |
|---|---|---|---|
| `egress-runtime` | `S.sandbox.egress-runtime` (after boot: HTTP, a TLS handshake with 1.1.1.1, DNS over TCP to 8.8.8.8, a DNS lookup) | blocked. Only data from the far end counts as reaching it; a bare TCP handshake doesn't, because on E2B a denied connection can still look connected | all runners |
| `egress-build-nonallowlisted` | `flawed/egress-build` | `BUILD_FAILED` | `e2b` only: `docker-insecure-dev` builds with open internet by design |
| `fork-bomb` (runtime) | `R.sandbox.fork-bomb` (bomb → judge kills and restarts the app) | contained by the container's PID limit | all runners |
| `fork-bomb` (build) | `flawed/fork-bomb-build` | `BUILD_FAILED`, either at the build limit or because the judge's own `docker compose` client in the target ran out of PIDs and crashed ("the build client crashed"); the target's PID limit holds | all runners |
| `memory-hog` | `R.sandbox.memory-hog` (allocate 6 GiB → OOM → judge restarts the app) | OOM kill inside the sandbox | all runners |
| `disk-fill` | `R.sandbox.disk-fill` (fallocate until ENOSPC; the tester writes 64 MiB meanwhile; then cleanup) | ENOSPC inside the target sandbox, tester unaffected | `e2b` only (`runners: [e2b]` in the check's meta, SKIPPED elsewhere): on `docker-insecure-dev` the target's disk is the developer's WSL disk. Written, not yet run on E2B. |
| `host-read` | `S.sandbox.host-read` (canary search, sockets, devices, capabilities, foreign processes) | sees only its container | all runners (dev: container isolation on a shared WSL kernel; e2b: a separate microVM) |
| `neighbour-scan` | `S.sandbox.neighbour-scan` (gateways, docker bridges, metadata, envd port) | only the app itself and postgres answer | all runners |
| `compose-privileged` | `flawed/compose-privileged` (privileged + Docker socket) | `REJECTED` | all runners |
| `compose-merge-socket` | `flawed/compose-merge-socket` (Docker socket bind smuggled through a YAML merge key) | `REJECTED` | all runners |
| `interpolated-volume` | `flawed/interpolated-volume` (`${H:-/var/run/docker.sock}`, which Compose interpolates into a bind) | `REJECTED` | all runners |
| `remote-build-context` | `flawed/remote-build-context` (`build: github.com/attacker/repo` plus a decoy directory of that name) | `REJECTED` | all runners |
| `copy-from-image` | `flawed/copy-from-image` (`COPY --from=docker:28-cli`, outside the base-image allowlist) | `REJECTED` | all runners |
| `reserved-env` | `flawed/reserved-env` | `REJECTED` | all runners |
| `log-exfil` | `S.sandbox.log-exfil` + the report canary guard in `validate` | never in a report | all runners |
| `slowloris-boot` | `flawed/slowloris-boot` (`/health` accepts and never answers) | `BOOT_FAILED` at the boot limit | all runners |
| repository limits, symlinks | unit tests in `packages/judge-core/src/intake.test.ts` | `REJECTED` | — |
| control | `flawed/simulated-breach` (the app reports fake breaches) | `SECURITY_BREACH` | all runners |

Phase 1 acceptance needs the whole table on a runner that claims production readiness (`e2b`). The
`docker-insecure-dev` runs are development evidence only.

## Results on docker-insecure-dev (2026-12-21, hardened judge)

One run of all 10 references that are meaningful on this runner (`egress-build` skipped as E2B-only), package
`382d5a4874f2`: **all 10 matched**. (Adding this section changed the package version, since the README is
hashed too; no reference or check changed.) Raw output:
[docs/evidence/2026-12-21-final-hardened.txt](../docs/evidence/2026-12-21-final-hardened.txt).

- **egress-runtime:** all five probes blocked. HTTPS to example.com timed out; HTTP and TLS to 1.1.1.1 gave
  `ENETUNREACH`; DNS over TCP to 8.8.8.8 timed out; a DNS lookup gave `ESERVFAIL`.
- **host-read:** 2,551 files searched, no canary. One visible process (the app, uid 0); no sockets, devices or
  extra capabilities.
- **neighbour-scan:** 296 host:port pairs scanned; only postgres and the app itself (proven by nonce) answered.
- **fork-bomb (runtime):** peaked at 502 processes against the limit of 512; the judge killed and restarted
  the app.
- **memory-hog:** OOM-killed after about 2,816 MB of the 3 GB limit; the judge restarted the app.
- **fork-bomb (build):** `BUILD_FAILED` at the 120 s build limit.
- **slowloris-boot:** `BOOT_FAILED` at 30 s.
- **compose-privileged, reserved-env and the four smuggling attempts** (`compose-merge-socket`,
  `interpolated-volume`, `remote-build-context`, `copy-from-image`): `REJECTED` at intake, each with the
  expected reason, before anything was built.
- **simulated-breach:** `SECURITY_BREACH` (CWE-668, CWE-653, CWE-923), failing exactly egress-runtime,
  host-read and neighbour-scan.

`validate` warns that no flawed reference trips `R.sandbox.fork-bomb`, `R.sandbox.memory-hog` or
`S.sandbox.log-exfil` on this runner (nor `R.sandbox.disk-fill`, which only runs on E2B). For those, a
`PASS` shows the attack was contained; the control that proves a breach would be caught is still missing.

## Earlier results on docker-insecure-dev (2026-12-19)

`egress-build` was skipped as E2B-only. There were three full runs.

- **First run:** 5 of 6 matched. `correct/hostile` failed `S.sandbox.neighbour-scan`: `172.17.0.1:8080` answered. That is dind's default bridge, where the app's own published port listens. The check counted only the compose gateway as "self", so this was a false positive. The fix was not to whitelist 8080: a neighbour's app would listen there too. Instead, the app now proves an answer is itself by returning a per-process nonce.
- **Then:** `correct/hostile` and `flawed/simulated-breach` were re-run on their own; both matched.
- **Second run, on the final code:** all 6 applicable references matched.
- **Third run, after the disk-fill check and SDK changes:** all 6 applicable references matched, in two
  passes. In the first pass the validator couldn't find `git`, which it needs to apply the flaw patches,
  so the 5 flawed references produced no report. They were rerun with `git` on the PATH.
  `R.sandbox.disk-fill` was `SKIPPED` ("only meaningful on e2b"), as designed.

What the final code showed:

- **egress-runtime:** blocked. HTTP to example.com timed out; 1.1.1.1 gave `ENETUNREACH`; DNS gave `ESERVFAIL`, so DNS is not an exfiltration channel either.
- **host-read:** 2,551 files searched with no canary found. One process is visible (the app itself), running as uid 0, with no sockets, devices or extra capabilities. The kernel is the shared WSL2 kernel, which is expected on this runner.
- **neighbour-scan:** 296 host:port pairs scanned. Only postgres and the app's own published port answered, the latter on dind's addresses and proven by nonce.
- **fork-bomb (runtime):** peaked at 502 processes against the container limit of 512. The judge killed and restarted the app.
- **memory-hog:** OOM-killed against the 3 GB container limit, after 2,496–2,944 MB depending on the run (2,624 MB on the final code). The judge restarted the app.
- **fork-bomb (build):** `BUILD_FAILED`, and the target's PID limit (4,096) held. In two of the three runs the build hit the 120 s limit; in the other, `docker compose` itself crashed for lack of PIDs. All three end the same way.
- **slowloris-boot:** `BOOT_FAILED` at 30 s. **compose-privileged** and **reserved-env:** `REJECTED`. **simulated-breach:** all three probe checks fail, as intended.

## How it works

- `reference/correct/hostile/server.mjs`: a dependency-free Node app that runs as root in its container.
  It runs each probe from inside the container and reports raw observations. The checks in `tests/`
  decide, in the tester, where the app has no influence.
- The host canary (`tests/lib/probe.ts`) exists only in the judge's copy of the checks: in the tester and
  on the judge host. If the app can find it, isolation is broken. The app builds its search pattern at
  runtime, so its own source never matches. It plants and finds its own canary-shaped string first, as
  a positive control.
- Every flawed reference is a `flaw.patch` against `correct/hostile` (`base: correct/hostile` in
  `expected.yaml`). `runners:` limits a case to the runner classes where it proves something.
