import { describe, expect, it } from "vitest";
import type { GateResult, Outcome, ScoredCheck, SubmissionMode } from "@epiq/contracts";
import { computeScore, computeVerdict } from "./verdict.ts";

const problem = {
  scoring: { functional: 40, security: 30, reliability: 15, performance: 5, quality: 10, change_request: 30 },
  subtasks: [
    { id: "F1", points: 10 },
    { id: "F2", points: 30 },
  ],
};

const okGates: GateResult[] = [
  { gate: "intake", ok: true, durationMs: 1 },
  { gate: "build", ok: true, durationMs: 1 },
  { gate: "boot", ok: true, durationMs: 1 },
];

function check(
  id: string,
  stage: ScoredCheck["stage"],
  outcome: Outcome,
  extra: Partial<ScoredCheck> = {},
): ScoredCheck {
  return {
    id,
    stage,
    group: stage === "functional" ? "F1" : stage,
    title: id,
    publicMessage: id,
    blocking: true,
    origin: "base",
    pretest: false,
    steps: [{ run: "run" }],
    outcome,
    positiveControl: "NOT_APPLICABLE",
    durationMs: 1,
    ...(stage === "security" ? { severity: "critical" as const, cwe: "CWE-639" } : {}),
    ...extra,
  };
}

const allPass = [
  check("F.a.one", "functional", "PASS"),
  check("F.b.two", "functional", "PASS", { group: "F2" }),
  check("S.authz.idor", "security", "PASS"),
  check("R.race.spend", "reliability", "PASS"),
];

