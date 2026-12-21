/**
 * VerdictEngine: a pure function of gate results + scored checks + problem scoring (JUDGE_SPEC §7).
 * No I/O. Same code runs in the CLI and the judge worker, so local and production verdicts match.
 */
import {
  VERDICT_PRECEDENCE,
  type GateResult,
  type ProblemConfig,
  type ScoreBreakdown,
  type ScoredCheck,
  type Severity,
  type SubmissionMode,
  type Verdict,
} from "@epiq/contracts";

export interface VerdictInput {
  mode: SubmissionMode;
  gates: readonly GateResult[];
  checks: readonly ScoredCheck[];
  problem: Pick<ProblemConfig, "scoring" | "subtasks">;
}

export interface VerdictOutput {
  verdict: Verdict;
  detail: string[];
  score: ScoreBreakdown;
  /**
   * Checks that ended ERROR (judge-side) although the verdict was decided anyway, by a proven blocking
   * FAIL or because they are non-blocking. Empty for JUDGE_ERROR, whose `detail` already lists them.
   * A platform may rejudge such runs; their score already ignores the errored checks.
   */
  erroredChecks: string[];
}

const GATE_VERDICT = { intake: "REJECTED", build: "BUILD_FAILED", boot: "BOOT_FAILED" } as const;

export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 10, high: 6, medium: 3, low: 1 };

export const ZERO_SCORE: ScoreBreakdown = {
  total: 0,
  functional: 0,
  security: 0,
  reliability: 0,
  performance: 0,
  quality: 0,
};

export function computeVerdict(input: VerdictInput): VerdictOutput {
  const failedGate = input.gates.find((g) => !g.ok);
  if (failedGate) {
    return {
      verdict: GATE_VERDICT[failedGate.gate],
      detail: failedGate.message ? [failedGate.message] : [],
      score: ZERO_SCORE,
      erroredChecks: [],
    };
  }

  // Quality checks are advisory (JUDGE_SPEC §5 stage 6, "points only"): whatever their outcome, and even
  // when a package marks one blocking by mistake, they never decide a verdict.
  const blocking = input.checks.filter((c) => c.blocking && c.stage !== "quality");
  const judgeErrors = blocking.filter((c) => c.outcome === "ERROR");

  // Each blocking failure proposes a verdict; the most important one becomes the headline.
  const proposals = new Map<Verdict, ScoredCheck[]>();
  const propose = (v: Verdict, c: ScoredCheck) => proposals.set(v, [...(proposals.get(v) ?? []), c]);

  // A proven FAIL stands on its own, so judge-side ERRORs elsewhere never erase it (a slow or hostile
  // app must not turn its own SECURITY_BREACH into a no-fault JUDGE_ERROR).
  for (const c of blocking) {
    const v = c.outcome === "FAIL" ? verdictForFailure(c, input.mode) : null;
    if (v) propose(v, c);
  }

  // Without a proven FAIL, a blocking ERROR leaves the run undecided. INCONCLUSIVE is not proof: the
  // judge-side fault may be what broke the positive control (e.g. a database left paused).
  if (proposals.size === 0 && judgeErrors.length > 0) {
    return {
      verdict: "JUDGE_ERROR",
      detail: judgeErrors.map((c) => c.id),
      score: ZERO_SCORE,
      erroredChecks: [],
    };
  }

  for (const c of blocking) {
    if (c.outcome === "INCONCLUSIVE") {
      // The positive control failed: the feature is broken, so we cannot call it secure or reliable.
      propose(isRegression(c, input.mode) ? "REGRESSION" : "WRONG_BEHAVIOR", c);
    }
  }

  const verdict = VERDICT_PRECEDENCE.find((v) => proposals.has(v)) ?? "ACCEPTED";
  const culprits = proposals.get(verdict) ?? [];
  const detail =
    verdict === "SECURITY_BREACH"
      ? [...new Set(culprits.map((c) => c.cwe ?? c.id))]
      : culprits.map((c) => c.id);

  return {
    verdict,
    detail,
    score: computeScore(input.checks, input.problem),
    erroredChecks: input.checks.filter((c) => c.outcome === "ERROR").map((c) => c.id),
  };
}

function isRegression(c: ScoredCheck, mode: SubmissionMode): boolean {
  return mode === "CHANGE_REQUEST" && c.origin === "base";
}

function verdictForFailure(c: ScoredCheck, mode: SubmissionMode): Verdict | null {
  switch (c.stage) {
    case "security":
      return "SECURITY_BREACH";
    case "reliability":
      return "RELIABILITY_FAILURE";
    case "functional":
      return isRegression(c, mode) ? "REGRESSION" : "WRONG_BEHAVIOR";
    case "contract":
      return "CONTRACT_VIOLATION";
    case "performance":
      return "PERFORMANCE_LIMIT_EXCEEDED";
    case "quality":
      // Never reached (quality checks are filtered out above); advisory checks never propose a verdict.
      return null;
  }
}

