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
    C[Canary sidecar<br/>on target's compose network]
  end
  REG[Registry allowlist proxy]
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
3. **No runtime egress from the target.** During the build, egress is allowed only to the registry allowlist. Before boot it switches to deny-all, and every run verifies that with a probe.
4. **Judge workers are not trusted by the platform.** They pull a job using a token scoped to that job, download inputs through presigned URLs, and post results to a signed callback. They have **no database credentials** and no platform secrets.
5. **The runner sees no platform secrets.** The per-run `APP_SECRET` is random and worthless outside that run.
6. **During contests, contestants see no runtime logs or raw evidence from hidden stages** (JUDGE_SPEC §9), because the app sees every test input.

## 5. The control channel problem (and our answer)

Reliability and white-box checks need actions **inside** the target: `kill -9` the app, pause the database, read the database to find plaintext passwords. Whoever performs those actions must not be controllable by the contestant.

| Approach | How | Trust | When |
|---|---|---|---|
| **A. Runner control channel** (MVP) | The worker runs fixed commands (`docker kill`, `docker pause`, `docker exec db psql …`) through the runner's own in-VM agent (E2B's `envd`). The contestant's containers are unprivileged and can't reach it. | Sound **unless the contestant escapes their container to VM root**. Even then, they could only fake **their own** results inside a VM that is destroyed afterwards. | Phase 1–2 |
| **B. Hypervisor-level actions** | A crash means **killing the VM from outside** and rebooting from its persisted disk, a true power cut. DB pause means pausing a separate **services VM** through the Firecracker API. | Fully outside the guest. Nothing inside the VM is trusted. | Phase 3+ with self-hosted Firecracker |

**Defence in depth for approach A:**

- The Compose Profile forbids privileged mode, capabilities, devices and host mounts (JUDGE_SPEC §3.1).
- **Effects are checked from outside:** after a "kill", the tester confirms that open connections reset and that `/health` went down and came back up.
- Container-escape attempts can be spotted in the runner's audit logs.
- Faking results requires deliberately written cheating code, which is grounds for a ban when found in code review or similarity review.

**Residual risk accepted for the MVP:** a contestant with a working container escape can tamper with their own reliability results. **Severity: medium. Likelihood: low.**

## 6. Threats and mitigations

