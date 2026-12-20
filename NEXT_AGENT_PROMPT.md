# EPIQ BUILD: Founding Brief for the Engineering Agent

> You are the founding engineer and architect of **EPIQ BUILD** (working name). This repository is empty. Read this whole brief before you do anything. It gives you the vision, the research behind it, the hardest technical problem (the judge), the constraints, and a phased plan with **mandatory stop points**. Do not skip ahead.

---

## 0. Your role and how to work

- You are working for a **founder with product and project-management expertise**: 5 years running a competitive programming platform. Write every design document so a smart non-specialist can follow it. Use plain language, put the decision first, and include diagrams where they help.
- **Make product decisions only when they are obviously low-stakes.** For anything that changes what the product *is*, propose a recommendation with trade-offs and ask. Section 15 lists the decisions already known to be open.
- **Never claim something works unless you ran it.** Each stop point needs evidence: the commands you ran, their output, and what is still unverified.
- **Don't overbuild.** Every phase has a scope. Anything outside it goes into `docs/ROADMAP.md`, not into code.
- Initialise git as your first step (`git init`). Make small, meaningful commits.
- Our pitch is *"we judge whether software is secure, reliable and maintainable."* **EPIQ BUILD's own code must pass that same bar.** Section 12 is not optional.

---

## 1. Origin: why this founder, why now

