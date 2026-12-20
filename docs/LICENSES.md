# Licences: what we may use in a commercial SaaS

> **Status:** Verified 2026-12-19 from primary sources (LICENSE files in the official repositories, or vendor terms pages). **Not legal advice.** Items marked *legal-review* need counsel before a public launch.
> **Our usage model:** we run tools **internally** on our servers against contestants' sandboxed apps and show contestants **reports**. Contestants never receive the tools.

## 1. Decisions at a glance

| Decision | Tools |
|---|---|
| ✅ **Adopt** | Firecracker, gVisor, Kata (Apache-2.0) · E2B SDK and runtime (Apache-2.0) · Playwright (Apache-2.0) · ZAP (Apache-2.0) · Schemathesis (MIT) · Nuclei and nuclei-templates (MIT) · gitleaks (MIT) · OSV-Scanner (Apache-2.0) · Opengrep **engine** (LGPL-2.1) · Bandit (Apache-2.0) · axe-core (MPL-2.0) · Dolos (MIT) · JPlag (GPL-3.0, internal use only) · pg-boss and Graphile Worker (MIT) · openskill.js and openskill.py (MIT) · SeaweedFS and RustFS (Apache-2.0) |
| 🟡 **Adopt unmodified only** | **k6** (AGPL-3.0): never patch it, and never let contestants submit k6 scripts · Garage (AGPL-3.0) |
| 🟠 **Adopt with conditions** | **OSV vulnerability data:** most sources are CC-BY-4.0, so **reports must carry attribution**. Ubuntu and Alpine data is CC-BY-SA-4.0. **Exclude Chainguard/Wolfi data** (CC-BY-NC-ND-4.0). · **Trivy** tool is Apache-2.0, but its downloaded **DB contents have no published overall licence**, so prefer OSV-Scanner for dependency audits. |
| 🔴 **Legal review before use** | **Shannon** (AGPL-3.0; the vendor offers commercial licences for managed-service use) · **Strix default sandbox image** (the code is Apache-2.0, but the image bundles opengrep-rules under Commons Clause, proprietary Caido, nmap under NPSL with notice duties, AGPL trufflehog). Build our own image if we adopt Strix. |
| ⛔ **Avoid** | **semgrep-rules** (the Semgrep Rules License forbids offering the rules as a service) · **opengrep-rules** (Commons Clause: no right to sell a service whose value derives from them; repo archived) · **CodeQL CLI** (terms ban hosted use for others; the queries are useless without the CLI) · **MinIO** (community edition is source-only and archived; binaries and images no longer published) |

## 2. Consequences for the design

1. **SAST uses the Opengrep engine with rules we write ourselves**, tuned to our problems. This is better anyway: generic rules are noisy, and SAST is advisory only (JUDGE_SPEC §5).
2. **Dependency audit uses OSV-Scanner.** Reports include an attribution line for advisory sources, e.g. *"Vulnerability data: OSV.dev, GitHub Advisory Database (CC-BY-4.0)…"*.
3. **Load testing:** k6 stays unmodified, and workloads come only from problem packages, never from contestants.
4. **Local object storage for development: SeaweedFS** (Apache-2.0), not MinIO. Production uses a managed S3-compatible service.
5. **Self-hosting E2B later:** the runtime is Apache-2.0 and "E2B Embed" self-hosting needs no licence key, but it's **single-node**. The multi-node Nomad/Terraform path was retired in September 2026 and now goes through E2B enterprise. This feeds the Phase 3 self-host decision ([ADR-0005](adr/0005-runner-abstraction-e2b-first.md)).
6. **AI pentest agents** (Shannon, Strix) are not in the MVP. If we revisit them in Phase 3, Strix's code with **our own** sandbox image is the cleaner path.

## 3. Copyleft hygiene (summary)

- GPL and LGPL obligations start when software is *distributed*. Running it on our servers and showing results is not distribution.
- AGPL-3.0 adds one trigger: a **modified** program that users interact with over a network must offer them its source. We don't modify AGPL tools, and contestants don't interact with them directly. They only read reports.
- Run copyleft tools as **separate processes or containers** (our checker contract already does this; ADR-0007). Never link them into proprietary code.
- If we ever ship a downloadable runner or CLI that bundles tools, re-check every licence. Bundling is distribution.

## 4. Full table

| Tool | Licence | Source | Notes |
|---|---|---|---|
| Opengrep engine | LGPL-2.1 | github.com/opengrep/opengrep | Ships no rules |
| opengrep-rules | Commons Clause + LGPL-2.1 | github.com/opengrep/opengrep-rules | Archived; one rule marked proprietary Semgrep |
| semgrep-rules | Semgrep Rules License v1.0 | semgrep.dev/legal/rules-license | Internal business use only; no "as a service" |
| CodeQL CLI | GitHub CodeQL Terms (proprietary) | github.com/github/codeql-cli-binaries | OSS and research only; hosted use banned |
| k6 | AGPL-3.0 | github.com/grafana/k6 | Unmodified internal use is fine |
| JPlag | GPL-3.0 | github.com/jplag/JPlag | Internal use is fine |
| Dolos | MIT | github.com/dodona-edu/dolos | |
| openskill.py / openskill.js | MIT | github.com/vivekjoshy/openskill.py · github.com/philihp/openskill.js | Algorithm patent status not checked |
| Shannon | AGPL-3.0 (since 2025-11-27) | github.com/KeygraphHQ/shannon | Vendor sells managed-service licences |
| Strix | Apache-2.0 (code) | github.com/usestrix/strix | Default image bundles restricted tools |
| ZAP | Apache-2.0 | github.com/zaproxy/zaproxy | Add-on licences not individually checked |
| Playwright | Apache-2.0 | github.com/microsoft/playwright | Browser build licences not checked |
| OSV-Scanner | Apache-2.0 | github.com/google/osv-scanner | |
| OSV data | Mixed (mostly CC-BY-4.0) | github.com/google/osv.dev (docs/data.md) | Attribution; exclude Chainguard |
| Trivy / trivy-db | Apache-2.0 / DB contents unclear | github.com/aquasecurity/trivy, trivy-db | Prefer OSV-Scanner |
| Schemathesis | MIT | github.com/schemathesis/schemathesis | |
| Nuclei / nuclei-templates | MIT / MIT | github.com/projectdiscovery | |
| gitleaks | MIT | github.com/gitleaks/gitleaks | |
| pg-boss / Graphile Worker | MIT / MIT | github.com/timgit/pg-boss · github.com/graphile/worker | |
| Firecracker / gVisor / Kata | Apache-2.0 | official repos | |
| E2B runtime / SDK | Apache-2.0 | github.com/e2b-dev/runtime · github.com/e2b-dev/E2B | `infra` renamed to `runtime`; single-node self-host |
| MinIO | AGPL-3.0, archived | github.com/minio/minio | No binaries or images published |
| SeaweedFS / RustFS | Apache-2.0 | official repos | Local S3 for development |
| Garage | AGPL-3.0 | deuxfleurs-org/garage | |
| axe-core | MPL-2.0 | github.com/dequelabs/axe-core | File-level copyleft on distribution only |
| Bandit | Apache-2.0 | github.com/PyCQA/bandit | |
