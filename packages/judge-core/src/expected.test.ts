import { describe, expect, it } from "vitest";
import { ExpectedOutcome, type Outcome, type Report, type ScoredCheck, type Verdict } from "@epiq/contracts";
import { compareToExpected } from "./expected.ts";

function check(id: string, outcome: Outcome, extra: Partial<ScoredCheck> = {}): ScoredCheck {
  return {
    id,
    stage: "security",
    group: "g",
    title: id,
    publicMessage: id,
    severity: "high",
    cwe: "CWE-639",
    blocking: true,
    origin: "base",
    pretest: false,
    steps: [{ run: "run" }],
    outcome,
    positiveControl: "PASS",
    durationMs: 1,
    ...extra,
  };
}

function report(verdict: Verdict, checks: ScoredCheck[], verdictDetail: string[] = []): Report {
  return {
    schema: "epiq/report@1",
    runId: "r",
    mode: "FULL",
    problem: { id: "p", version: "v" },
    judgeVersion: "0",
    runnerClass: "docker-insecure-dev",
    verdict,
    verdictDetail,
    score: { total: 0, functional: 0, security: 0, reliability: 0, performance: 0, quality: 0 },
    gates: [],
    checks,
    timings: { startedAt: "", finishedAt: "", totalMs: 0 },
  };
}

const expected = (e: Record<string, unknown>) => ExpectedOutcome.parse(e);

describe("compareToExpected", () => {
  it("accepts FAIL and INCONCLUSIVE as the expected failure", () => {
    for (const o of ["FAIL", "INCONCLUSIVE"] as const) {
      const r = report("SECURITY_BREACH", [check("S.a", o), check("S.b", "PASS")]);
      expect(compareToExpected(r, expected({ verdict: "SECURITY_BREACH", failing: ["S.a"] }))).toEqual({
        ok: true,
        problems: [],
      });
    }
  });

  it("never treats a judge ERROR as the expected failure (non-blocking check)", () => {
    const r = report("ACCEPTED", [check("S.brute", "ERROR", { blocking: false, message: "crashed" })]);
    const res = compareToExpected(r, expected({ verdict: "ACCEPTED", failing: ["S.brute"] }));
    expect(res.ok).toBe(false);
    expect(res.problems.join("\n")).toMatch(/expected S\.brute to fail, but it was ERROR \(crashed\)/);
  });

  it("never treats a judge ERROR as the expected failure, even when the verdict is JUDGE_ERROR", () => {
    const r = report("JUDGE_ERROR", [check("R.fault", "ERROR")], ["R.fault"]);
    expect(compareToExpected(r, expected({ verdict: "JUDGE_ERROR", failing: ["R.fault"] })).ok).toBe(false);
  });

  it("reports PASS, SKIPPED and missing checks that were expected to fail", () => {
    const r = report("SECURITY_BREACH", [check("S.a", "PASS"), check("S.b", "SKIPPED")]);
    const res = compareToExpected(
      r,
      expected({ verdict: "SECURITY_BREACH", failing: ["S.a", "S.b", "S.c"] }),
    );
    expect(res.problems).toEqual([
      "expected S.a to fail, but it was PASS",
      "expected S.b to fail, but it was SKIPPED",
      "expected failing check S.c was not run",
    ]);
  });

  it("reports a verdict mismatch", () => {
    const r = report("WRONG_BEHAVIOR", [check("S.a", "FAIL")], ["F1"]);
    expect(compareToExpected(r, expected({ verdict: "SECURITY_BREACH", failing: ["S.a"] })).problems).toEqual(
      ["verdict WRONG_BEHAVIOR (F1), expected SECURITY_BREACH"],
    );
  });

  it("reports unexpected blocking failures but tolerates non-blocking FAILs", () => {
    const r = report("SECURITY_BREACH", [
      check("S.a", "FAIL"),
      check("S.other", "INCONCLUSIVE"),
      check("S.brute", "FAIL", { blocking: false }),
    ]);
    expect(compareToExpected(r, expected({ verdict: "SECURITY_BREACH", failing: ["S.a"] })).problems).toEqual(
      ["unexpected blocking INCONCLUSIVE: S.other"],
    );
  });

  it("reports an ERROR on an unrelated non-blocking check", () => {
    const r = report("SECURITY_BREACH", [
      check("S.a", "FAIL"),
      check("S.brute", "ERROR", { blocking: false, message: "harness timed out" }),
    ]);
    expect(compareToExpected(r, expected({ verdict: "SECURITY_BREACH", failing: ["S.a"] })).problems).toEqual(
      ["unexpected judge ERROR: S.brute (harness timed out)"],
    );
  });

  describe("gate verdicts and detail", () => {
    const forkBomb = expected({ verdict: "BUILD_FAILED", failing: [], detail: ["build exceeded"] });

    it("passes when the gate failed for the declared reason", () => {
      expect(compareToExpected(report("BUILD_FAILED", [], ["build exceeded 120s"]), forkBomb).ok).toBe(true);
    });

    it("fails when the same gate failed for another reason", () => {
      const r = report(
        "BUILD_FAILED",
        [],
        ["docker compose build failed:\nCannot connect to the Docker daemon at unix:///var/run/docker.sock"],
      );
      const res = compareToExpected(r, forkBomb);
      expect(res.ok).toBe(false);
      expect(res.problems[0]).toMatch(/verdict detail does not mention "build exceeded"/);
    });

    it("a list entry accepts any one of its patterns", () => {
      const either = expected({
        verdict: "BUILD_FAILED",
        detail: [["build exceeded", "the build client crashed"]],
      });
      expect(compareToExpected(report("BUILD_FAILED", [], ["build exceeded 120s"]), either).ok).toBe(true);
      const crashed = report(
        "BUILD_FAILED",
        [],
        ["docker compose build failed: the build client crashed, …"],
      );
      expect(compareToExpected(crashed, either).ok).toBe(true);
      const res = compareToExpected(
        report("BUILD_FAILED", [], ["docker compose build failed: npm ERR!"]),
        either,
      );
      expect(res.ok).toBe(false);
      expect(res.problems[0]).toMatch(/does not mention "build exceeded" or "the build client crashed"/);
    });

    it("requires every pattern (both intake rules must fire)", () => {
      const both = expected({
        verdict: "REJECTED",
        detail: ["privileged containers are forbidden", "bind mounts are forbidden"],
      });
      const one = report(
        "REJECTED",
        [],
        [
          "service `app`: bind mounts are forbidden (`/var/run/docker.sock:/var/run/docker.sock`); use a named volume",
        ],
      );
      expect(compareToExpected(one, both).ok).toBe(false);
      const two = report(
        "REJECTED",
        [],
        [
          "service `app`: privileged containers are forbidden; service `app`: bind mounts are forbidden (`x`)",
        ],
      );
      expect(compareToExpected(two, both).ok).toBe(true);
    });
  });
});
