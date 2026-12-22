import type { Evidence, ViewCheck } from "@/lib/types";
import { OutcomeIcon } from "./StatusBadge";

const METRIC_LABELS: Record<string, { label: string; format: (n: number) => string }> = {
  p95Ms: { label: "p95 latency", format: (n) => `${n} ms` },
  medianMs: { label: "median", format: (n) => `${n} ms` },
  loginP95Ms: { label: "login p95", format: (n) => `${n} ms` },
  errorRate: { label: "error rate", format: (n) => `${(n * 100).toFixed(2)}%` },
  requests: { label: "requests", format: (n) => n.toLocaleString("en-US") },
  rps: { label: "achieved rate", format: (n) => `${n}/s` },
  dropped: { label: "dropped", format: (n) => n.toLocaleString("en-US") },
  testCases: { label: "generated requests", format: (n) => n.toLocaleString("en-US") },
  uniqueFailures: { label: "distinct failures", format: (n) => String(n) },
  operationsTested: { label: "operations covered", format: (n) => String(n) },
};

function Metrics({ metrics }: { metrics: Record<string, number> }) {
  const shown = Object.entries(metrics).filter(([k]) => k in METRIC_LABELS);
  if (shown.length === 0) return null;
  return (
    <div className="metrics">
      {shown.map(([k, v]) => {
        const m = METRIC_LABELS[k]!;
        return (
          <span key={k}>
            {m.label} <b>{m.format(v)}</b>
          </span>
        );
      })}
    </div>
  );
}

function EvidenceView({ evidence }: { evidence: Evidence }) {
  if (evidence.kind === "contract") {
    return (
      <div className="check-body-evidence">
        <p className="evidence-title">Evidence</p>
        <ul className="exchanges" style={{ marginTop: 10 }}>
          {evidence.failures.map((f) => (
            <li key={f.code} className="check-observed">
              <span className="label">{f.code}</span> {f.title}: {f.operations.join(", ")}
            </li>
          ))}
        </ul>
        {evidence.reproduction ? (
          <>
            <p className="omitted" style={{ margin: "14px 0 8px" }}>
              The fuzzer&apos;s own report, with a <code>curl</code> command that reproduces each failure:
            </p>
            <pre className="repro">{evidence.reproduction}</pre>
          </>
        ) : null}
      </div>
    );
  }
  return (
    <div className="check-body-evidence">
      <p className="evidence-title">Evidence</p>
      {evidence.omitted > 0 ? (
        <p className="omitted" style={{ margin: "6px 0 10px" }}>
          The last {evidence.exchanges.length} of {evidence.omitted + evidence.exchanges.length} requests the
          check made. The earlier ones set up users and wallets.
        </p>
      ) : (
        <p className="omitted" style={{ margin: "6px 0 10px" }}>
          Every request the check made, in order.
        </p>
      )}
      <ol className="exchanges">
        {evidence.exchanges.map((x, i) => (
          <li key={i} className="exchange">
            <div className="exchange-line">
              <span className="method">{x.method}</span>
              <span className="path" title={x.path}>
                {x.path}
              </span>
              <span className="code">{x.status}</span>
            </div>
            {x.request ? (
              <pre>
                <b>request </b>
                {x.request}
              </pre>
            ) : null}
            {x.response ? (
              <pre>
                <b>response </b>
                {x.response}
              </pre>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function CheckRow({ check }: { check: ViewCheck }) {
  const failed = check.outcome === "FAIL";
  const hasBody = Boolean(
    check.message || check.publicMessage || check.evidence || check.metrics || check.cwe,
  );
  const summary = (
    <>
      <OutcomeIcon outcome={check.outcome} />
      <span className="check-title">{check.title}</span>
      <span className="check-labels">
        {check.cwe ? <span className="label">{check.cwe}</span> : null}
        <span className="check-time">{check.seconds.toFixed(1)} s</span>
      </span>
    </>
  );
  if (!hasBody) {
    return (
      <div className="check">
        <div className="check-static">{summary}</div>
      </div>
    );
  }
  return (
    <details className={`check${failed ? " is-fail" : ""}`} open={failed}>
      <summary>{summary}</summary>
      <div className="check-body">
        {check.publicMessage ? <p className="check-explain">{check.publicMessage}</p> : null}
        {check.message ? (
          <p className="check-observed">
            {failed ? "What the judge saw: " : ""}
            {check.message}
          </p>
        ) : null}
        {check.metrics ? <Metrics metrics={check.metrics} /> : null}
        {check.cwe || check.severity || check.asvs ? (
          <div className="check-refs">
            {check.severity ? <span className="label">severity: {check.severity}</span> : null}
            {check.cwe ? <span className="label">{check.cwe}</span> : null}
            {check.asvs ? <span className="label">ASVS {check.asvs}</span> : null}
            <span className="label">{check.id}</span>
          </div>
        ) : null}
        {check.evidence ? <EvidenceView evidence={check.evidence} /> : null}
      </div>
    </details>
  );
}
