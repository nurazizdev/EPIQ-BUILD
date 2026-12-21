/**
 * Judging a k6 run for P.load.mixed. Pure, so it is unit-tested without k6.
 *
 * - k6 runs handleSummary() even when setup() throws (grafana/k6#2804), and thresholded sub-metrics are
 *   always in the summary, with zero samples if need be. A setup() abort therefore still leaves a summary
 *   with 0 requests; k6's exit code (107 for a script exception) and stderr tell why (finding C3).
 * - Throughput is completed requests per second of the arrival window, not k6's `rate`, which divides by
 *   the whole run including setup() (finding C6).
 * - Every iteration sends exactly one request. Arrivals k6 started but cut off at gracefulStop
 *   ("interrupted") never produce a sample, so they are counted as failed like dropped arrivals:
 *   scheduled − completed − dropped.
 */
import type { Slo } from "../../../../packages/checker-sdk/src/index.ts";
import { killedMessage, type ToolEnd } from "../lib/tools.ts";

// Sub-metrics restricted to the load scenario (mixed.k6.js declares thresholds on them so k6 computes
// them): setup() requests (registrations with password hashing) are not part of the measured load.
// p95 over non-login requests (see mixed.k6.js: hash cost is a security choice). Logins are reported apart.
export const DURATION = "http_req_duration{scenario:load,kind:api}";
export const LOGIN_DURATION = "http_req_duration{scenario:load,kind:auth}";
export const FAILED = "http_req_failed{scenario:load}";
export const REQS = "http_reqs{scenario:load}";
export const DROPPED = "dropped_iterations"; // absent when nothing was dropped

type K6Values = { "p(95)"?: number; med?: number; count?: number; rate?: number };
export interface K6Summary {
  metrics: Record<string, { values?: K6Values } | undefined>;
}

export interface LoadDecision {
  outcome: "PASS" | "FAIL" | "SKIP" | "INCONCLUSIVE" | "ERROR";
  message: string;
  metrics?: Record<string, number>;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function judgeLoad(input: {
  end: ToolEnd;
  /** null when no summary file was written or it was not JSON. */
  summary: K6Summary | null;
  /** k6's stderr tail, already scrubbed of secrets. */
  stderrTail: string;
  rate: number;
  durationS: number;
  killAfterS: number;
  slo: Slo | null;
}): LoadDecision {
  const { end, summary } = input;
  if (end.kind === "not-started")
    return { outcome: "ERROR", message: `k6 could not be started in the tester: ${end.detail}` };
  if (end.kind === "killed") {
    return {
      outcome: "INCONCLUSIVE",
      message: `${killedMessage("k6", end.signal)}, so the load could not be measured`,
    };
  }
  if (end.kind === "timed-out") {
    // k6 bounds every request (10 s), setup() (60 s) and the scenario's tail (gracefulStop) itself, so an
    // app's slowness alone cannot keep it past our limit: we cannot tell whose fault this is.
    return {
      outcome: "INCONCLUSIVE",
      message: `k6 did not finish within ${input.killAfterS} s although it limits every request itself`,
    };
  }
  const code = end.code;
  if (!summary) {
    if (code === 0)
      return { outcome: "ERROR", message: "k6 exited cleanly but wrote no summary (package bug)" };
    return { outcome: "FAIL", message: `the load test could not run (k6 exit ${code}): ${input.stderrTail}` };
  }

  const v = (name: string) => summary.metrics?.[name]?.values;
  const duration = v(DURATION);
  const failed = v(FAILED);
  const reqs = v(REQS);
  if (!duration || !failed || !reqs)
    return { outcome: "ERROR", message: "k6 summary lacks the scenario sub-metrics (package bug)" };

  const requests = reqs.count ?? 0;
  const dropped = v(DROPPED)?.count ?? 0;
  const scheduled = input.rate * input.durationS;
  const interrupted = Math.max(0, scheduled - requests - dropped);
  const failedRequests = (failed.rate ?? 0) * requests;
  const attempted = requests + dropped + interrupted;
  const metrics = {
    p95Ms: r1(duration["p(95)"] ?? 0),
    medianMs: r1(duration.med ?? 0),
    loginP95Ms: r1(v(LOGIN_DURATION)?.["p(95)"] ?? 0),
    // A request the app never got to (dropped arrival) or never finished in time (interrupted at the end)
    // is as failed as a 5xx.
    errorRate:
      attempted > 0
        ? Math.round(((failedRequests + dropped + interrupted) / attempted) * 10_000) / 10_000
        : 1,
    requests,
    dropped,
    interrupted,
    rps: r1(requests / input.durationS),
  };

  if (requests === 0 && code !== 0 && code !== 99) {
    // setup() threw (k6 exit 107) or timed out: e.g. registration or deposits failed. The functional
    // checks cover those features; here there is no load result to judge.
    return {
      outcome: "FAIL",
      message: `the load test could not start (k6 exit ${code}): ${input.stderrTail}`,
      metrics,
    };
  }
  const seen =
    `p95 ${metrics.p95Ms} ms (logins apart: ${metrics.loginP95Ms} ms), error rate ` +
    `${(metrics.errorRate * 100).toFixed(2)}%, ${requests} requests (${metrics.rps}/s)` +
    (dropped > 0 ? `, ${dropped} more dropped because the app couldn't keep up` : "") +
    (interrupted > 0 ? `, ${interrupted} still unanswered when the test ended` : "");
  if (requests === 0) return { outcome: "FAIL", message: `no request completed (${seen})`, metrics };
  const slo = input.slo;
  if (!slo) {
    return {
      outcome: "SKIP",
      message: `no performance calibration for this runner class; measured ${seen}`,
      metrics,
    };
  }
  if (metrics.errorRate > slo.maxErrorRate) {
    return {
      outcome: "FAIL",
      message: `error rate ${(metrics.errorRate * 100).toFixed(2)}% is over the ${(slo.maxErrorRate * 100).toFixed(2)}% limit (${seen})`,
      metrics,
    };
  }
  if (metrics.p95Ms > slo.p95Ms) {
    // sloRatio drives partial points: full at the SLO, none at 2× (JUDGE_SPEC §7.3).
    const sloRatio = Math.round((metrics.p95Ms / slo.p95Ms) * 1000) / 1000;
    return {
      outcome: "FAIL",
      message: `p95 ${metrics.p95Ms} ms is over the ${slo.p95Ms} ms SLO (${slo.basis}); ${seen}`,
      metrics: { ...metrics, sloRatio },
    };
  }
  return { outcome: "PASS", message: `${seen}; SLO p95 ≤ ${slo.p95Ms} ms (${slo.basis})`, metrics };
}
