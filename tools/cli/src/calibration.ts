/**
 * Performance calibration (JUDGE_SPEC §7.4, PROBLEM_PACKAGE_SPEC §6 rule 5): which runner classes have a
 * current calibration, which calibration runs are healthy enough to sample, and writing calibration.yaml.
 * Pure functions, so the rules are unit-tested without a sandbox.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Calibration, type ProblemConfig, type Report } from "@epiq/contracts";
import { DEFAULT_PERFORMANCE } from "@epiq/judge-core";

export interface CalibrationStatus {
  /** Performance checks with no calibration entry for the runner class: they SKIP and earn full points. */
  missing: string[];
  /** Entries measured on another package version. */
  stale: { id: string; measuredOn: string }[];
  /** One human-readable line per problem (empty when the calibration is current). */
  messages: string[];
}

export function calibrationStatus(
  perfCheckIds: readonly string[],
  calibration: Calibration | undefined,
  runnerClass: string,
  version: string,
): CalibrationStatus {
  const entries = calibration?.[runnerClass] ?? {};
  const missing = perfCheckIds.filter((id) => !entries[id]);
  const stale = perfCheckIds.flatMap((id) => {
    const e = entries[id];
    return e && e.package_version !== version ? [{ id, measuredOn: e.package_version }] : [];
  });
  const messages = [
    ...(missing.length
      ? [
          `no ${runnerClass} calibration for ${missing.join(", ")}: on ${runnerClass} these performance ` +
            `checks SKIP and every submission gets their points (run \`epiq problem calibrate --runner ${runnerClass}\`)`,
        ]
      : []),
    ...stale.map(
      (s) =>
        `the ${runnerClass} calibration of ${s.id} was measured on package ${s.measuredOn}, now ${version}; ` +
        `recalibrate on ${runnerClass} if the workload or the app under test changed`,
    ),
  ];
  return { missing, stale, messages };
}

export type SampleResult = { ok: true; samples: Record<string, number> } | { ok: false; reason: string };

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The p95 samples one calibration run contributes, or why the run must not be used. During calibration
 * no SLO for this runner class is in force, so the load check SKIPs before its error-rate test: the
 * health of the run is checked here instead. A reference that dropped arrivals or returned errors gives
 * a survivorship-biased p95 (only completed requests count), which would loosen the SLO for everyone.
 */
export function calibrationSamples(
  report: Report,
  opts: { runnerClass: string; performance?: ProblemConfig["performance"] },
): SampleResult {
  if (report.verdict !== "ACCEPTED")
    return { ok: false, reason: `got ${report.verdict} (${report.verdictDetail.join(", ")})` };
  const maxErrorRate = (opts.performance ?? DEFAULT_PERFORMANCE).max_error_rate;
  const samples: Record<string, number> = {};
  for (const ch of report.checks.filter((x) => x.stage === "performance")) {
    // A check limited to other runner classes was never run here: nothing to measure.
    if (ch.runners && !ch.runners.includes(opts.runnerClass)) continue;
    if (ch.outcome !== "PASS" && ch.outcome !== "SKIPPED")
      return { ok: false, reason: `${ch.id} was ${ch.outcome} (${ch.message ?? ""})` };
    const p95 = num(ch.metrics?.["p95Ms"]);
    if (p95 === undefined || p95 <= 0)
      return { ok: false, reason: `${ch.id} reported no usable p95Ms (${ch.message ?? ""})` };
    const errorRate = num(ch.metrics?.["errorRate"]);
    const dropped = num(ch.metrics?.["dropped"]);
    if (errorRate === undefined || dropped === undefined)
      return {
        ok: false,
        reason: `${ch.id} did not report errorRate and dropped, so the run's health is unknown`,
      };
    if (dropped > 0 || errorRate > maxErrorRate)
      return {
        ok: false,
        reason:
          `${ch.id}: the reference was not healthy under load (error rate ${(errorRate * 100).toFixed(2)}% ` +
          `vs limit ${(maxErrorRate * 100).toFixed(2)}%, ${dropped} arrivals dropped, p95 ${p95} ms)`,
      };
    samples[ch.id] = p95;
  }
  return { ok: true, samples };
}

export const median = (v: readonly number[]): number => {
  const s = [...v].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};

/** A warning when the runs disagree a lot (a busy or noisy runner), else null. */
export function spreadWarning(id: string, samples: readonly number[]): string | null {
  const lo = Math.min(...samples);
  const hi = Math.max(...samples);
  return lo > 0 && hi / lo > 1.5
    ? `${id}: samples range from ${lo} to ${hi} ms (×${(hi / lo).toFixed(2)}); the runner may be busy or noisy, consider recalibrating`
    : null;
}

const HEADER = "# Written by `epiq problem calibrate` (JUDGE_SPEC §7.4): reference p95 per runner class.\n";

/**
 * calibration.yaml text with `runnerClass` replaced by these samples. The text is parsed back through the
 * schema before it is returned, so a file that would break every later loadPackage is never written.
 */
export function buildCalibrationFile(
  existing: Calibration,
  runnerClass: string,
  samples: Record<string, readonly number[]>,
  meta: { reference: string; packageVersion: string; measuredAt: string },
): string {
  const round = (x: number) => Math.round(x * 10) / 10;
  const next: Calibration = { ...existing };
  next[runnerClass] = Object.fromEntries(
    Object.entries(samples).map(([id, v]) => [
      id,
      {
        p95_ms: round(median(v)),
        runs: v.length,
        samples: v.map(round),
        reference: meta.reference,
        package_version: meta.packageVersion,
        measured_at: meta.measuredAt,
      },
    ]),
  );
  const text = HEADER + stringifyYaml(next);
  const check = Calibration.safeParse(parseYaml(text) ?? {});
  if (!check.success)
    throw new Error(
      `refusing to write an invalid calibration: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return text;
}
