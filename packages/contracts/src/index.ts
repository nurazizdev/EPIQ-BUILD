/**
 * Shared, versioned contracts between the judge, checkers, problem packages and the platform.
 * Source of truth for JUDGE_SPEC §7 and PROBLEM_PACKAGE_SPEC §3/§5. Keep in sync with the docs.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------------------------

export const VERDICTS = [
  "ACCEPTED",
  "REJECTED",
  "BUILD_FAILED",
  "BOOT_FAILED",
  "SECURITY_BREACH",
  "RELIABILITY_FAILURE",
  "REGRESSION",
  "WRONG_BEHAVIOR",
  "CONTRACT_VIOLATION",
  "PERFORMANCE_LIMIT_EXCEEDED",
  "JUDGE_ERROR",
] as const;
export const Verdict = z.enum(VERDICTS);
export type Verdict = z.infer<typeof Verdict>;

/** Precedence for the headline verdict, most important first (JUDGE_SPEC §7.1). JUDGE_ERROR handled separately. */
export const VERDICT_PRECEDENCE: readonly Verdict[] = [
  "REJECTED",
  "BUILD_FAILED",
  "BOOT_FAILED",
  "SECURITY_BREACH",
  "RELIABILITY_FAILURE",
  "REGRESSION",
  "WRONG_BEHAVIOR",
  "CONTRACT_VIOLATION",
  "PERFORMANCE_LIMIT_EXCEEDED",
  "ACCEPTED",
];

export const Outcome = z.enum(["PASS", "FAIL", "INCONCLUSIVE", "ERROR", "SKIPPED"]);
export type Outcome = z.infer<typeof Outcome>;

export const Severity = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof Severity>;

export const CheckStage = z.enum([
  "contract",
  "functional",
  "security",
  "performance",
  "reliability",
  "quality",
]);
export type CheckStage = z.infer<typeof CheckStage>;

export const SubmissionMode = z.enum(["PRETEST", "FULL", "CHANGE_REQUEST", "LOCAL"]);
export type SubmissionMode = z.infer<typeof SubmissionMode>;

/** Actions the judge performs *between* checker phases. The tester itself has no control power. */
export const ControlAction = z.enum([
  "kill_app", // SIGKILL every contestant runtime service (never the backing services)
  "restart_app", // start those services again and wait for /health
  "pause_db", // freeze the backing database
  "unpause_db",
  "dump_db", // dump backing database contents into the check's state dir (white-box checks)
]);
export type ControlAction = z.infer<typeof ControlAction>;

// ---------------------------------------------------------------------------------------------
// Checker metadata and results (epiq/check-results@1)
// ---------------------------------------------------------------------------------------------

export const CheckStep = z.union([
  z.object({ run: z.string().min(1) }).strict(),
  z.object({ action: ControlAction }).strict(),
]);
export type CheckStep = z.infer<typeof CheckStep>;

export const CheckMeta = z
  .object({
    id: z.string().regex(/^[A-Z][A-Za-z0-9]*(\.[a-z0-9-]+)+$/, "ids look like S.authz.read-foreign-wallet"),
    stage: CheckStage,
    /** Functional: subtask id (e.g. F3-transfers). Others: free-form family. */
    group: z.string().min(1),
    title: z.string().min(1),
    publicMessage: z.string().min(1),
    severity: Severity.optional(),
    cwe: z
      .string()
      .regex(/^CWE-\d+$/)
      .optional(),
    asvs: z.string().optional(),
    blocking: z.boolean(),
    /** "base" checks are re-run in change-request rounds; failures there become REGRESSION. */
    origin: z.enum(["base", "cr1", "cr2"]).default("base"),
    pretest: z.boolean().default(false),
    steps: z.array(CheckStep).min(1),
    /**
     * Runner classes where this check proves something (judge self-tests, e.g. disk quotas only exist
     * on e2b). On other runners it is SKIPPED, never run. Problem checks leave this unset.
     */
    runners: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.stage === "security" && (!m.severity || !m.cwe)) {
      ctx.addIssue({ code: "custom", message: `security check ${m.id} must declare severity and cwe` });
    }
  });
