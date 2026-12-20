/**
 * Relative performance SLOs (JUDGE_SPEC §7.4): a check's p95 limit is max(floor, k × the correct
 * reference's p95), measured on the same runner class. Hardware differs between runners, so a calibration
 * from one runner class never applies to another; without one, there is no SLO and the check skips.
 */
import type { Calibration, ProblemConfig, Slo } from "@epiq/contracts";

export const DEFAULT_PERFORMANCE = { k: 3, floor_p95_ms: 200, max_error_rate: 0.01 } as const;

export function computeSlos(
  problem: ProblemConfig,
  calibration: Calibration | undefined,
  runnerClass: string,
): Record<string, Slo> {
  const perf = problem.performance ?? DEFAULT_PERFORMANCE;
  const out: Record<string, Slo> = {};
  for (const [checkId, entry] of Object.entries(calibration?.[runnerClass] ?? {})) {
    const relative = perf.k * entry.p95_ms;
    const p95Ms = Math.max(perf.floor_p95_ms, relative);
    out[checkId] = {
      p95Ms: Math.round(p95Ms * 10) / 10,
      maxErrorRate: perf.max_error_rate,
      basis:
        relative >= perf.floor_p95_ms
          ? `${perf.k} × reference p95 ${entry.p95_ms} ms on ${runnerClass}`
          : `floor ${perf.floor_p95_ms} ms (${perf.k} × reference p95 ${entry.p95_ms} ms on ${runnerClass} is lower)`,
    };
  }
  return out;
}