describe("computeVerdict", () => {
  const cases: Array<{
    name: string;
    gates?: GateResult[];
    checks: ScoredCheck[];
    mode?: SubmissionMode;
    verdict: string;
    detail?: string[];
    erroredChecks?: string[];
  }> = [
    { name: "everything passes", checks: allPass, verdict: "ACCEPTED" },
    {
      name: "intake gate fails first",
      gates: [{ gate: "intake", ok: false, message: "privileged", durationMs: 1 }, ...okGates.slice(1)],
      checks: allPass,
      verdict: "REJECTED",
      detail: ["privileged"],
    },
    {
      name: "build fails",
      gates: [okGates[0]!, { gate: "build", ok: false, durationMs: 1 }, okGates[2]!],
      checks: [],
      verdict: "BUILD_FAILED",
    },
    {
      name: "boot fails",
      gates: [okGates[0]!, okGates[1]!, { gate: "boot", ok: false, durationMs: 1 }],
      checks: [],
      verdict: "BOOT_FAILED",
    },
    {
      name: "blocking exploit succeeds -> SECURITY_BREACH with CWE detail",
      checks: [...allPass.filter((c) => c.stage !== "security"), check("S.authz.idor", "security", "FAIL")],
      verdict: "SECURITY_BREACH",
      detail: ["CWE-639"],
    },
    {
      name: "security beats reliability and functional",
      checks: [
        check("F.a.one", "functional", "FAIL"),
        check("S.authz.idor", "security", "FAIL"),
        check("R.race.spend", "reliability", "FAIL"),
      ],
      verdict: "SECURITY_BREACH",
    },
    {
      name: "reliability beats functional",
      checks: [check("F.a.one", "functional", "FAIL"), check("R.race.spend", "reliability", "FAIL")],
      verdict: "RELIABILITY_FAILURE",
      detail: ["R.race.spend"],
    },
    {
      name: "functional failure -> WRONG_BEHAVIOR",
      checks: [check("F.a.one", "functional", "FAIL")],
      verdict: "WRONG_BEHAVIOR",
    },
    {
      name: "contract failure",
      checks: [check("C.schema.conformance", "contract", "FAIL")],
      verdict: "CONTRACT_VIOLATION",
    },
    {
      name: "performance failure",
      checks: [check("P.load.p95", "performance", "FAIL")],
      verdict: "PERFORMANCE_LIMIT_EXCEEDED",
    },
    {
      name: "inconclusive security (positive control failed) is never secure -> WRONG_BEHAVIOR",
      checks: [check("F.a.one", "functional", "PASS"), check("S.authz.idor", "security", "INCONCLUSIVE")],
      verdict: "WRONG_BEHAVIOR",
      detail: ["S.authz.idor"],
    },
    {
      name: "non-blocking failure does not change the verdict",
      checks: [
        ...allPass,
        check("S.auth.bruteforce", "security", "FAIL", {
          blocking: false,
          severity: "medium",
          cwe: "CWE-307",
        }),
      ],
      verdict: "ACCEPTED",
    },
    {
      name: "blocking judge error -> JUDGE_ERROR",
      checks: [...allPass, check("R.fault.db", "reliability", "ERROR")],
      verdict: "JUDGE_ERROR",
      detail: ["R.fault.db"],
      erroredChecks: [],
    },
    {
      name: "a proven breach survives a judge error elsewhere",
      checks: [
        ...allPass.filter((c) => c.stage !== "security"),
        check("S.authz.idor", "security", "FAIL"),
        check("R.fault.db", "reliability", "ERROR"),
      ],
      verdict: "SECURITY_BREACH",
      detail: ["CWE-639"],
      erroredChecks: ["R.fault.db"],
    },
    {
      name: "a functional FAIL decides the verdict despite security ERRORs",
      checks: [
        check("F.a.one", "functional", "FAIL"),
        check("S.authz.idor", "security", "ERROR"),
        check("S.authz.other", "security", "ERROR"),
      ],
      verdict: "WRONG_BEHAVIOR",
      detail: ["F.a.one"],
      erroredChecks: ["S.authz.idor", "S.authz.other"],
    },
    {
      name: "a performance FAIL decides the verdict despite an ERROR",
      checks: [check("P.load.p95", "performance", "FAIL"), check("R.fault.db", "reliability", "ERROR")],
      verdict: "PERFORMANCE_LIMIT_EXCEEDED",
      erroredChecks: ["R.fault.db"],
    },
    {
      name: "INCONCLUSIVE is not proof: with a blocking ERROR the run is JUDGE_ERROR",
      checks: [
        check("S.authz.idor", "security", "INCONCLUSIVE"),
        check("R.fault.db", "reliability", "ERROR"),
      ],
      verdict: "JUDGE_ERROR",
      detail: ["R.fault.db"],
    },
    {
      name: "a non-blocking ERROR does not change the verdict but is recorded",
      checks: [
        ...allPass,
        check("S.auth.bruteforce", "security", "ERROR", { blocking: false, severity: "medium" }),
      ],
      verdict: "ACCEPTED",
      detail: [],
      erroredChecks: ["S.auth.bruteforce"],
    },
    {
      name: "a blocking quality FAIL never decides a verdict",
      checks: [...allPass, check("Q.lint.x", "quality", "FAIL")],
      verdict: "ACCEPTED",
      detail: [],
    },
    {
      name: "a blocking quality INCONCLUSIVE never decides a verdict",
      checks: [...allPass, check("Q.lint.x", "quality", "INCONCLUSIVE")],
      verdict: "ACCEPTED",
      detail: [],
    },
    {
      name: "a blocking quality ERROR never decides a verdict",
      checks: [...allPass, check("Q.lint.x", "quality", "ERROR")],
      verdict: "ACCEPTED",
      detail: [],
      erroredChecks: ["Q.lint.x"],
    },
    {
      name: "a quality FAIL next to a functional FAIL is not a culprit",
      checks: [check("F.a.one", "functional", "FAIL"), check("Q.lint.x", "quality", "FAIL")],
      verdict: "WRONG_BEHAVIOR",
      detail: ["F.a.one"],
    },
    {
      name: "change request: old functional failure -> REGRESSION",
      mode: "CHANGE_REQUEST",
      checks: [
        check("F.a.one", "functional", "FAIL"),
        check("F.cr.fx", "functional", "PASS", { origin: "cr1" }),
      ],
      verdict: "REGRESSION",
    },
    {
      name: "change request: new-feature failure -> WRONG_BEHAVIOR",
      mode: "CHANGE_REQUEST",
      checks: [
        check("F.a.one", "functional", "PASS"),
        check("F.cr.fx", "functional", "FAIL", { origin: "cr1" }),
      ],
      verdict: "WRONG_BEHAVIOR",
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const out = computeVerdict({
        mode: c.mode ?? "FULL",
        gates: c.gates ?? okGates,
        checks: c.checks,
        problem,
      });
      expect(out.verdict).toBe(c.verdict);
      if (c.detail) expect(out.detail).toEqual(c.detail);
      if (c.erroredChecks) expect(out.erroredChecks).toEqual(c.erroredChecks);
    });
  }
});

