import Link from "next/link";
import { ArrowIcon, TickIcon } from "@/components/icons";
import { OutcomeIcon, VerdictBadge } from "@/components/StatusBadge";
import { WaitlistForm } from "@/components/WaitlistForm";
import { getReport, reports } from "@/lib/reports";

const STEPS = [
  {
    title: "Builds and boots it",
    body: "Push a repository with a Docker Compose file, in any language and framework. We build it in a sandbox, give it a fresh database and cut off its network before testing.",
  },
  {
    title: "Checks the contract",
    body: "Thousands of generated requests check every response against the published OpenAPI spec, including inputs your own tests never tried.",
  },
  {
    title: "Runs hidden tests",
    body: "Functional tests check what the problem asks for: the main flows, the edge cases and the rules.",
  },
  {
    title: "Attacks it",
    body: "Real exploits, not a scanner: reading another user's data, forged tokens, SQL injection, negative amounts, mass assignment. Each one either works or it doesn't.",
  },
  {
    title: "Breaks it",
    body: "We kill your app in the middle of a transfer, stall its database, retry requests and race parallel transfers. The money must still add up.",
  },
  {
    title: "Loads it",
    body: "A steady 100 requests per second, with latency measured against a limit calibrated on a reference solution.",
  },
];

function HeroPreview() {
  const r = getReport("idor");
  if (!r) return null;
  const pick = [
    "C.contract.openapi",
    "F3.transfers.basic",
    "S.authz.read-foreign-wallet",
    "S.injection.sql",
    "R.race.double-spend",
    "P.load.mixed",
  ];
  const checks = pick.map((id) => r.checks.find((c) => c.id === id)).filter((c) => c !== undefined);
  return (
    <Link href={`/reports/${r.slug}/`} className="card verdict-preview" aria-label="Open this report">
      <div className="verdict-preview-head">
        <VerdictBadge verdict={r.verdict} />
        <h3>{r.headline}</h3>
        <p className="verdict-preview-meta">
          {r.problem.title} · {r.checks.length} checks · judged in {r.totalSeconds} s
        </p>
      </div>
      <ul className="mini-checks">
        {checks.map((c) => (
          <li key={c.id} className={c.outcome === "FAIL" ? "is-fail" : undefined}>
            <OutcomeIcon outcome={c.outcome} />
            <span>{c.title}</span>
            {c.outcome === "FAIL" && c.cwe ? <span className="label mini-cwe">{c.cwe}</span> : null}
          </li>
        ))}
      </ul>
      <div className="verdict-preview-foot">
        See the requests that proved it <ArrowIcon size={14} />
      </div>
    </Link>
  );
}

