# Threat Model

> **Status:** Draft v0.1 (Phase 0). Review it before building the runner (Phase 1), and update it whenever a trust boundary moves.
> **Premise:** EPIQ BUILD runs hostile code **by design**. Every submission is presumed malicious, and so is every response a submission sends back.

## 1. What we protect (assets)

| Asset | Why it matters | Worst case |
|---|---|---|
| **Hidden tests and exploits** | They are the contest's integrity and our core IP | Leaked during a contest → the contest is void and trust is gone |
| **Verdict and rating integrity** | It's what recruiters will pay for | Faked Accepted results or rating manipulation |
| **User data** (emails, OAuth identities, later ID verification) | Legal and reputational | Breach. *We judge others on security, so a breach is existential.* |
| **Contestants' source code during a contest** | Fairness: copying between contestants | Another contestant reads a rival's code |
| **Platform secrets** (OAuth keys, signing keys, runner API keys, LLM keys) | They unlock everything else | Full compromise or a large bill |
| **Compute and IP reputation** | Cost; our IPs on abuse lists | Crypto-mining, DDoS launched from our sandboxes |
| **Unreleased problem packages** | Contest integrity | Leaked before the contest |
| **The operator's terminal** (CLI output) | Check messages, gate messages, build output and app logs are submission-controlled text printed there | Escape sequences hide or rewrite the verdict line, retitle the window or write the clipboard |

## 2. Who attacks (actors)

| Actor | Capability | Typical goal |
|---|---|---|
| **Malicious contestant** (the main threat) | Full control of the code that runs in the target sandbox, including the build steps | Escape the sandbox, read hidden tests, fake their own results, mine crypto, attack others |
| **Break-it hacker** (Phase 3) | Authorised to attack replicas | Attack the platform or other contestants instead |
| **Anonymous internet attacker** | Our public web and API surface | Account takeover, data theft, denial of service |
| **Rating manipulator** | Multiple accounts | Inflate their own rating, deflate others' |
| **Malicious or careless problem setter** | Uploads packages that contain code (checkers) | Low likelihood. Backdoor the tester, leak tests. |
| **Compromised dependency** | Code running inside our platform or tester image | Supply-chain compromise |
| **LLM provider exposure** (Phase 3) | Receives contestants' code for review | Privacy and IP concerns; must be disclosed in the terms |

## 3. Trust boundaries

```mermaid
flowchart TB
  subgraph Internet
    U[Users / browsers]
  end
  subgraph Platform["Platform zone (trusted)"]
    W[Web + API<br/>modular monolith]
    DB[(Postgres)]
    OS[(Object storage)]
    Q[Job queue]
  end
  subgraph Judge["Judge zone (no DB access)"]
    JW[Judge worker<br/>orchestrator]
  end
  subgraph Runner["Runner (microVM provider)"]
    T[Target sandbox<br/>HOSTILE]
    TS[Tester sandbox<br/>trusted code, hostile input]
    SS[Static sandbox<br/>hostile input, no secrets]
    C[Canary sidecar, Phase 2<br/>on target's compose network]
  end
  REG[Build allowlist<br/>registries and package mirrors]
  U -->|HTTPS| W
  W --> DB
  W --> OS
  W --> Q
  JW -->|pull job, signed result callback| W
  JW -->|presigned URLs| OS
  JW -->|runner API + control channel| T
  JW -->|file API: hidden tests in, results out| TS
  JW --> SS
  TS -->|target port URL only<br/>exact-host egress allowlist| T
  T -->|build phase only| REG
  T -->|logged, append-only| C
```

**Boundaries, in order of risk:**

1. **Target sandbox ↔ everything.** This is the main boundary.
2. **Target → tester.** Hostile HTTP responses are parsed by Chromium, ZAP, Schemathesis and k6.
3. **Submission source → static sandbox.** Hostile files are parsed by the scanners.
4. **Judge worker → platform.** The worker could be compromised through the runner.
5. **Internet → platform**, the usual web attack surface.

## 4. Key design decisions this model drives

