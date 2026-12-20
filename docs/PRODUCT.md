# Product: EPIQ BUILD

> **Status:** Draft v0.1 (Phase 0). Working name "EPIQ BUILD".

## 1. One sentence

**A competitive platform where the problems are "build this app", and "Accepted" means your app survived real attacks, load, crashes and a surprise change request.**

## 2. Why now

- AI made *building* cheap. It didn't make building *well* cheap.
  - BaxBench: the best models write a working backend only ~60% of the time, and about half of those working backends can be exploited.
  - Veracode: ~45% of AI-generated code fails security tests.
  - CVE-2025-48757: 10% of scanned AI-built apps exposed their databases.
- Algorithmic contests have lost their signal: AI solves the problems, and they measure little of the actual job.
- Hiring is moving toward "AI allowed, judge the outcome" (HackerRank and CodeSignal agentic assessments, Canva, Meta). Nobody yet gives a **trustworthy, comparable, production-quality** signal.
- The founder ran RoboContest.uz for 5 years and knows how to build a contest community: ratings, rounds, editorials, streaks, problem setters.

## 3. Positioning

**"The online judge for production-grade software."**

| | Vibe-coding ladders (VibeLadder, CodeRunna, hackathons) | Assessment vendors (HackerRank, CodeSignal) | **EPIQ BUILD** |
|---|---|---|---|
| Judges | looks, UX, "it loads" | short tasks for an employer | **security, reliability, maintainability**, by executing attacks |
| Format | showcase, weekly ladder | private tests | **open competitive sport** plus (later) private assessments |
| Signal | subjective | per-employer | **comparable rating plus a per-dimension skill profile** |

## 4. Users

| Persona | Wants | First phase served |
|---|---|---|
| **Builder-competitor**: student or junior developer, often a former competitive programmer, uses AI tools daily | Prove real skill, learn security the hard way, climb a rating, win prizes | 2 |
| **Experienced developer** | A credible signal beyond LeetCode; sharp, fun challenges | 2 |
| **Problem setter / teacher** | Create problems, run class contests, see where students fail | 2 (Studio) |
| **Recruiter / hiring manager** | Verified evidence that a candidate ships secure, reliable code with AI | 4 |
| **Sponsor company** | Brand reach plus a hiring pipeline through sponsored contests | 4 |

## 5. Core loop

```mermaid
flowchart LR
  A[Pick a problem] --> B[Build with any AI tools]
  B --> C[Run public tests locally<br/>epiq judge]
  C --> D[Push / submit]
  D --> E[Watch live judging]
  E --> F{Verdict}
  F -- Accepted --> G[Points, rating, badge<br/>read the editorial]
  F -- Breach / failure --> H[Report: what failed and why]
  H --> B
  G --> I[Change request round<br/>prove it's maintainable]
```

## 6. What users see

- **Verdicts in familiar CP style**, re-imagined for apps: `ACCEPTED`, `SECURITY_BREACH (CWE-639)`, `RELIABILITY_FAILURE`, `WRONG_BEHAVIOR`, `PERFORMANCE_LIMIT_EXCEEDED`, `REGRESSION`… (full list in [JUDGE_SPEC.md](JUDGE_SPEC.md)).
- **A report a junior developer can learn from:** for each failure, what an attacker did, why it worked (CWE and OWASP ASVS references) and how to fix that class of bug. Full details appear after the contest.
- **Live judging progress**, stage by stage (build → boot → functional → security → reliability). This is the RoboContest "judging…" moment, made more dramatic.

## 7. Formats and features by phase

| Feature | Phase |
|---|---|
| Problem archive with Practice mode (FULL judging, quotas) | 2 |
| **Sprint contests**: 2–3 hours, one problem with subtasks plus a change request; pretests during, system tests after | 2 |
| Scoreboard with freeze; OpenSkill rating; divisions | 2 |
| Problem Studio (upload a package, validate, publish) | 2 |
| Local CLI with public tests | 1–2 |
| **Marathon: Build → Break → Fix** (contestants hack each other's apps) | 3 |
| Editorials with anonymised mistake statistics ("61% failed the IDOR test") | 3 |
| Streaks, coins, badges (*Unbroken*, *Breaker*), carried over from RoboContest mechanics | 3 |
| Advisory AI code review (quality points) | 3 |
| Organisations, private assessments, verified track with walkthroughs, recruiter search | 4 |

## 8. Success metrics (MVP, Phase 2)

| Metric | Target |
|---|---|
| **Judge correctness:** reference solutions get their expected verdicts | 100% (a release blocker) |
| `JUDGE_ERROR` rate | < 1% of runs |
| Time to verdict, p50 | PRETEST < 6 min, FULL < 15 min |
| Activation: signups who receive a first verdict within 7 days | > 40% |
| Contest completion: registrants who submit at least once | > 60% |
| D30 retention of contest participants | > 25% |
| Cost per monthly active user | < $1 |

## 9. Non-goals (for now)

- Mobile and desktop apps (they need emulator farms; see the roadmap).
- Judging visual design or aesthetics.
- A general "security certification". An Accepted result is scoped to one problem's bar.
- Hosting contestants' apps publicly.
- Banning AI tools. AI is expected; **we rank the human + AI system.**

## 10. Biggest product risks

| Risk | Mitigation |
|---|---|
| **Judge credibility.** One false Accepted or false breach costs trust. | Reference-solution validation, positive-control/attack pairs, public appeals, transparent reports |
| **Problem-authoring throughput.** One problem takes days, not hours. | Shared checker library; auto-generated authorization checks from OpenAPI ownership annotations (Phase 2); a setter community and payouts later |
| **Cost spikes during contests** | Pretests and system tests, quotas, fair queueing (COST_MODEL) |
| **AI gets good at security, so problems get "too easy"** | Fine: we measure the outcome. Problems escalate (multi-tenant, distributed, change-heavy), and hacks from Break-it rounds keep the archive hard. |
| **Cold start of the community** | Launch on the founder's RoboContest network and the Uzbek IT community (IT Park, universities) |