export type CheckMeta = z.infer<typeof CheckMeta>;

export const CheckResult = z
  .object({
    id: z.string(),
    outcome: Outcome,
    positiveControl: z.enum(["PASS", "FAIL", "NOT_APPLICABLE"]).default("NOT_APPLICABLE"),
    message: z.string().optional(),
    evidence: z.unknown().optional(),
    /** Measurements kept on every outcome (e.g. a load test's p95); used for calibration and reports. */
    metrics: z.record(z.string(), z.number()).optional(),
    durationMs: z.number().nonnegative(),
  })
  .strict();
export type CheckResult = z.infer<typeof CheckResult>;

export const CheckResultsFile = z
  .object({ schema: z.literal("epiq/check-results@1"), results: z.array(CheckResult) })
  .strict();
export type CheckResultsFile = z.infer<typeof CheckResultsFile>;

// ---------------------------------------------------------------------------------------------
// Problem package (problem.yaml, epiq/problem@1)
// ---------------------------------------------------------------------------------------------

const Localized = z
  .record(z.string(), z.string())
  .refine((v) => typeof v["en"] === "string", "en is required");

export const ScoringWeights = z
  .object({
    functional: z.number().nonnegative().default(40),
    security: z.number().nonnegative().default(30),
    reliability: z.number().nonnegative().default(15),
    performance: z.number().nonnegative().default(5),
    quality: z.number().nonnegative().default(10),
    change_request: z.number().nonnegative().default(30),
  })
  .strict();
export type ScoringWeights = z.infer<typeof ScoringWeights>;

export const BackingService = z.enum(["postgres"]);
export type BackingService = z.infer<typeof BackingService>;

export const ProblemConfig = z
  .object({
    schema: z.literal("epiq/problem@1"),
    id: z.string().regex(/^[a-z0-9-]+$/),
    title: Localized,
    difficulty: z.enum(["easy", "medium", "hard"]),
    tags: z.array(z.string()).default([]),
    kind: z.enum(["api", "fullstack"]),
    services: z.array(BackingService).default([]),
    limits: z
      .object({
        build_seconds: z.number().int().positive().default(600),
        boot_seconds: z.number().int().positive().default(90),
        total_seconds: z.number().int().positive().default(1500),
        target: z
          .object({ vcpu: z.number().positive().default(2), memory_gib: z.number().positive().default(4) })
          .strict()
          .default({ vcpu: 2, memory_gib: 4 }),
      })
      .strict(),
    scoring: ScoringWeights.default(ScoringWeights.parse({})),
    /** Relative performance SLO (JUDGE_SPEC §7.4): p95 <= max(floor_p95_ms, k × reference p95). */
    performance: z
      .object({
        k: z.number().positive().default(3),
        floor_p95_ms: z.number().positive().default(200),
        max_error_rate: z.number().min(0).max(1).default(0.01),
      })
      .strict()
      .optional(),
    subtasks: z.array(z.object({ id: z.string(), points: z.number().positive() }).strict()).default([]),
  })
  .strict();
export type ProblemConfig = z.infer<typeof ProblemConfig>;

/**
 * calibration.yaml (written by `epiq problem calibrate`): the correct reference's measured p95 per runner
 * class and performance check. Excluded from the package version hash, so writing it does not make itself
 * stale; `packageVersion` records which package it was measured on.
 */
export const CalibrationEntry = z
  .object({
    p95_ms: z.number().positive(),
    runs: z.number().int().positive(),
    /** Every run's p95, so the spread (runner noise) is visible. */
    samples: z.array(z.number()).optional(),
    reference: z.string(),
    package_version: z.string(),
    measured_at: z.string(),
  })
  .strict();
export type CalibrationEntry = z.infer<typeof CalibrationEntry>;
export const Calibration = z.record(z.string(), z.record(z.string(), CalibrationEntry));
export type Calibration = z.infer<typeof Calibration>;

/**
 * Every runner class the judge knows (JUDGE_SPEC §4). `runners` lists in check metadata and expected.yaml
 * must name one of these; a misspelt class would silently skip the check or reference everywhere.
 */