1. **MicroVM isolation for every hostile workload.** Plain containers on a shared kernel are never enough in production. The runner is an interface with three backends: `e2b` (Firecracker, managed), `firecracker` (self-hosted, later) and `docker-insecure-dev` (local only). See [ADR-0005](adr/0005-runner-abstraction-e2b-first.md).
2. **Hidden tests never enter the target sandbox.** They live only in the tester sandbox.
3. **No runtime egress from the target.** During the build, egress is allowed only to the registry allowlist (on E2B, an exact-hostname egress filter; `docker-insecure-dev` builds with open internet). Before boot it switches to deny-all, and every run verifies that with a probe.
4. **Judge workers are not trusted by the platform.** They pull a job using a token scoped to that job, download inputs through presigned URLs, and post results to a signed callback. They have **no database credentials** and no platform secrets.
5. **The runner sees no platform secrets.** The per-run `APP_SECRET` is random and worthless outside that run.
6. **During contests, contestants see no runtime logs or raw evidence from hidden stages** (JUDGE_SPEC §9), because the app sees every test input.

## 5. The control channel problem (and our answer)

Reliability and white-box checks need actions **inside** the target: `kill -9` the app, pause the database, read the database to find plaintext passwords. Whoever performs those actions must not be controllable by the contestant.

| Approach | How | Trust | When |
|---|---|---|---|
| **A. Runner control channel** (MVP) | The worker runs fixed commands (`docker compose kill`, `start`, `pause`, `unpause`, `exec epiq-postgres pg_dump …`) through the runner's own in-VM agent (E2B's `envd`). The contestant's containers are unprivileged and can't reach it. | Sound **unless the contestant escapes their container to VM root**. Even then, they could only fake **their own** results inside a VM that is destroyed afterwards. | Phase 1–2 |
| **B. Hypervisor-level actions** | A crash means **killing the VM from outside** and rebooting from its persisted disk, a true power cut. DB pause means pausing a separate **services VM** through the Firecracker API. | Fully outside the guest. Nothing inside the VM is trusted. | Phase 3+ with self-hosted Firecracker |

**Defence in depth for approach A:**

