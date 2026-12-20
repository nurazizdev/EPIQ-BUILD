# Open Questions for the Founder

> Each question has a recommendation. **Questions 1–4 block Phase 1.** The rest can be settled during Phase 1 or before Phase 2.

## Blocking Phase 1 (✅ all four approved by the founder on 2026-12-19)

| # | Question | Recommendation | Why |
|---|---|---|---|
| 1 | **Approve E2B as the Phase 1 sandbox provider?** | **Yes.** Create an E2B account (Hobby, $100 free credit). Upgrade to Pro ($150/month) only before public contests. | Managed Firecracker microVMs with Docker inside and per-sandbox egress control. Phase 1 should fit in the free credit. Self-hosting would add weeks of infrastructure work first. ([ADR-0005](adr/0005-runner-abstraction-e2b-first.md)) |
| 2 | **Team Wallet as the Phase 1 problem?** | **Yes.** | It exercises every judge stage, including the concurrency and durability failures that "vibe judges" can't see. ([ADR-0008](adr/0008-phase1-seed-problem-team-wallet.md)) |
| 3 | **Reference solutions in which languages?** | **TypeScript (correct and all flawed) plus Python (correct only).** | Two stacks prove the judge is stack-agnostic, which is the core promise. |
| 4 | **Local development setup:** may I install Docker Engine inside your WSL2 Ubuntu and raise its memory limit? | **Yes:** Docker Engine in WSL2 (not Docker Desktop) and `.wslconfig` memory set to about 10 GB. | Needed for the `docker-insecure-dev` backend and for running public tests locally. Your WSL2 already has `/dev/kvm`. |

## Before Phase 2

| # | Question | Recommendation |
|---|---|---|
| 5 | **First audience: competitors or companies?** | **Competitors first** (contests, archive, rating). Your RoboContest strength is community, and community generates the content and data recruiters will later pay for. |
| 6 | **Launch market and languages** | **Uzbekistan and Central Asia first, in uz/ru/en, Telegram-centric** (Telegram login, contest announcements through a bot). The judge and the docs are English-first, so global expansion stays cheap. |
| 7 | **Monetisation** | **Free for individuals** with quotas; **paid company assessments** (Phase 4); **contest sponsorships**; **teacher and setter subscriptions**, as RoboContest did. Don't charge contestants for the MVP. |
| 8 | **Is the Compose Profile acceptable?** It is restricted compose with judge-provided databases, a small deviation from the brief's "any `docker compose up`". | **Accept.** It's safer, it makes database checks possible, and it costs contestants little. ([ADR-0003](adr/0003-contract-based-judging-compose-profile.md)) |
| 9 | **Brand name** | Keep "EPIQ BUILD" as the working name. Check the domain and trademark before Phase 2 branding. |
| 10 | **Legal entity and jurisdiction** for the terms and privacy policy | Decide before any public launch. It affects data residency, sending code to an LLM provider, and the rules for prize contests. |
| 11 | **Who writes problems after the seed set?** | You plus 1–2 trusted setters from the RoboContest community, paid per published problem. Problem Studio makes this scalable in Phase 2. |
| 12 | **Sprint ranking: the last pretest-passing submission, or one the contestant selects?** Only one submission gets the full system test after a contest. | **Last pretest-passing by default, with an optional "select final" button** that the contestant can use until the contest ends. It's familiar from Codeforces, and it stops someone losing points because a last-minute commit was worse. |