export const RUNNER_CLASSES = ["docker-insecure-dev", "e2b"] as const;
export type RunnerClass = (typeof RUNNER_CLASSES)[number];

/** What the judge tells a performance check (tester config.json `slo`, keyed by check id). */
export interface Slo {
  p95Ms: number;
  maxErrorRate: number;
  /** How p95Ms was derived, for the report. */
  basis: string;
}

/** reference/flawed/<name>/expected.yaml */
export const ExpectedOutcome = z
  .object({
    verdict: Verdict,
    /**
     * Every check id that must FAIL (or be INCONCLUSIVE); a judge ERROR never counts. No other blocking
     * check may fail, and no check at all may ERROR.
     */
    failing: z.array(z.string()).default([]),
    note: z.string().optional(),
    /**
     * Gate verdicts (REJECTED, BUILD_FAILED, BOOT_FAILED) carry no checks, so the verdict alone does not
     * say *why* the gate failed. Each entry is a substring that must appear in some element of the
     * report's verdictDetail (the failed gate's message). Required for gate verdicts on flawed references.
     * An entry that is itself a list means "any one of these": for an attack that can legitimately end at
     * the same gate in more than one way (a build fork bomb hits the time limit or crashes the build client).
     */
    detail: z
      .array(z.union([z.string().min(1), z.array(z.string().min(1)).min(2)]))
      .min(1)
      .optional(),
    /** Reference a `flaw.patch` applies to (default "correct/ts"). */
    base: z.string().optional(),
    /**
     * Runner classes this reference is meaningful on (default: all). E.g. a build-egress test needs a
     * runner that enforces the build allowlist, which docker-insecure-dev does not. Must name known
     * runner classes (RUNNER_CLASSES); lint checks this.
     */
    runners: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type ExpectedOutcome = z.infer<typeof ExpectedOutcome>;

// ---------------------------------------------------------------------------------------------
// Report (epiq/report@1)
// ---------------------------------------------------------------------------------------------

export type GateName = "intake" | "build" | "boot";

export interface GateResult {
  gate: GateName;
  ok: boolean;
  message?: string;
  durationMs: number;
}

export interface ScoredCheck extends CheckMeta {
  outcome: Outcome;
  positiveControl: CheckResult["positiveControl"];
  message?: string | undefined;
  /** Request/response trail from the checker. Setters and local runs only; never shown during contests. */
  evidence?: unknown;
  metrics?: Record<string, number> | undefined;
  durationMs: number;
}

export interface ScoreBreakdown {
  total: number;
  functional: number;
  security: number;
  reliability: number;
  performance: number;
  quality: number;
}

/**
 * What the run was judged with besides the package (JUDGE_SPEC §10), so evidence from a long validation
 * can be traced to one checker SDK and one tester image.
 */
export interface ReportProvenance {
  /** Content hash of the checker SDK files uploaded to the tester. */
  checkerSdk?: string;
  /** Tester image identity as the runner reports it (image id, or tag plus Dockerfile hash, or template). */
  testerImage?: string;
}

export interface Report {
  schema: "epiq/report@1";
  runId: string;
  mode: SubmissionMode;
  problem: { id: string; version: string };
  judgeVersion: string;
  runnerClass: string;
  verdict: Verdict;
  verdictDetail: string[];
  /**
   * Checks that ended ERROR (judge-side) although the verdict was decided anyway: by a proven blocking
   * FAIL, or because they are non-blocking. They cost no points; a platform may rejudge such runs.
   */
  erroredChecks?: string[];
  score: ScoreBreakdown;
  gates: GateResult[];
  checks: ScoredCheck[];
  timings: {
    startedAt: string;
    finishedAt: string;
    totalMs: number;
    /**
     * Host suspension detection: the longest gap between the judge's 1 s heartbeat ticks beyond the
     * interval, and the sum of all gaps over a few seconds. A long gap (sleep, standby, VM pause) makes
     * the run JUDGE_ERROR, because every timer expired at once.
     */
    hostStall?: { maxGapMs: number; totalMs: number };
  };
  provenance?: ReportProvenance;
}

export * from "./runner.ts";
