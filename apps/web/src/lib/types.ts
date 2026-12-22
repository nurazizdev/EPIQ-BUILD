// The public view of a judge report: a whitelisted subset of epiq/report@1, produced by
// scripts/export-reports.ts. Nothing here comes straight from a raw report without passing that filter.

export type Verdict =
  | "ACCEPTED"
  | "SECURITY_BREACH"
  | "RELIABILITY_FAILURE"
  | "WRONG_BEHAVIOR"
  | "CONTRACT_VIOLATION"
  | "PERFORMANCE_LIMIT_EXCEEDED"
  | "REGRESSION"
  | "BUILD_FAILED"
  | "BOOT_FAILED"
  | "REJECTED"
  | "JUDGE_ERROR";

export type Outcome = "PASS" | "FAIL" | "INCONCLUSIVE" | "ERROR" | "SKIPPED";

export type Stage = "contract" | "functional" | "security" | "performance" | "reliability" | "quality";

export interface HttpExchange {
  method: string;
  path: string;
  status: number;
  ms?: number;
  request?: string;
  response?: string;
}

export type Evidence =
  | { kind: "http"; exchanges: HttpExchange[]; omitted: number }
  | {
      kind: "contract";
      failures: { code: string; title: string; operations: string[] }[];
      reproduction: string;
    };

export interface ViewCheck {
  id: string;
  stage: Stage;
  title: string;
  outcome: Outcome;
  blocking: boolean;
  severity?: string;
  cwe?: string;
  asvs?: string;
  /** Plain-language explanation, shown when the check did not pass. */
  publicMessage?: string;
  /** What the judge observed. */
  message?: string;
  metrics?: Record<string, number>;
  seconds: number;
  /** Only for checks that failed: the requests and responses that prove it. */
  evidence?: Evidence;
}

export interface ViewReport {
  slug: string;
  problem: { id: string; title: string };
  solution: { label: string; name: string; kind: "correct" | "flawed"; flaw?: string };
  verdict: Verdict;
  verdictDetail: string[];
  headline: string;
  score: {
    total: number;
    functional: number;
    security: number;
    reliability: number;
    performance: number;
    quality: number;
  };
  totalSeconds: number;
  judgedAt: string;
  runner: string;
  gates: { gate: string; ok: boolean; seconds: number }[];
  checks: ViewCheck[];
}
