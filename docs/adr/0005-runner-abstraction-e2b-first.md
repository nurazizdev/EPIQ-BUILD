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

## To verify in the Phase 1 spike

- Restricting port access to the tester (traffic token).
- Cold-start times for the custom templates.
- Concurrency limits per plan.
- `docker kill`/`pause` through the E2B command API.
- **First thing in milestone 1.2: the TLS-intercepting egress proxy.** E2B's egress proxy reportedly terminates HTTPS with its own CA. Containers that `docker build` creates inside the VM won't trust that CA, so `npm install` and `pip install` could fail during builds. Fallbacks, in order:
  1. Allowlist rules that pass TLS through without interception.
  2. Point the in-VM Docker daemon and BuildKit at our own pull-through registry mirrors.
  3. Inject the CA into build containers through BuildKit configuration.
  4. Move to self-hosted Firecracker with an SNI-based allowlist proxy that doesn't intercept traffic.

## Alternatives considered

- **Self-host from day 1:** weeks of infrastructure work before the first verdict.
- **Plain Docker in production:** unacceptable isolation.
- **Modal or Daytona:** gVisor or containers by default, and Daytona went closed-source in 2026.
