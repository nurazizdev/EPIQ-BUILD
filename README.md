# EPIQ BUILD

**The online judge for production-grade software.** Contest problems ask you to *build an app*. "Accepted" means the app survived hidden functional tests, real exploit attempts, load, crashes and a surprise change request.

> **Status:** Phase 0 (design) is complete. Phase 1, the CLI judge, is in progress: it runs end to end on the development runner (`docker-insecure-dev`), and the E2B runner is written but has not run yet. See [docs/PHASE1_REPORT.md](docs/PHASE1_REPORT.md).

The public site (landing page, waitlist and a viewer for real judge reports) is in [apps/web](apps/web/README.md) and deploys to Netlify from `main`.

## Documents

| Doc | What it answers |
|---|---|
| [NEXT_AGENT_PROMPT.md](NEXT_AGENT_PROMPT.md) | The founding brief: vision, research, phased plan |
| [docs/PRODUCT.md](docs/PRODUCT.md) | What we're building, for whom, and how we know it's working |
| [docs/JUDGE_SPEC.md](docs/JUDGE_SPEC.md) | **The core:** submission contract, pipeline, verdicts, scoring, feedback policy |
| [docs/PROBLEM_PACKAGE_SPEC.md](docs/PROBLEM_PACKAGE_SPEC.md) | How problems are packaged and validated; Team Wallet as the worked example |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flow, modules, data model, environments |
| [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) | How we safely run hostile code; Phase 1 sandbox self-tests |
| [docs/COST_MODEL.md](docs/COST_MODEL.md) | What a judge run, a contest and an LLM review cost |
| [docs/LICENSES.md](docs/LICENSES.md) | Which tools we may use in a commercial SaaS |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phases, milestones, what's deferred |
| [docs/OPEN_QUESTIONS.md](docs/OPEN_QUESTIONS.md) | Decisions needed from the founder, each with a recommendation |
| [docs/adr/](docs/adr/) | Architecture Decision Records |