/**
 * Points (JUDGE_SPEC §7.3). Buckets with no applicable checks award full points, so missing tooling
 * never penalises a contestant. SKIPPED checks are not applicable: they are excluded from numerator and
 * denominator. So are ERRORs of checks that cannot decide the verdict (non-blocking or quality): a
 * judge-side failure must not cost an ACCEPTED contestant points. A blocking ERROR only reaches scoring
 * when a proven FAIL already decided a non-ACCEPTED verdict; it keeps 0 credit, so an app that crashes
 * the harness (e.g. with a huge response) cannot turn an errored bucket into full points.
 * The same rule holds for functional subtasks: a subtask without an applicable check is left out.
 */
export function computeScore(
  checks: readonly ScoredCheck[],
  problem: Pick<ProblemConfig, "scoring" | "subtasks">,
): ScoreBreakdown {
  const base = checks.filter((c) => c.origin === "base");
  const w = problem.scoring;

  const functional = scoreFunctional(
    base.filter((c) => c.stage === "functional"),
    problem.subtasks,
    w.functional,
  );
  const security = weighted(
    base.filter((c) => c.stage === "security"),
    (c) => SEVERITY_WEIGHT[c.severity ?? "low"],
    w.security,
  );
  const reliability = weighted(
    base.filter((c) => c.stage === "reliability"),
    () => 1,
    w.reliability,
  );
  const performance = weighted(
    base.filter((c) => c.stage === "performance"),
    () => 1,
    w.performance,
    performanceCredit,
  );
  const quality = weighted(
    base.filter((c) => c.stage === "quality"),
    () => 1,
    w.quality,
  );

  const round = (n: number) => Math.round(n * 10) / 10;
  const parts = { functional, security, reliability, performance, quality };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return {
    total: round(total),
    functional: round(functional),
    security: round(security),
    reliability: round(reliability),
    performance: round(performance),
    quality: round(quality),
  };
}

const passCredit = (c: ScoredCheck) => (c.outcome === "PASS" ? 1 : 0);

/** Whether a check counts towards points (see computeScore). */
const applies = (c: ScoredCheck) =>
  c.outcome !== "SKIPPED" && !(c.outcome === "ERROR" && (!c.blocking || c.stage === "quality"));

/**
 * JUDGE_SPEC §7.3: full credit within the SLO, falling linearly to 0 at 2× the SLO. Checks report
 * `metrics.sloRatio` (measured p95 / SLO p95) when they fail on latency. Other failures earn nothing.
 */
export function performanceCredit(c: ScoredCheck): number {
  if (c.outcome === "PASS") return 1;
  const ratio = c.metrics?.sloRatio;
  if (c.outcome !== "FAIL" || typeof ratio !== "number" || !Number.isFinite(ratio)) return 0;
  return Math.min(1, Math.max(0, 2 - ratio));
}

function weighted(
  checks: readonly ScoredCheck[],
  weightOf: (c: ScoredCheck) => number,
  bucket: number,
  creditOf: (c: ScoredCheck) => number = passCredit,
): number {
  const applicable = checks.filter(applies);
  if (applicable.length === 0) return bucket;
  const total = applicable.reduce((s, c) => s + weightOf(c), 0);
  const earned = applicable.reduce((s, c) => s + weightOf(c) * creditOf(c), 0);
  return total === 0 ? bucket : (bucket * earned) / total;
}

function scoreFunctional(
  checks: readonly ScoredCheck[],
  subtasks: ProblemConfig["subtasks"],
  bucket: number,
): number {
  if (subtasks.length === 0) return weighted(checks, () => 1, bucket);
  let totalPoints = 0;
  let earned = 0;
  for (const t of subtasks) {
    const mine = checks.filter((c) => c.group === t.id && applies(c));
    // Like weighted(): a subtask none of whose checks applied in this run (skipped on this runner, not
    // in PRETEST, or a non-blocking ERROR) neither earns nor costs points. A subtask without any checks
    // at all is a package bug that `epiq problem validate` rejects. A blocking ERROR fails its subtask.
    if (mine.length === 0) continue;
    totalPoints += t.points;
    // IOI-style: all-or-nothing per subtask.
    if (mine.every((c) => c.outcome === "PASS")) earned += t.points;
  }
  return totalPoints === 0 ? bucket : (bucket * earned) / totalPoints;
}
