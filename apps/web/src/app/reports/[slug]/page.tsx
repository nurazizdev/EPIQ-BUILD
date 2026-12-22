import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CheckRow } from "@/components/CheckRow";
import { ScoreMeters } from "@/components/ScoreMeters";
import { OutcomeIcon, VerdictBadge } from "@/components/StatusBadge";
import { GATE_LABELS, STAGES, VERDICTS, formatDate, formatPoints, getReport, reports } from "@/lib/reports";

export const dynamicParams = false;

export function generateStaticParams() {
  return reports.map((r) => ({ slug: r.slug }));
}

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const r = getReport((await params).slug);
  if (!r) return {};
  return {
    title: `${VERDICTS[r.verdict].label}: ${r.solution.name}`,
    description: r.headline,
  };
}

const RUNNER_NAMES: Record<string, string> = {
  "docker-insecure-dev": "the development sandbox",
  e2b: "the production sandbox",
};

export default async function ReportPage({ params }: Props) {
  const r = getReport((await params).slug);
  if (!r) notFound();

  const stages = STAGES.map((s) => ({ ...s, checks: r.checks.filter((c) => c.stage === s.id) })).filter(
    (s) => s.checks.length > 0,
  );
  const passed = r.checks.filter((c) => c.outcome === "PASS").length;
  const cwes = r.verdictDetail.filter((d) => d.startsWith("CWE-"));

  return (
    <div className="container">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link href="/reports/">Reports</Link>
        <span aria-hidden>/</span>
        <span>{r.solution.name}</span>
      </nav>

      <header className="report-head">
        <div className="badges">
          <VerdictBadge verdict={r.verdict} large />
          {cwes.map((c) => (
            <span key={c} className="label">
              {c}
            </span>
          ))}
          <span className="label">{r.verdict}</span>
        </div>
        <h1>{r.headline}</h1>
        <p className="report-meta">
          {r.problem.title} · {r.solution.kind === "correct" ? "correct" : "deliberately flawed"} reference
          solution · judged on {formatDate(r.judgedAt)} in {r.totalSeconds} s on{" "}
          {RUNNER_NAMES[r.runner] ?? r.runner}
        </p>
        {r.solution.flaw ? (
          <p className="callout">
            <strong>What was wrong with it: </strong>
            {r.solution.flaw}
          </p>
        ) : null}
      </header>

      <div className="report-layout">
        <div>
          {stages.map((s) => {
            const ok = s.checks.filter((c) => c.outcome === "PASS").length;
            return (
              <section key={s.id} className="stage" aria-labelledby={`stage-${s.id}`}>
                <div className="stage-head">
                  <div>
                    <h2 id={`stage-${s.id}`}>{s.label}</h2>
                    {s.blurb ? <p>{s.blurb}</p> : null}
                  </div>
                  <span className="stage-count">
                    {ok} of {s.checks.length} passed
                  </span>
                </div>
                {s.checks.map((c) => (
                  <CheckRow key={c.id} check={c} />
                ))}
              </section>
            );
          })}
        </div>

        <aside className="report-aside">
          <div className="card card-pad">
            <p className="aside-title">Points</p>
            <p className="aside-total">
              {formatPoints(r.score.total)} <span>/ 100</span>
            </p>
            <p className="aside-note">The verdict decides acceptance. Points rank solutions in a contest.</p>
            <ScoreMeters score={r.score} />
          </div>
          <div className="card card-pad">
            <p className="aside-title">Pipeline</p>
            <ul className="gates">
              {r.gates.map((g) => (
                <li key={g.gate}>
                  <OutcomeIcon outcome={g.ok ? "PASS" : "FAIL"} />
                  {GATE_LABELS[g.gate] ?? g.gate}
                  <span className="gate-time">{g.seconds.toFixed(1)} s</span>
                </li>
              ))}
              <li>
                <OutcomeIcon outcome={passed === r.checks.length ? "PASS" : "FAIL"} />
                Checks: {passed} of {r.checks.length} passed
              </li>
            </ul>
          </div>
          <p className="scope-note">
            This verdict applies to {r.problem.title} as judged by EPIQ judge 0.1.0. It is evidence against
            this problem&apos;s bar, not a general security certification.
          </p>
        </aside>
      </div>
    </div>
  );
}