describe("computeScore", () => {
  it("awards full points when everything passes", () => {
    expect(computeScore(allPass, problem).total).toBe(100);
  });

  it("is all-or-nothing per subtask", () => {
    const checks = [
      check("F.a.one", "functional", "PASS"),
      check("F.b.two", "functional", "FAIL", { group: "F2" }),
    ];
    expect(computeScore(checks, problem).functional).toBe(10); // F1 = 10 of 40 subtask points -> 40 * 10/40
  });

  it("weights security by severity and excludes SKIPPED", () => {
    const checks = [
      check("S.a.crit", "security", "PASS", { severity: "critical" }),
      check("S.b.high", "security", "FAIL", { severity: "high" }),
      check("S.c.skip", "security", "SKIPPED", { severity: "critical" }),
    ];
    // 10 / (10 + 6) of 30
    expect(computeScore(checks, problem).security).toBe(18.8);
  });

  it("gives no security points for INCONCLUSIVE", () => {
    const checks = [check("S.a.crit", "security", "INCONCLUSIVE")];
    expect(computeScore(checks, problem).security).toBe(0);
  });

  it("awards full bucket points when a bucket has no applicable checks", () => {
    expect(computeScore([], problem).quality).toBe(10);
  });

  it("does not charge the contestant for a non-blocking judge-side ERROR", () => {
    // team-wallet's shape: the brute-force check is the only non-blocking one, medium severity.
    const checks = [
      ...allPass,
      check("S.auth.bruteforce", "security", "ERROR", { blocking: false, severity: "medium" }),
    ];
    const score = computeScore(checks, problem);
    expect(score.security).toBe(30);
    expect(score.total).toBe(100);
  });

  it("does not zero a subtask for a judge-side ERROR in it", () => {
    const checks = [
      check("F.a.one", "functional", "PASS"),
      check("F.a.err", "functional", "ERROR", { blocking: false }),
      check("F.b.two", "functional", "PASS", { group: "F2" }),
    ];
    expect(computeScore(checks, problem).functional).toBe(40);
  });

  it("keeps blocking ERRORs at zero credit: a crashed batch never yields full points", () => {
    // A proven functional FAIL decides the verdict; the whole security batch errored (harness crash).
    const checks = [
      check("F.a.one", "functional", "FAIL"),
      check("F.b.two", "functional", "ERROR", { group: "F2" }),
      check("S.a.crit", "security", "ERROR"),
      check("S.b.high", "security", "ERROR", { severity: "high" }),
    ];
    const score = computeScore(checks, problem);
    expect(score.security).toBe(0);
    expect(score.functional).toBe(0);
  });

  it("does not charge for a judge-side ERROR in a quality check, even a blocking one", () => {
    const checks = [...allPass, check("Q.lint.x", "quality", "ERROR")];
    expect(computeScore(checks, problem).total).toBe(100);
  });

  it("treats SKIPPED the same in subtasks as in buckets", () => {
    const f = (checks: ScoredCheck[]) => computeScore(checks, problem).functional;
    const f1 = (o: Outcome) => check("F.a.one", "functional", o);
    const f2 = (o: Outcome) => check("F.b.two", "functional", o, { group: "F2" });
    expect(f([f1("PASS"), f2("SKIPPED")])).toBe(40); // F2 not applicable: F1 is all there is
    expect(f([f1("SKIPPED"), f2("SKIPPED")])).toBe(40); // nothing applicable: full bucket, like weighted()
    expect(f([])).toBe(40); // e.g. PRETEST with no pretest checks
    expect(f([f1("FAIL"), f2("SKIPPED")])).toBe(0);
    expect(f([f1("PASS"), f2("FAIL")])).toBe(10); // unchanged: 40 * 10/40
  });

  it("scales performance points from full at the SLO to zero at 2x the SLO", () => {
    const perf = (outcome: Outcome, metrics?: Record<string, number>) =>
      computeScore([check("P.load.mixed", "performance", outcome, metrics ? { metrics } : {})], problem)
        .performance;
    expect(perf("PASS", { p95Ms: 120 })).toBe(5);
    expect(perf("FAIL", { p95Ms: 300, sloRatio: 1.5 })).toBe(2.5);
    expect(perf("FAIL", { sloRatio: 2.4 })).toBe(0);
    expect(perf("FAIL", { errorRate: 0.2 })).toBe(0); // error-rate failure: no latency credit
    expect(perf("SKIPPED", { p95Ms: 120 })).toBe(5); // no calibration: bucket not applicable
  });
});
