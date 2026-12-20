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
  "kill_app", // SIGKILL the `app` service
  "restart_app", // start `app` again and wait for /health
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
    subtasks: z.array(z.object({ id: z.string(), points: z.number().positive() }).strict()).default([]),
  })
  .strict();
export type ProblemConfig = z.infer<typeof ProblemConfig>;

/** reference/flawed/<name>/expected.yaml */
export const ExpectedOutcome = z
  .object({
    verdict: Verdict,
    /** Every check id that must FAIL (or be INCONCLUSIVE). No other blocking check may fail. */
    failing: z.array(z.string()).default([]),
    note: z.string().optional(),
    /** Reference a `flaw.patch` applies to (default "correct/ts"). */
    base: z.string().optional(),
    /**
     * Runner classes this reference is meaningful on (default: all). E.g. a build-egress test needs a
     * runner that enforces the build allowlist, which docker-insecure-dev does not.
     */
    runners: z.array(z.string()).optional(),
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

export interface Report {
  schema: "epiq/report@1";
  runId: string;
  mode: SubmissionMode;
  problem: { id: string; version: string };
  judgeVersion: string;
  runnerClass: string;
  verdict: Verdict;
  verdictDetail: string[];
  score: ScoreBreakdown;
  gates: GateResult[];
  checks: ScoredCheck[];
  timings: { startedAt: string; finishedAt: string; totalMs: number };
}

export * from "./runner.ts";