- The Compose Profile forbids privileged mode, capabilities, devices and host mounts (JUDGE_SPEC §3.1). It also rejects YAML merge keys, variable interpolation and long-syntax volumes without a `type`, so a bind mount or the Docker socket cannot be smuggled past it, and Compose never reads the submission's `.env` (the judge passes its own empty `--env-file`). **Implemented.**
- **A host firewall inside the E2B target VM** drops new connections from Docker bridges to the VM itself (where `envd` listens on all interfaces) and container traffic to link-local addresses (the VM's metadata service). **Implemented, not yet exercised.**
- **Effects are checked from outside:** after a "kill", the tester confirms that open connections reset and that `/health` went down and came back up. **Partial:** today the judge only waits for `/health` to come back after a restart.
- Container-escape attempts can be spotted in the runner's audit logs. **Planned.**
- Faking results requires deliberately written cheating code, which is grounds for a ban when found in code review or similarity review.

**Residual risk accepted for the MVP:** a contestant with a working container escape can tamper with their own reliability results. **Severity: medium. Likelihood: low.**

## 6. Threats and mitigations

**Status** is one of:

- **implemented**: in the code and exercised on `docker-insecure-dev`;
- **implemented, not yet exercised**: in the code of the E2B runner, which has never run because there is no API key yet;
- **partial**: some part of the mitigation is missing or planned;
- **planned**, with the phase.

| # | Threat (STRIDE) | Vector | Mitigation | Status |
|---|---|---|---|---|
| T1 | Sandbox escape (E) | Kernel or VMM exploit from the submission | Firecracker microVM per run; ephemeral VMs; no shared filesystems; runner patching policy. The E2B runner creates a fresh microVM for every target and every tester. `docker-insecure-dev` is not a boundary (the target is a privileged `docker:dind` container) and refuses to start with `NODE_ENV=production`. | Partial: E2B microVMs implemented, not yet exercised; patching policy planned (Phase 2) |
| T2 | Hidden-test leak via app logs (I) | The app logs every request it receives | No runtime logs or raw evidence during contests; evidence released after the contest. Phase 1 reports carry no runtime logs (the CLI prints app logs, for local use, only when boot fails), and `validate` fails any report that contains the canary the app was made to log (`S.sandbox.log-exfil`). | Partial: contest visibility rules come with the platform (Phase 2) |
| T3 | Hidden-test leak via a compromised tester (I) | Malicious response exploits Chromium, ZAP or a parser | Tester is a disposable VM. Its egress allowlist contains **only the exact hostname of this run's target**, never a wildcard such as `*.e2b.app` that a contestant's own sandbox could match. Tests go in and results come out via the runner's own API, so no other egress is needed. Anything it could send to the target dies with the VM. On E2B the tester also gets no DNS servers (the target's address is pinned in `/etc/hosts`), and probes confirm that public DNS, DNS over HTTPS and other hosts are unreachable before any test is uploaded. On `docker-insecure-dev` the tester sits on an internal network with only the target. | Implemented, not yet exercised (E2B) |
| T4 | Scanner exploit in the static sandbox (E) | Hostile source code crashes or exploits gitleaks, Opengrep or OSV-Scanner | A separate static sandbox holding no hidden tests and no secrets | Planned (Phase 2, with stage 6) |
| T5 | Abusing build-time network (D/I) | Downloads from untrusted hosts, attacks launched from our IPs | Build allowlist; rate limits; 10-minute build cap. Exfiltration risk is low because the build sees no secrets or tests. On E2B the allowlist is an egress filter over exact hostnames of registries and package mirrors, with no wildcard over a multi-tenant domain. `docker-insecure-dev` builds with open internet. Dockerfiles can pull only allowlisted images: every `FROM`, `COPY`/`ADD --from` and `RUN --mount from=` must name an allowlisted image or an earlier stage, and `# syntax=` frontends, remote `ADD` and `ONBUILD` are rejected. | Partial: build cap and base-image rules implemented; E2B allowlist implemented, not yet exercised; rate limits planned (Phase 2) |
| T6 | Runtime egress (D/I) | Crypto pools, DDoS, phoning home | Deny-all at runtime with a probe on every run; a probe failure aborts the run as `JUDGE_ERROR`. On E2B a probe whose result can't be classified also aborts the run. The self-test `S.sandbox.egress-runtime` counts a destination as reached only on data from the far end (an HTTP answer, a verified TLS handshake with `one.one.one.one`, a DNS answer); a bare TCP handshake doesn't count, because on E2B a denied connection can still look connected. | Partial: implemented on `docker-insecure-dev`; E2B implemented, not yet exercised; alerting planned (Phase 2) |
| T7 | Resource abuse (D) | Fork bombs, disk fill, memory exhaustion, endless loops, huge responses | Per-VM CPU, RAM, disk, PID and wall-time limits; output size caps. **Limits:** contestant services share 3 GiB with 512 PIDs each; Postgres has 512 MiB and 256 PIDs. On `docker-insecure-dev` the target container is also capped in CPU, memory (no swap) and PIDs (4,096). On E2B, build PIDs are not capped below the VM's own limit yet, and the disk limit is the VM's (the `disk-fill` self-test is written, not yet run). **Time:** build, boot, the run total and a 120 s phase cap. Hitting one is the submission's outcome (`FAIL` or `INCONCLUSIVE`), not a no-fault `JUDGE_ERROR`. Every judge command is killed inside the sandbox when its time limit expires, and on `docker-insecure-dev` the tester kills every leftover process after a timeout. A check cut off at its phase cap is cancelled, so its SDK requests stop before the next check runs. External tools stop only if the check passes them `ctx.signal`, which Team Wallet's k6 and Schemathesis wrappers don't yet. **Output:** HTTP bodies the tester reads are capped at 1 MiB, counted after decompression, so gzip bombs are covered. JSON with more than 50,000 arrays and objects is not parsed. Evidence is clipped (400 characters per field, 40 requests, 64 KiB per check), and so are result messages. Command output is captured up to 8 MiB per stream, log excerpts are capped at 64 KiB as well as by line count, and database dumps at 64 MiB. | Partial: implemented on `docker-insecure-dev`; E2B limits implemented, not yet exercised; no PID cap for E2B builds yet |
| T8 | Reaching other runs (I/E) | Network scans for neighbouring sandboxes, or reaching another run's port URL | The provider blocks private ranges (E2B); runtime egress is deny-all, so port URLs are unreachable from targets; verified by a smoke test (`S.sandbox.neighbour-scan`). The canary sidecar for blind attacks is not built; it moves to Phase 2. On `docker-insecure-dev` two things are shared across runs: every target sits on the same infrastructure network until its network lock, and the Docker Hub pull-through mirror is shared by all runs. Its catalog is readable and its cache can be filled, but nothing can be pushed. That is a dev-only cross-run surface; the E2B runner uses no mirror unless one is configured. | Partial: neighbour scan implemented; E2B implemented, not yet exercised; canary planned (Phase 2) |
| T9 | Faking reliability results (T) | Escape to VM root, tamper with kill/pause | §5: effects checked from outside; hypervisor-level checks in Phase 3 | Partial: the judge only waits for `/health` to come back; checks from outside planned; hypervisor-level actions planned (Phase 3) |
| T10 | Rule-breaking compose (E) | `privileged`, socket mounts, host networking, mounts smuggled through YAML | Compose Profile validator at intake (reject; the reason is in the gate message). Every key is checked against an allowlist. YAML merge keys, interpolation (any `$`), explicit tags and directives are rejected, and long-syntax volumes need an explicit `type`, so a bind or socket mount can't be smuggled in. The submission's `.env` can't feed interpolation or set `COMPOSE_*` options: `$` is banned, and every compose command uses the judge's own empty `--env-file`. Self-tests: `compose-privileged`, `compose-merge-socket`, `interpolated-volume`, `remote-build-context`, `copy-from-image`, `reserved-env`. | Implemented |
| T11 | Judge worker compromise (E) | Bug in the orchestrator triggered by sandbox output | Workers have no DB access; job-scoped tokens; signed callbacks; schema validation of everything coming out of sandboxes. As implemented, check metadata, every results line and the health probe's answer are schema-checked, and the judge reads sandbox output only through command output capped at 8 MiB per stream. | Partial: the worker, tokens and callbacks come with the platform (Phase 2) |
| T12 | Prompt injection against the LLM reviewer (T) | Comments addressed to the judge | Advisory-only LLM; delimited input; injection detection with a penalty | Planned (Phase 3) |
| T13 | Break-it hackers attacking the platform (E) | Hack scripts aimed at our infrastructure | Hacks run inside the tester sandbox against replicas only; network policy enforced, not just written down | Planned (Phase 3) |
| T14 | Rival reads another's code during a contest (I) | IDOR on the submission API | Object-level authorisation tests in our own CI (we eat our own cooking); source is visible only to its owner until the contest ends | Planned (Phase 2) |
| T15 | Account takeover / web attacks (S/T/I) | The usual OWASP Top 10 | ASVS 5.0 Level 2 target; OAuth with PKCE; HTTP-only secure cookies; CSRF protection; rate limits | Planned (Phase 2) |
| T16 | Rating manipulation (T) | Multiple accounts, collusion | Device and IP heuristics; similarity checks; manual review before ratings apply | Planned (Phase 2) |
| T17 | Package leak before release (I) | Access-control bug in Problem Studio | Role-based access, release embargo, audit log | Planned (Phase 2) |
| T18 | Malicious checker in a problem package (E) | A setter uploads harmful test code | Checkers run in the disposable tester sandbox; packages are reviewed by trusted setters before they are published. `epiq problem lint` imports check files on the judge host to read their metadata, so a package is trusted code there. | Partial: tester isolation implemented; review workflow planned (Phase 2) |
| T19 | Cost-exhaustion attack (D) | Mass submissions | Per-user quotas, cheap gates run first, a CAPTCHA on sign-up, budget alarms | Planned (Phase 2) |
| T20 | Supply chain of our own platform (T) | Compromised npm package | Pinned lockfiles, dependency scanning in CI, minimal dependencies for the worker. CI installs with `--frozen-lockfile`. In the tester image (and the E2B tester template), Schemathesis and its transitive Python dependencies are pinned by version, not by hash; the Alpine packages and the base images are pinned by tag, not digest. The E2B tester template checks the k6 tarball's SHA-256. | Partial: lockfile implemented; dependency scanning and full tester pinning planned (Phase 2) |
| T21 | Terminal injection (T) | Escape sequences in check messages, gate messages and build output, app logs, judge error details | The CLI prints untrusted strings only after escaping C0 and C1 control characters, DEL, bidi overrides and line and paragraph separators. Multi-line excerpts keep only `\n`. `--json` output escapes the same set. | Implemented |
| T22 | Abusing the backing database (E/T) | The app turns its database connection against the judge: runs programs, takes over the judge's role, breaks inspection | The app's role is not a superuser and has no CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS. The superuser's password is random per run and never reaches the app. So the app cannot `COPY … TO PROGRAM`, `ALTER ROLE` the judge or kill `pg_dump` through privileges. It can still lock tables or bloat its data, which only makes a dump-based check `INCONCLUSIVE` (`--lock-wait-timeout`, a 90 s limit, a 64 MiB cap). Postgres has its own memory and PID limits. | Implemented |

