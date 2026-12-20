# ADR-0005: Runner abstraction; E2B first, self-hosted Firecracker later

- **Status:** Accepted, approved by the founder on 2026-12-19. The interface stays provisional until the E2B spike has run.
- **Date:** 2026-12-19

## Context

Submissions are hostile and must run in microVMs (THREAT_MODEL). Each submission's compose app needs a Docker daemon **inside** the VM. What each option offers:

- **E2B** (managed Firecracker) officially supports Docker and Compose inside sandboxes through custom templates. It has per-sandbox egress allow/deny lists that can be changed at runtime (`updateNetwork`), blocks private address ranges, and bills per second.
- **Self-hosted Firecracker** needs a custom guest kernel (overlayfs, cgroup v2, netfilter) before Docker will run inside it. It also needs our own networking, snapshotting and operations.
- **gVisor** supports Docker inside, but it's a weaker boundary and has compatibility caveats.

The founder's laptop has KVM in WSL2 but no Docker yet.

## Decision

- Define a `Runner` interface: `createSandbox`, `upload`, `exec`, `setNetwork`, `control` (kill / pause / inspect), `destroy`.
- **Phase 1 backends:**
  - `e2b`: the production candidate. Three sandboxes per run: target, tester and static.
  - `docker-insecure-dev`: local only. It refuses to start in production.
- **Phase 3:** a `firecracker` backend on bare metal (e.g. Hetzner) when E2B spend passes about $1–1.5k/month, or when we want hypervisor-level crash tests. E2B's self-host option is one path there: the runtime is Apache-2.0, and "E2B Embed" needs no licence key. But Embed is **single-node**. Multi-node self-hosting was retired in September 2026 and now goes through E2B enterprise. Beyond one box, that means several independent Embed nodes, or our own Firecracker orchestration.
- Network policy: allowlist during the build, then `updateNetwork` to deny-all, then an egress probe on every run.

## Consequences

- Fastest route to real isolation, with near-zero operations work.
- A dependency on a vendor, mitigated by the interface and by E2B's open-source infrastructure.
- Crash tests on E2B go through the in-VM control channel (residual risk in THREAT_MODEL §5).

## Findings from the E2B docs and SDK (2026-12-19, `e2b@2.68.0`, before the spike)

Sources: docs.e2b.dev (network, filesystem, template, billing pages), `e2b` SDK type definitions, and the `e2b-dev/runtime` repo (formerly `infra`).

- **There is no private network between sandboxes.** A port is reachable only as `https://<port>-<sandboxId>.<domain>` (`sandbox.getHost(port)`) through E2B's public edge.
  - With `network: { allowPublicTraffic: false }` (set at creation), requests need the header `e2b-traffic-access-token: <sandbox.trafficAccessToken>`. That's one token per sandbox.
  - The Runner interface models this with `TargetSandbox.appUrl` plus `appHeaders`. The docker-insecure-dev runner uses a private network instead, which is the main behavioural difference.
- **Egress.**
  - `allowOut`/`denyOut` take IPs, CIDRs and domains (domains only in `allowOut`, and only on ports 80/443 via Host/SNI). `allowInternetAccess: false` denies everything.
  - `updateNetwork()` changes rules on a running sandbox but **replaces the whole config**.
  - Private ranges are always blocked.
  - Any domain in `allowOut` also opens 8.8.8.8, so the tester sets `dnsServers: []` and pins the target host in `/etc/hosts`.
  - SDK commands and file operations keep working with egress locked down.
- **TLS.** Plain domain allowlists pass TLS through by SNI, without interception. MITM (and E2B's CA) applies only to hosts with transform `rules`. The feared problem, `npm`/`pip install` inside `docker build` failing behind a TLS-intercepting proxy, should not arise during the build phase. The spike must still confirm it.
- **Docker.** There's no prebuilt public template; we build one (Ubuntu 24.04 + Docker + Compose). E2B recommends at least 2 vCPU / 2 GB.
- **Files and commands.**
  - There's no directory upload: `uploadDir` = tar → `files.write` → `tar -x`.
  - `commands.run` supports `timeoutMs`, `user: 'root'`, and stdin (`stdin: true` + `sendStdin`/`closeStdin`).
- **Limits and price.**
  - Concurrent sandboxes: Hobby 10 (= 5 judge runs), Pro 100.
  - Max runtime: Hobby 1 h, Pro 24 h.
  - Price: $0.000014 per vCPU-second plus $0.0000045 per GiB-second (2 vCPU / 4 GiB ≈ $0.166/h).

## Still to verify in the Phase 1 spike

1. A tester sandbox with an egress allowlist of exactly the target's host can reach the target's port URL, and nothing else.
2. After `updateNetwork({ allowInternetAccess: false })` on the target, its public port URL still accepts incoming traffic from the tester.
3. Connections opened before the lockdown are cut (the docs don't say). Until confirmed, the target's Docker daemon is restarted after lockdown, so nothing from the build phase survives.
4. `npm ci` and `pip install` inside `docker build` in the custom template work with the build-phase allowlist.
5. Cold-start times of the custom template, and `docker kill`/`pause`/`pg_dump` through `commands.run`.

## Alternatives considered

- **Self-host from day 1:** weeks of infrastructure work before the first verdict.
- **Plain Docker in production:** unacceptable isolation.
- **Modal or Daytona:** gVisor or containers by default, and Daytona went closed-source in 2026.
