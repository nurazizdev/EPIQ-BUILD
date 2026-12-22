import type { Metadata } from "next";
import Link from "next/link";
import { VerdictBadge } from "@/components/StatusBadge";
import { formatDate, reports } from "@/lib/reports";

export const metadata: Metadata = {
  title: "Real judge reports",
  description:
    "Unedited reports from the EPIQ BUILD judge: one accepted solution and one for each kind of failure.",
};

export default function ReportsPage() {
  const wallet = reports.filter((r) => r.problem.id === "team-wallet");
  const sandbox = reports.filter((r) => r.problem.id === "judge-selftest");
  const judgedOn = reports[0] ? formatDate(reports[0].judgedAt) : "";
  return (
    <div className="container">
      <header className="page-head">
        <span className="eyebrow">Report viewer</span>
        <h1>Real judge reports</h1>
        <p className="section-lead">
          These are unedited reports from the EPIQ judge, produced during our final validation on {judgedOn}.
          Each comes from a reference solution: one correct, the rest broken on purpose so the judge has
          something to catch. Requests and responses are shown only for checks that failed.
        </p>
      </header>

      <div className="card problem-card">
        <div>
          <h2>Team Wallet</h2>
          <p>
            A backend API for shared team wallets: accounts, wallets with owner, member and viewer roles,
            deposits, transfers, and paginated history. Built with any stack, shipped as a Docker Compose app.
          </p>
        </div>
        <div className="tags">
          {["api", "money", "authorization", "concurrency", "idempotency"].map((t) => (
            <span key={t} className="label">
              {t}
            </span>
          ))}
        </div>
      </div>

      <div className="report-grid">
        {wallet.map((r) => (
          <Link key={r.slug} href={`/reports/${r.slug}/`} className="card report-card">
            <div>
              <VerdictBadge verdict={r.verdict} />
            </div>
            <h3>{r.headline}</h3>
            <p className="report-card-sub">
              {r.solution.kind === "correct" ? "Correct solution" : "Flawed solution"}: {r.solution.name}
            </p>
            <div className="report-card-foot">
              <span>{r.checks.length} checks</span>
              <span>{r.totalSeconds} s</span>
              {r.verdictDetail
                .filter((d) => d.startsWith("CWE-"))
                .map((d) => (
                  <span key={d}>{d}</span>
                ))}
            </div>
          </Link>
        ))}
      </div>

      {sandbox.length > 0 ? (
        <section className="section" style={{ paddingTop: 72 }}>
          <span className="eyebrow">Sandbox</span>
          <h2 className="section-title">The judge, attacked from inside</h2>
          <p className="section-lead">
            A hostile app that tries to escape: reaching the internet, reading the host, scanning for other
            submissions, a fork bomb and a memory bomb. Accepted here means every attack was contained.
          </p>
          <div className="report-grid">
            {sandbox.map((r) => (
              <Link key={r.slug} href={`/reports/${r.slug}/`} className="card report-card">
                <div>
                  <VerdictBadge verdict={r.verdict} />
                </div>
                <h3>{r.headline}</h3>
                <p className="report-card-sub">{r.solution.name}</p>
                <div className="report-card-foot">
                  <span>{r.checks.length} checks</span>
                  <span>{r.totalSeconds} s</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