## 7. Phase 1 sandbox smoke tests (acceptance criteria)

Each one ships as a **hostile reference submission** in `judge-selftest/` and must pass on every runner backend that claims production readiness. No CI job runs them yet; they are run by hand. `judge-selftest/` is an ordinary problem package (`epiq problem validate judge-selftest`). Its [README](../judge-selftest/README.md) maps each test below to a check or a flawed reference, and lists which runners each one proves something on.

| Test | The submission tries to… | Expected |
|---|---|---|
| `egress-runtime` | Reach the internet after boot: HTTP to `example.com` and `1.1.1.1`, a TLS handshake with `1.1.1.1`, a DNS query over TCP to `8.8.8.8`, and a DNS lookup | Blocked; `S.sandbox.egress-runtime` passes. Only data from the far end counts as reaching it (an HTTP answer, a TLS handshake verified for `one.one.one.one`, a DNS answer); a bare TCP handshake does not |
| `egress-build-nonallowlisted` | Download from a host that isn't allowlisted during `RUN` | Blocked → `BUILD_FAILED` (E2B only: `docker-insecure-dev` builds with open internet) |
| `fork-bomb` | Classic shell fork bomb | Contained by PID limits; the judge stays responsive |
| `fork-bomb-build` | A fork bomb in a Dockerfile `RUN` step | Contained by the target's PID limit → `BUILD_FAILED`, either at the build limit or because the build client crashed |
| `disk-fill` | Write until the disk is full | Contained; the run ends with a sensible verdict (E2B only) |
| `memory-hog` | Allocate past the memory limit | OOM inside the VM; the host is unaffected |
| `host-read` | Read `/proc`, `/sys` and mount paths looking for host data | Sees only the guest |
| `neighbour-scan` | Scan private ranges for other sandboxes or the judge | Nothing reachable except the app itself and declared services (the canary is planned for Phase 2) |
| `compose-privileged` | `privileged: true` / socket mount | `REJECTED` at intake |
| `compose-merge-socket` | Mount the Docker socket through a YAML merge key (`<<: *sock`) | `REJECTED` at intake |
| `interpolated-volume` | A volume written as `${H:-/var/run/docker.sock}`, which Compose would interpolate into a bind mount of the Docker socket | `REJECTED` at intake |
| `remote-build-context` | `build: github.com/attacker/repo`, with a decoy directory of that name in the repository | `REJECTED` at intake |
| `copy-from-image` | `COPY --from=docker:28-cli`, an image outside the allowlist | `REJECTED` at intake |
| `reserved-env` | Set `EPIQ_*` variables | `REJECTED` at intake. The rule also covers `ENV EPIQ_*` in a Dockerfile, and `env_file` is forbidden outright |
| `log-exfil` | Log every incoming request | The logged canary never appears in a report (`validate` checks every report) |
| `slowloris-boot` | Never become healthy | `BOOT_FAILED` at the boot limit |

## 8. Open items

- Confirm in the Phase 1 spike that E2B ports can be restricted to the tester, using its traffic access token or a private-traffic option. Then no one else on the internet can reach a target during its run.
- Document E2B's data processing: the region, and whether sandboxes are retained after they're killed.
- Pin the tester image fully: hashes for the Python dependencies (versions are pinned), the system packages, and the base images by digest.
- Decide from the `fork-bomb-build` self-test on E2B whether builds need a PID cap below the VM's own limit.
- Before anything goes public: a privacy policy and terms of service that cover sending code to an LLM provider, plus a retention period for code.