export default function Home() {
  const verdictExamples = reports.filter((r) => r.problem.id === "team-wallet");
  return (
    <div className="container">
      <section className="hero">
        <div>
          <span className="eyebrow">Software engineering, judged</span>
          <h1>Prove you can ship software that survives production.</h1>
          <p className="hero-lead">
            On EPIQ BUILD the problem is an app. Build it with any stack and any AI tools. Our judge builds
            it, attacks it, crashes it and puts it under load. It&apos;s accepted only if it holds up.
          </p>
          <div className="hero-actions">
            <Link href="#waitlist" className="btn btn-primary">
              Join the waitlist
            </Link>
            <Link href="/reports/" className="btn btn-ghost">
              See real verdicts
            </Link>
          </div>
          <p className="hero-note">The judge works today. The platform is next.</p>
        </div>
        <HeroPreview />
      </section>

      <section className="section" id="how">
        <span className="eyebrow">How it works</span>
        <h2 className="section-title">One push. Six ways to find out whether it&apos;s ready.</h2>
        <p className="section-lead">
          Passing the happy path isn&apos;t enough. The judge treats your app the way production would.
        </p>
        <div className="steps">
          {STEPS.map((s, i) => (
            <div key={s.title} className="card step">
              <span className="step-num">0{i + 1}</span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="section">
        <span className="eyebrow">Verdicts</span>
        <h2 className="section-title">A verdict you can learn from, not just a red cross.</h2>
        <p className="section-lead">
          Every failure comes with a plain explanation, the weakness it maps to and the exact requests that
          proved it. These are real reports from our first problem, Team Wallet.
        </p>
        <div className="verdict-list">
          {verdictExamples.map((r) => (
            <Link key={r.slug} href={`/reports/${r.slug}/`} className="card verdict-item">
              <div>
                <VerdictBadge verdict={r.verdict} />
              </div>
              <p>{r.headline}</p>
              <div className="verdict-item-foot">
                <span>{r.solution.name}</span>
                <span>
                  Read the report <ArrowIcon size={12} />
                </span>
              </div>
            </Link>
          ))}
        </div>
      </section>

      <section className="section" id="companies">
        <span className="eyebrow">Who it&apos;s for</span>
        <h2 className="section-title">A signal that algorithm puzzles stopped giving.</h2>
        <div className="audiences">
          <div className="card audience">
            <h3>For builders</h3>
            <p>Show what you can actually ship.</p>
            <ul className="ticks">
              <li>
                <TickIcon />
                Solve realistic problems end to end: an API, a database, real users and real money.
              </li>
              <li>
                <TickIcon />
                Get the verdict a senior engineer would give, with the requests that broke your app.
              </li>
              <li>
                <TickIcon />
                Use any stack and any AI tools. We judge the result, not how you typed it.
              </li>
              <li>
                <TickIcon />
                <span>
                  Build a profile across security, reliability and performance.
                  <span className="soon">Planned</span>
                </span>
              </li>
            </ul>
          </div>
          <div className="card audience">
            <h3>For hiring teams</h3>
            <p>See how candidates build when it matters.</p>
            <ul className="ticks">
              <li>
                <TickIcon />
                Find engineers who get authorization, concurrency and failure right, not just puzzles.
              </li>
              <li>
                <TickIcon />
                Every verdict is reproducible, with evidence anyone on your team can read.
              </li>
              <li>
                <TickIcon />
                <span>
                  Private assessments on problems you choose.
                  <span className="soon">Planned</span>
                </span>
              </li>
              <li>
                <TickIcon />
                Join the waitlist as a hiring team to help shape it.
              </li>
            </ul>
          </div>
        </div>
      </section>

      <section className="section">
        <span className="eyebrow">Tested first</span>
        <h2 className="section-title">We judged the judge before judging anyone.</h2>
        <p className="section-lead">
          Every problem ships with correct solutions and deliberately broken ones. The judge must accept the
          first and catch each flaw for the right reason, every time.
        </p>
        <div className="kpis">
          <div className="kpi">
            <div className="kpi-label">Checks per run</div>
            <div className="kpi-value">25</div>
            <div className="kpi-note">on Team Wallet</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Expected verdicts</div>
            <div className="kpi-value">21 of 21</div>
            <div className="kpi-note">correct and flawed solutions</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Correct solutions accepted</div>
            <div className="kpi-value">27 of 27</div>
            <div className="kpi-note">repeated runs, no retries</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Time to verdict</div>
            <div className="kpi-value">~100 s</div>
            <div className="kpi-note">per full run</div>
          </div>
        </div>
        <p className="fine-print">
          Results from our development sandbox on December 21, 2026. The production sandbox, where every
          submission runs in its own isolated machine, is being brought up next.
        </p>
      </section>

      <section className="card waitlist" id="waitlist">
        <div>
          <span className="eyebrow">Waitlist</span>
          <h2>Be first in when the first problems open.</h2>
          <p className="waitlist-lead">
            Builders get early access to practice problems and the first contests. Hiring teams get a say in
            how assessments work.
          </p>
        </div>
        <WaitlistForm />
      </section>
    </div>
  );
}