The founder was **project manager of [RoboContest.uz](https://robocontest.uz) for 5 years** and left in January 2026. RoboContest is Uzbekistan's main competitive-programming platform. It provides:
- a problem archive and rated contests
- national olympiad (IOI) selection rounds
- reportedly 250+ official contests and 40k+ participants
- streaks, an internal reward currency (RoboCoin), a LeetCode-style "Function Mode", and subscription tiers for teachers and problem setters.

The founder knows the mechanics that keep a community engaged: rated rounds, upsolving, editorials, ratings, divisions, streaks, coins and problem-setter tooling. **Reuse those mechanics. They are proven.**

**The shift.** Pure algorithmic contests have lost relevance. AI can now solve most of these problems, and they measure little of what employers need. In 2026, anyone can *build* an app with AI. The hard part, and the scarce skill, is building one that is **secure, reliable and maintainable over the long term**.

**EPIQ BUILD = a competitive programming platform where the problems are "build this application", and "Accepted" means production-worthy.** In the long run, it becomes a hiring signal that algorithm scores can't provide.

---

## 2. The thesis, with evidence

Treat figures marked *(reported)* as vendor or self-reported and unaudited.

**AI-built software fails on exactly the dimensions we will judge:**
- **[BaxBench](https://baxbench.com/)** (ETH Zurich, ICML 2025) has 392 backend tasks: 28 scenarios × 14 frameworks, each specified by an API contract. Even the best model reached only ~60–62% functional correctness. Exploits succeeded on **about half of the *correct* programs**. The best secure-and-correct rate was ~35%. *This benchmark's methodology is the closest existing template for our judge. Study it.*
- **Veracode GenAI Code Security Report (2025):** 45% of AI-generated samples failed OWASP Top-10 security tests. XSS defence failed in 86% of samples. The pass rate stayed roughly flat into 2026 *(reported)*.
- **CVE-2025-48757 (Lovable / Supabase):** 170 of 1,645 scanned AI-built apps (10.3%) had missing row-level security. That exposed their databases to unauthenticated read and write. The researchers' summary: **authorization logic is the persistent weak point** of AI-generated apps.
- **[SWE-CI](https://arxiv.org/abs/2603.03823)** (2026) measures maintainability as whether correctness survives continued change. Most models had a zero-regression rate below 0.25. AI tends to produce concise code with too little modular structure, which hurts long-term changeability.
- **Browser-agent benchmarks** show that judging full apps from natural-language specs is hard and noisy. [WebGen-Bench](https://arxiv.org/abs/2505.03733) reported a best result of 27.8%. [Vibe Code Bench](https://arxiv.org/abs/2603.04601) reported a best result of ~60% and needed 964 scripted browser workflows. **Lesson: judging must rest on a precise machine-testable contract, not on vibes.**

**Hiring is broken by AI, and the industry is moving toward "AI allowed, judge the outcome":**
- An interview vendor flagged cheating signals in 38.5% of 19k interviews, rising to 48% for technical roles *(reported)*. Tools like Cluely and Interview Coder made LeetCode-style screens unreliable.
- HackerRank and CodeSignal now ship AI-assisted and agentic assessments in real repositories. Canva expects candidates to use AI. Meta runs AI-enabled interview rounds.
- Employers increasingly want **evidence of judgment and process, plus proof of work**, not puzzle scores.

**Prior art we build on:**
- **[Build-it, Break-it, Fix-it (BIBIFI)](https://arxiv.org/abs/1907.01679)** (University of Maryland) ran contests for secure development in three phases: teams build to a security spec, attack each other, then fix. One person plus two part-time judges ran it thanks to automation. 84% of projects had at least one security-concept error. Its scoring rules penalise duplicate bug reports to encourage breadth. **Copy this format for our marathon contests.**
- **[CodeCrafters](https://docs.codecrafters.io/challenges/how-challenges-work)** works like this: `git push`, then staged hidden tests run in separate VMs, with results streamed back. It is any-language and contract-driven. This is a good model for submission UX.
- **Codeforces / Polygon:** problem packages ship with correct *and deliberately wrong* reference solutions to validate tests. During contests, participants hack each other, and successful hacks join the test set.

---

## 3. Landscape and positioning

| Player | What they judge | Gap we exploit |
|---|---|---|
| VibeLadder, CodeRunna, VibeJam, Kaggle/Devpost hackathons | Whether it loads, UX, polish, "vibe". The LLM judge often sees the UI only. | No security, reliability or maintainability verdicts |
| HackerRank, CodeSignal, Codility, CoderPad | Short assessments for enterprise hiring | Not a community or competitive sport. Shallow on production-quality judging. |
| CodeCrafters | Correctness of systems you build yourself (Redis, Git…), stage by stage | Learning product, not a security or quality judge, not competitive |
| LeetCode, Codeforces, RoboContest | Algorithms | AI has eroded the signal |

**Our position:** *"The online judge for production-grade software."* Our verdicts are earned by **executing attacks, load and change against your running app**, not by eyeballing it.

---

## 4. Core concept: competitive programming mapped to app-building

| Competitive programming | EPIQ BUILD |
|---|---|
| Problem statement + I/O format | **Brief + Contract** (OpenAPI spec, UI contract, run contract) |
| Hidden test cases | Hidden functional, security-exploit, reliability and load suites |
| Wrong Answer / TLE / RE / CE | `WRONG_BEHAVIOR` / `PERFORMANCE_LIMIT_EXCEEDED` / `RELIABILITY_FAILURE` / `BUILD_FAILED` (§5.3) |
| *(new)* | `SECURITY_BREACH (CWE-xxx)`, `REGRESSION`, `CONTRACT_VIOLATION` |
| IOI subtasks | Point groups per dimension: features, security depth, reliability, change-readiness |
| Codeforces hacking phase | **Break-it round.** Contestants attack each other's accepted apps. |
| "Tests added from hacks" | Successful hacks are added to the problem's permanent exploit suite |
| Polygon | **Problem Studio:** package format, validators, reference solutions |
| Editorial | Secure model solution plus anonymised stats on common mistakes (e.g. "61% failed the IDOR test") |
| Rating / divisions | OpenSkill rating, plus a **per-dimension skill profile** (security, reliability, maintainability) |

AI use is **allowed and expected**. We rank the *human + AI system* on the quality of what ships.

---

## 5. The judge: the core of the product and the hardest problem

### 5.1 The problem contract (the equivalent of the "I/O format")

Arbitrary apps cannot be graded automatically. **Every problem therefore defines a precise contract**, and the judge tests only through it. Design and document this in `docs/JUDGE_SPEC.md`. Your starting point:

- **Run contract.** The repository root has a `docker-compose.yml`, or a `Dockerfile` plus a problem-provided compose overlay. `docker compose up` must bring the app up, serving HTTP on a port the problem declares. The judge injects configuration through documented env vars, such as `APP_SECRET` and `PUBLIC_BASE_URL`. **There are no secrets in the repo** (§5.2 stage 0 checks this).
- **Readiness.** `GET /health` returns 200 within N seconds of start.
- **API contract.** The problem ships an **OpenAPI 3.1** spec. The spec covers status codes, schemas, auth scheme and error format, and responses must conform.
- **UI contract** (full-stack problems only). It lists the required routes and the elements tests use to find things. **Prefer accessible roles and labels** (Playwright `getByRole` / `getByLabel`), because that also enforces accessibility. Fall back to `data-testid` only for non-semantic elements.
- **No backdoors.** Do **not** require reset or seed endpoints. A test-only endpoint is itself an attack surface, and we judge security. Tests set up state **through the public API**, for example by registering users and creating data. The judge isolates test groups using fresh environments or VM snapshots.
- **Stacks.** Any stack that builds from an allowlisted base image. Provide **2 starter templates** (e.g. TypeScript/Node + Postgres, Python/FastAPI + Postgres) to reduce friction.

### 5.2 The pipeline: deterministic checks decide; LLMs only advise

The stages are sequential gates, because there is no point attacking an app that doesn't boot. *Within* a stage, run all checks so the report is complete.

| Stage | What runs | Verdict if failed |
|---|---|---|
| 0. Intake | Fetch repo@commit SHA (immutable snapshot + hash). Check size limits and symlink/path sanity. Run secret scanning (gitleaks), where committed secrets cost points and live-looking keys get flagged. | `REJECTED` |
| 1. Build | Build inside the sandbox with a time limit. Network access only through an **allowlisted package-registry proxy**. | `BUILD_FAILED` |
| 2. Boot | `compose up`, then wait for `/health` | `BOOT_FAILED` |
| 3. Contract + functional | Property-based API fuzzing from the OpenAPI spec ([Schemathesis](https://schemathesis.readthedocs.io/)), which catches 500s and schema violations. Hidden scenario tests (API). Playwright E2E for UI problems. | `CONTRACT_VIOLATION` / `WRONG_BEHAVIOR` |
| 4. Security | **Hidden per-problem exploit suite** in the BaxBench style. Each exploit is tagged with CWE, an [OWASP ASVS 5.0](https://owasp.org/www-project-application-security-verification-standard) requirement and a severity. **Weight it heavily toward authorization:** IDOR, missing object- or tenant-level checks, privilege escalation, mass assignment. Also covered: injection, XSS, CSRF, SSRF, path traversal, session and JWT flaws, brute-force and rate-limit checks. Generic DAST runs too (ZAP API scan, Nuclei), plus headers/cookie checks and a dependency audit (OSV-Scanner / Trivy). SAST (Opengrep + our own rules) is **advisory only**, because its false positives make it unfit to decide verdicts. | `SECURITY_BREACH (CWE-…)` |
| 5. Reliability + performance | **Restart durability:** `kill -9`, restart, and check the data is still there. **Concurrency/race tests**, e.g. double-spend or overbooking under parallel requests. **Load** at the problem's SLO (k6: p95 latency, error rate). **Dependency fault:** pause the DB, then expect graceful errors and recovery, not a crash. Malformed-input fuzzing. | `RELIABILITY_FAILURE` / `PERFORMANCE_LIMIT_EXCEEDED` |
| 6. Quality signals | Do the contestant's own tests exist, run and pass? Coverage, and later mutation score. Static maintainability metrics. **LLM rubric review (§5.6)**. All advisory or score-only. | — (score only) |
| 7. Verdict + report | Verdict, score breakdown, per-check evidence, CWE/ASVS mapping, remediation hints | — |

**Critical architecture rule: tests run *outside* the submission's trust boundary.** The test harness and exploit runner live in a sibling VM or on the judge host, never inside the app's VM. The submission must never be able to read hidden tests or tamper with results.

**Feedback policy (like CP):** during a contest, show which check *category* failed plus a public hint, not the hidden exploit itself. After the contest, reveal the full details for upsolving. Practice mode is configurable per problem.

### 5.3 Verdicts and scoring

- **`ACCEPTED`** is a *gate*. All functional tests pass, there are **zero critical or high** security findings, and there are no reliability failures at the problem's bar. It means "safe and reliable enough to run long-term, for this problem's spec."
- Medium and low findings don't block acceptance but cost points.
- **Points (IOI-style)** rank submissions in contests. An illustrative split is features 40 / security 25 / reliability 15 / change-readiness 15 / quality 5. Weights are defined **per problem** in its package.
- Every judge run costs real money, so use **IOI-style best-score with a submission cap and rate limit**, not unlimited ICPC-style resubmission.
- Other verdicts: `REJECTED`, `BUILD_FAILED`, `BOOT_FAILED`, `CONTRACT_VIOLATION`, `WRONG_BEHAVIOR`, `SECURITY_BREACH`, `RELIABILITY_FAILURE`, `PERFORMANCE_LIMIT_EXCEEDED`, `REGRESSION`, and `JUDGE_ERROR` (our fault; never charged to the user).

### 5.4 Maintainability, measured by change (the signature mechanic)

Static "code quality" metrics are weak signals. **Real maintainability means the code can absorb change safely.** Every problem ships 1–2 hidden **Change Requests (CRs)**, such as "add multi-currency" or "add read-only sharing". They are released after the build phase. The judge re-runs **old and new** tests. A broken old behaviour gives `REGRESSION`.

Two designs exist. Prototype both and write up the trade-offs in an ADR:
- **A. The contestant implements the CR** under a time limit. This measures contestant plus codebase. It is simple, and it is the **MVP default**.
- **B. A fixed-budget platform agent implements the CR on the contestant's codebase.** The model, prompt and token/step budget are identical for every contestant, with N runs to average out nondeterminism. This isolates **how changeable the code is** from the contestant's skill, and as far as we know it is novel. Costs and variance must be measured. Treat it as a **Phase 3 experiment**.

### 5.5 The Break-it round (BIBIFI-style, for marathon contests)

1. **Build phase.** Accepted submissions are deployed as **isolated replicas**.
2. **Break phase.** Contestants submit **hacks**. A hack is an executable, reproducible exploit script plus a claimed CWE. The judge verifies it automatically against the replica. A successful hack gives the attacker points and costs the defender points. **Deduplicate hacks by root cause** using BIBIFI's rules, and cap the reports per attacker.
3. **Fix phase.** Defenders patch. Each fix must address one root cause, which is what lets the judge credit and merge duplicates.
4. Verified hacks are **added to the problem's permanent exploit suite**, so the archive gets harder over time, as Codeforces tests do.

Hackers attack **replicas inside our sandbox, never the platform or the open internet**. Enforce this at the network layer, not just by policy.

### 5.6 Rules for the LLM judge

- It is advisory or score-only. **It never decides `ACCEPTED` alone.**
- It uses a rubric of *observable* criteria, with schema-constrained JSON output that cites file and line evidence. It runs multiple samples and takes the median.
- **Submitted code is untrusted data.** Delimit it, and detect text addressed to the judge ("ignore previous instructions…"). Treat such text as an integrity violation with a penalty, as VibeLadder does.
- Calibrate it by **injecting known defects** into accepted reference solutions; scores must drop. Measure test-retest consistency. Have humans audit the top-N entries in rated contests.
- It does not see other scores, to avoid anchoring.
- Further reading: arXiv [2604.27727](https://arxiv.org/html/2604.27727) (a reliability-aware judge for coding contests) and [2604.16790](https://arxiv.org/html/2604.16790v1) (bias audits of LLM judges in software engineering).

---

## 6. Problem Studio: problem packages ("Polygon for apps")

The quality of the problems *is* the product. Specify the package format in `docs/PROBLEM_PACKAGE_SPEC.md`. Starting layout:

```
problem.yaml                # id, title, difficulty, tags, limits, scoring weights, SLOs
statement/{en,uz,ru}.md
contract/openapi.yaml
contract/ui-contract.yaml   # full-stack problems only
contract/run-contract.yaml  # port, env vars, health, resource limits
tests/public/               # sample tests contestants can run locally
tests/functional/  tests/e2e/  tests/security/  tests/reliability/  tests/load/
change_requests/cr1/{statement.*.md, tests/}
reference/correct/          # MUST get ACCEPTED
reference/flawed/<name>/    # each declares expected verdict, e.g. SECURITY_BREACH:CWE-639
editorial/{en,uz,ru}.md
```

**Package validation is mandatory**, like Polygon's solution tagging:
- The correct reference gets `ACCEPTED` **10/10 runs, with zero flaky checks**.
- Every flawed reference gets **exactly** its declared verdict. This is how we prove the judge discriminates.
- Each security test declares a CWE, an ASVS requirement and a severity.

Ship a CLI:
- `epiq problem validate <pkg>`
- `epiq judge <submission-dir> --problem <pkg> [--public-only]`

Contestants can run the public tests locally, the way CP sample tests work.

---

## 7. Seed problem set

Each problem gets a correct reference plus ≥4 flawed references, covering IDOR, a race condition, a missing rate limit, and a "works but brittle" version that fails the CR.

| # | Problem | Difficulty | Main things it tests | Change Request |
|---|---|---|---|---|
| 1 | **Notes API** (warm-up) | Easy | auth, password hashing, sessions/JWT, **IDOR** | read-only sharing |
| 2 | **Team Wallet** | Medium | **race conditions / double-spend**, idempotency keys, decimal money, audit log | multi-currency with fixed rates |
| 3 | **Link Shortener** | Easy–Med | open redirect, **SSRF** in link preview, rate limits, counters under concurrency | expiry + custom aliases |
| 4 | **File Drop** | Medium | path traversal, size/type limits, signed expiring links | folders with per-folder permissions |
| 5 | **Multi-tenant Helpdesk** (full-stack UI) | Hard | **tenant isolation**, stored XSS, CSRF, roles | SLA timers |
| 6 | **Seat Booking** | Hard | overbooking under load, hold expiry, SLO | group bookings |

The Phase 1 vertical slice uses **#2 Team Wallet**, or #1 if #2 proves too heavy. Justify the choice.

---

## 8. Contests, ratings, gamification

- **Formats:**
  - *Sprint*: 2–3 hours, one problem with subtasks plus a CR.
  - *Marathon*: multi-day Build → Break → Fix.
  - *Practice archive*: upsolving.
  - *Sponsored / hiring challenges*: Phase 4.
- **Scoreboard:** live, with a freeze in the last N minutes and post-contest reveal.
- **Rating:** [OpenSkill](https://arxiv.org/abs/2401.05451) with the Plackett-Luce model (built for multiplayer, open licence; confirm the licence of the exact library you pick). Display it as an integer EPIQ rating, with divisions by rating.
- **Skill profile:** per-dimension scores (functionality, security, reliability, maintainability) computed from history. This is what recruiters will pay for later.
- **Carried over from RoboContest:** streaks, coins, badges (e.g. *"Unbroken"*: no successful hacks against you in N marathons; *"Breaker"*: N verified hacks), editorials, upsolving.

---

## 9. Integrity in the AI era

- AI is allowed. **Copying between contestants is not.** Run code-similarity checks (e.g. Dolos, or JPlag after a licence check) within each contest. **Calibrate the thresholds:** AI-generated code converges, so naive thresholds will flood you with false positives. Use flags plus human review, never automatic bans.
- Git history and, optionally, an AI-session transcript are process artefacts. Collect them; don't require them in MVP.
- **Verified track** (Phase 4, for recruiter-facing results): ID verification, a recorded session, and a short post-contest **walkthrough** of design decisions, async or live. Walkthroughs are what make take-homes trustworthy in 2026 hiring.
- Prevent rating manipulation and multi-accounting with basic device and IP heuristics plus manual review.

---

## 10. Recruiter side: design for it now, build it in Phase 4

- **Data model from day one:** organisations, members, roles, private problems and private contests. *Tenant isolation is one of the things we judge others on, so our own must be flawless.*
- Later features:
  - verified skill profiles
  - shareable submission reports
  - private assessments built from the problem library
  - company-sponsored contests
  - candidate search by dimension score
  - ATS export.
- **Pilot market:** Uzbekistan's IT sector. IT Park reports 1,000+ export-oriented resident companies, and One Million Uzbek Coders reports 1M+ graduates. Exports mostly go to North America and the EU.

---

## 11. Platform security: we execute hostile code by design

Write `docs/THREAT_MODEL.md` before building the runner.

**Threats:**
- sandbox escape
- crypto-mining
- attacks on the judge, other submissions or the platform
- data exfiltration through the build network
- judge denial of service
- break-it hackers targeting the platform instead of replicas
- prompt injection against the LLM judge
- account and rating fraud
- malicious problem packages (low likelihood, but it exists)

**Required controls:**
- **MicroVM isolation per run:** Firecracker, self-hosted or via E2B, or Kata with a Firecracker backend. gVisor is the minimum acceptable fallback. **Never plain Docker on a shared host in production.** Make the runner an interface, so the backend can be swapped (`firecracker` | `gvisor` | `docker-insecure-dev`).
- Ephemeral environments, destroyed after each run.
- **No network egress at runtime.** Build-time egress goes only through an allowlisted registry proxy.
- Limits on CPU, memory, disk, PIDs, wall time and output size.
- **Judge workers run on separate hosts with no access to the main database.** They pull a job, run it and return results through a signed callback.
- No platform secrets ever enter a sandbox.
- Artefacts are stored immutably and keyed by content hash.
- **Development environment:** the founder uses Windows 11. Firecracker needs Linux with KVM. Support local development through Docker/WSL2 with the `docker-insecure-dev` backend, and make it loudly flagged and impossible to enable in production.

---

## 12. Engineering standards for EPIQ BUILD itself

- **Architecture:** a **modular monolith** for the web platform plus separate judge workers. Module boundaries: identity, orgs, problems, submissions, judging, contests, ratings, notifications. Modules talk only through explicit interfaces.
- **Decisions:** record every significant choice as an ADR in `docs/adr/NNNN-title.md`.
- **Typing and checks:** typed code throughout, strict lint and format rules, pinned dependencies, DB migrations, and a seeded dev environment that starts with one command.
- **Tests:** unit, integration and E2E tests in CI. The judge has its own regression suite: every seed problem's reference solutions must yield their expected verdicts on every CI run.
- **Security bar:** **OWASP ASVS 5.0 Level 2** for the platform. Secrets come from the environment or a secret manager, never from the repo. Run dependency and secret scanning in CI.
- **Observability:** structured logs, plus metrics on judge queue depth, stage durations, flake rate and cost per run.
- **Localisation:** i18n from day one in **uz (Latin), ru and en**. Accessibility follows WCAG AA basics.
- **Docs:** README, runbook and architecture diagram, kept current.

**Default stack** (you may deviate with an ADR):
- TypeScript monorepo (pnpm). Next.js for the web app, Fastify or NestJS for the API.
- PostgreSQL.
- A Postgres-backed job queue (pg-boss or Graphile Worker) to start. Move to Temporal only if multi-stage orchestration demands it.
- S3-compatible object storage (MinIO locally).
- Auth: email, GitHub OAuth (GitHub is also used for repo submission) and **Telegram login** (the core Uzbek audience lives on Telegram).

---

## 13. Hard constraints

- **Cost.** One judge run means VM minutes, browser tests, load tests and LLM tokens. That is far more expensive than judging a C++ submission. Write `docs/COST_MODEL.md` with the estimated cost per run, broken down by stage. To control cost:
  - cache builds by commit SHA
  - run cheap gates first
  - run LLM review only on submissions that pass the gates
  - set per-user submission quotas
  - put free-tier limits in place.
- **Licensing for a commercial SaaS.** Verify **every** tool's licence before adopting it, and record the result in `docs/LICENSES.md`. What we know so far (re-verify all of it):
  - Semgrep's registry rules are under a licence that **forbids use in competing SaaS**, so use **Opengrep** (LGPL-2.1) plus the Opengrep rules fork and our own rules.
  - The CodeQL CLI's terms are believed to restrict commercial use (not yet researched). Check them before using it.
  - Shannon, the AI pentest agent, is **AGPL-3.0**: get a legal review before integrating it.
  - Strix, another AI pentest agent, is Apache-2.0.
  - k6 is believed to be **AGPL-3.0** (not yet researched): running it unmodified as an internal tool is usually fine, but confirm.
  - JPlag is believed to be GPL-3.0 (not yet researched).
  - ZAP, Playwright, OSV-Scanner, Trivy, Schemathesis, Nuclei and gitleaks are under permissive licences. Confirm each.
- **Scope of "apps."** The MVP covers **web backends and full-stack web apps only**. Mobile requires emulator farms. Put it in the roadmap, not the MVP.

---

## 14. Phased plan with mandatory stop points

### Phase 0: Design (no product code)
Deliver:
- `docs/PRODUCT.md`
- `docs/ARCHITECTURE.md` (with diagrams)
- `docs/JUDGE_SPEC.md` (contract, pipeline, verdicts, scoring, feedback policy)
- `docs/PROBLEM_PACKAGE_SPEC.md`
- `docs/THREAT_MODEL.md`
- `docs/COST_MODEL.md`
- `docs/LICENSES.md`
- `docs/ROADMAP.md`
- the first ADRs
- a list of open questions, each with your recommendation.

**🛑 STOP. Present a summary to the founder and wait for approval.**

### Phase 1: Judge vertical slice (CLI only, no web UI)
Build:
- the package format and validator
- one complete seed problem with a correct reference and ≥4 flawed references
- the sandboxed runner (with the pluggable backend)
- stages 0–5
- JSON and human-readable reports.

**Acceptance criteria (show evidence for each):**
- Every reference gets its expected verdict. The correct one is `ACCEPTED` 10/10 times with zero flakes.
- **Sandbox smoke tests pass.** Each of these must be blocked or contained:
  - outbound network at runtime
  - a fork bomb
  - attempts to read host files
  - attempts to reach the judge or another submission
  - disk-fill.
- End-to-end judge time and measured cost per run are documented.

**🛑 STOP. Demo it to the founder.**

### Phase 2: Platform MVP
- Web app with auth (email, GitHub, Telegram) and profiles.
- Problem archive.
- Submission by repo URL + SHA, or by archive upload.
- **Live judge progress**, stage by stage, and a verdict report page.
- Timed Sprint contests with a scoreboard and freeze.
- OpenSkill ratings.
- Problem Studio: upload a package, validate it, publish it.
- 3 more seed problems.
- Change-request round (design A).
- uz/ru/en localisation.
- Quotas and anti-abuse.

**🛑 STOP.**

### Phase 3: Differentiators
- Break → Fix marathon with hack verification and root-cause deduplication.
- Hacks feed back into the archive.
- Advisory LLM review (§5.6).
- CR design B experiment.
- Editorials with mistake statistics.
- Streaks, coins and badges.

**🛑 STOP.**

### Phase 4: Recruiter side
- Organisations.
- Private assessments.
- Verified track with walkthroughs.
- Shareable reports.
- Candidate search.
- Pilot with Uzbek IT companies.

**At every stop, report:**
1. What was built.
2. How it was verified: commands plus key output.
3. What is not done or not verified.
4. Risks.
5. Decisions needed from the founder.

---

## 15. Open decisions to raise with the founder (with your recommendation)

1. **First audience: the competitive community, or companies hiring?** (Suggested default: community first. That is where the founder's strength and the content flywheel are. Recruiters come in Phase 4.)
2. **A binary "Accepted", or points?** (Suggested: both. Accepted is the gate; points rank.)
3. **Who implements Change Requests: the contestant, or the platform agent?** (Suggested: the contestant in MVP; the agent as an experiment.)
4. **Any stack, or a curated list for MVP?** (Suggested: any stack via Dockerfile, with allowlisted base images and 2 starter templates.)
5. **Launch market:** Uzbekistan-first (uz/ru/en, Telegram-centric), or global English-first?
6. **Monetisation:** a free tier for individuals; paid company assessments; contest sponsorships; problem-setter and teacher subscriptions (a model RoboContest used).
7. **Final brand name.** "EPIQ BUILD" is the working name.

---

## 16. Reference reading (read before Phase 0)

- BaxBench: https://baxbench.com/ · https://arxiv.org/abs/2502.11844
- BIBIFI: https://arxiv.org/abs/1907.01679 · https://plum-umd.github.io/projects/bibifi.html
- SWE-CI (maintainability through continuous change): https://arxiv.org/abs/2603.03823
- Vibe Code Bench: https://arxiv.org/abs/2603.04601 · WebGen-Bench: https://arxiv.org/abs/2505.03733
- OWASP ASVS 5.0: https://owasp.org/www-project-application-security-verification-standard
- CVE-2025-48757 write-up: https://mattpalmer.io/posts/2025/05/CVE-2025-48757/
- CodeCrafters challenge flow: https://docs.codecrafters.io/challenges/how-challenges-work
- OpenSkill: https://arxiv.org/abs/2401.05451
- LLM-judge reliability: https://arxiv.org/html/2604.27727 · https://arxiv.org/html/2604.16790v1
- Sandboxing overview: https://manveerc.substack.com/p/ai-agent-sandboxing-guide
- Opengrep vs Semgrep licensing: https://semgrep.dev/docs/faq/comparisons/opengrep
- Existing vibe-coding ladders, to understand what *not* to be: https://vibeladder.dev/ · https://coderunna.com/vibe-coding-challenges

**Begin with Phase 0.**