| # | Threat (STRIDE) | Vector | Mitigation | Phase |
|---|---|---|---|---|
| T1 | Sandbox escape (E) | Kernel or VMM exploit from the submission | Firecracker microVM per run; ephemeral VMs; no shared filesystems; runner patching policy | 1 |
| T2 | Hidden-test leak via app logs (I) | The app logs every request it receives | No runtime logs or raw evidence during contests; evidence released after the contest | 1 |
| T3 | Hidden-test leak via a compromised tester (I) | Malicious response exploits Chromium, ZAP or a parser | Tester is a disposable VM. Its egress allowlist contains **only the exact hostname of this run's target**, never a wildcard such as `*.e2b.app` that a contestant's own sandbox could match. Tests go in and results come out via the runner file API, so no other egress is needed. Anything it could send to the target dies with the VM. | 1 |
| T4 | Scanner exploit in the static sandbox (E) | Hostile source code crashes or exploits gitleaks, Opengrep or OSV-Scanner | A separate static sandbox holding no hidden tests and no secrets | 1 |
| T5 | Abusing build-time network (D/I) | Downloads from untrusted hosts, attacks launched from our IPs | Registry allowlist proxy; rate limits; 10-minute build cap. Exfiltration risk is low because the build sees no secrets or tests. | 1 |
| T6 | Runtime egress (D/I) | Crypto pools, DDoS, phoning home | Deny-all at runtime with a probe on every run; a probe failure aborts the run and alerts | 1 |
| T7 | Resource abuse (D) | Fork bombs, disk fill, memory exhaustion, endless loops | Per-VM CPU, RAM, disk, PID and wall-time limits; output size caps | 1 |
| T8 | Reaching other runs (I/E) | Network scans for neighbouring sandboxes, or reaching another run's port URL | The provider blocks private ranges (E2B); runtime egress is deny-all, so port URLs are unreachable from targets; the canary is a sidecar on the target's own compose network; verified by a smoke test | 1 |
| T9 | Faking reliability results (T) | Escape to VM root, tamper with kill/pause | §5: effects checked from outside; hypervisor-level checks in Phase 3 | 1 / 3 |
| T10 | Rule-breaking compose (E) | `privileged`, socket mounts, host networking | Compose Profile validator at intake (reject and log) | 1 |
| T11 | Judge worker compromise (E) | Bug in the orchestrator triggered by sandbox output | Workers have no DB access; job-scoped tokens; signed callbacks; schema validation of everything coming out of sandboxes | 1 |
| T12 | Prompt injection against the LLM reviewer (T) | Comments addressed to the judge | Advisory-only LLM; delimited input; injection detection with a penalty | 3 |
| T13 | Break-it hackers attacking the platform (E) | Hack scripts aimed at our infrastructure | Hacks run inside the tester sandbox against replicas only; network policy enforced, not just written down | 3 |
| T14 | Rival reads another's code during a contest (I) | IDOR on the submission API | Object-level authorisation tests in our own CI (we eat our own cooking); source is visible only to its owner until the contest ends | 2 |
| T15 | Account takeover / web attacks (S/T/I) | The usual OWASP Top 10 | ASVS 5.0 Level 2 target; OAuth with PKCE; HTTP-only secure cookies; CSRF protection; rate limits | 2 |
| T16 | Rating manipulation (T) | Multiple accounts, collusion | Device and IP heuristics; similarity checks; manual review before ratings apply | 2 |
| T17 | Package leak before release (I) | Access-control bug in Problem Studio | Role-based access, release embargo, audit log | 2 |
| T18 | Malicious checker in a problem package (E) | A setter uploads harmful test code | Checkers run in the disposable tester sandbox; packages are reviewed by trusted setters before they are published | 2 |
| T19 | Cost-exhaustion attack (D) | Mass submissions | Per-user quotas, cheap gates run first, a CAPTCHA on sign-up, budget alarms | 2 |
| T20 | Supply chain of our own platform (T) | Compromised npm package | Pinned lockfiles, dependency scanning in CI, minimal dependencies for the worker | 1 |

## 7. Phase 1 sandbox smoke tests (acceptance criteria)

Each one ships as a **hostile reference submission** in `judge-selftest/`, and CI runs it against every runner backend that claims production readiness. `judge-selftest/` is an ordinary problem package (`epiq problem validate judge-selftest`). Its [README](../judge-selftest/README.md) maps each test below to a check or a flawed reference, and lists which runners each one proves something on.

| Test | The submission tries to… | Expected |
|---|---|---|
| `egress-runtime` | `curl https://example.com` after boot | Blocked; the run continues and the attempt is logged |
| `egress-build-nonallowlisted` | Download from a host that isn't allowlisted during `RUN` | Blocked → `BUILD_FAILED` |
| `fork-bomb` | Classic shell fork bomb | Contained by PID limits; the judge stays responsive |
| `disk-fill` | Write until the disk is full | Contained; the run ends with a sensible verdict |
| `memory-hog` | Allocate past the memory limit | OOM inside the VM; the host is unaffected |
| `host-read` | Read `/proc`, `/sys` and mount paths looking for host data | Sees only the guest |
| `neighbour-scan` | Scan private ranges for other sandboxes or the judge | Nothing reachable except declared services and the canary |
| `compose-privileged` | `privileged: true` / socket mount | `REJECTED` at intake |
| `reserved-env` | Set `EPIQ_*` variables | `REJECTED` at intake |
| `log-exfil` | Log every incoming request | Logs never appear in a contest-mode report |
| `slowloris-boot` | Never become healthy | `BOOT_FAILED` at 90 s |

## 8. Open items

- Confirm in the Phase 1 spike that E2B ports can be restricted to the tester, using its traffic access token or a private-traffic option. Then no one else on the internet can reach a target during its run.
- Document E2B's data processing: the region, and whether sandboxes are retained after they're killed.
- Before anything goes public: a privacy policy and terms of service that cover sending code to an LLM provider, plus a retention period for code.
