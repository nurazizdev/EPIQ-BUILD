import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { Calibration, type Report, type ScoredCheck } from "@epiq/contracts";
import {
  buildCalibrationFile,
  calibrationSamples,
  calibrationStatus,
  median,
  spreadWarning,
} from "./calibration.ts";
import { loadPackage } from "./problemPackage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function perfCheck(
  metrics: Record<string, number> | undefined,
  extra: Partial<ScoredCheck> = {},
): ScoredCheck {
  return {
    id: "P.load.mixed",
    stage: "performance",
    group: "load",
    title: "t",
    publicMessage: "p",
    blocking: true,
    origin: "base",
    pretest: false,
    steps: [{ run: "run" }],
    outcome: "SKIPPED",
    positiveControl: "NOT_APPLICABLE",
    message: "no performance calibration for this runner class",
    ...(metrics ? { metrics } : {}),
    durationMs: 1,
    ...extra,
  };
}

function report(checks: ScoredCheck[], verdict: Report["verdict"] = "ACCEPTED"): Report {
  return {
    schema: "epiq/report@1",
    runId: "r",
    mode: "FULL",
    problem: { id: "p", version: "v" },
    judgeVersion: "0",
    runnerClass: "docker-insecure-dev",
    verdict,
    verdictDetail: verdict === "ACCEPTED" ? [] : ["X"],
    score: { total: 100, functional: 40, security: 30, reliability: 15, performance: 5, quality: 10 },
    gates: [],
    checks,
    timings: { startedAt: "", finishedAt: "", totalMs: 0 },
  };
}

const opts = {
  runnerClass: "docker-insecure-dev",
  performance: { k: 3, floor_p95_ms: 200, max_error_rate: 0.01 },
};
const healthy = { p95Ms: 13.4, errorRate: 0, dropped: 0, requests: 6000 };

describe("calibrationSamples", () => {
  it("takes the p95 of a healthy, ACCEPTED run", () => {
    expect(calibrationSamples(report([perfCheck(healthy)]), opts)).toEqual({
      ok: true,
      samples: { "P.load.mixed": 13.4 },
    });
  });

  it("rejects a run that was not ACCEPTED", () => {
    const r = calibrationSamples(report([perfCheck(healthy)], "WRONG_BEHAVIOR"), opts);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/got WRONG_BEHAVIOR/) });
  });

  it("rejects a run whose reference dropped arrivals", () => {
    const r = calibrationSamples(report([perfCheck({ ...healthy, errorRate: 0.005, dropped: 1 })]), opts);
    expect(r).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/P\.load\.mixed.*1 arrivals dropped/),
    });
  });

  it("rejects a run whose error rate is over the problem's limit", () => {
    const r = calibrationSamples(report([perfCheck({ ...healthy, errorRate: 0.02 })]), opts);
    expect(r).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/error rate 2\.00% vs limit 1\.00%/),
    });
    // The default limit (1%) applies when the problem sets no performance block.
    const d = calibrationSamples(report([perfCheck({ ...healthy, errorRate: 0.02 })]), {
      runnerClass: "docker-insecure-dev",
    });
    expect(d.ok).toBe(false);
    expect(calibrationSamples(report([perfCheck({ ...healthy, errorRate: 0.01 })]), opts).ok).toBe(true);
  });

  it("rejects a run whose health is unknown or whose p95 is unusable", () => {
    expect(calibrationSamples(report([perfCheck({ p95Ms: 13 })]), opts)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/health is unknown/),
    });
    expect(calibrationSamples(report([perfCheck({ ...healthy, p95Ms: 0 })]), opts).ok).toBe(false);
    expect(calibrationSamples(report([perfCheck(undefined)]), opts).ok).toBe(false);
  });

  it("rejects a performance check that ERRORed or FAILed (non-blocking, so still ACCEPTED)", () => {
    for (const outcome of ["ERROR", "FAIL"] as const) {
      const r = calibrationSamples(report([perfCheck(healthy, { outcome, blocking: false })]), opts);
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(new RegExp(`was ${outcome}`)) });
    }
  });

  it("ignores a performance check limited to other runner classes", () => {
    const limited = perfCheck(undefined, { id: "P.e2b.only", runners: ["e2b"] });
    expect(calibrationSamples(report([limited, perfCheck(healthy)]), opts)).toEqual({
      ok: true,
      samples: { "P.load.mixed": 13.4 },
    });
  });
});

describe("calibrationStatus", () => {
  const cal: Calibration = {
    "docker-insecure-dev": {
      "P.load.mixed": {
        p95_ms: 13.4,
        runs: 5,
        reference: "correct/ts",
        package_version: "aaa",
        measured_at: "2026-12-20",
      },
    },
  };

  it("is clean for a current calibration", () => {
    expect(calibrationStatus(["P.load.mixed"], cal, "docker-insecure-dev", "aaa").messages).toEqual([]);
  });

  it("reports a stale calibration", () => {
    const s = calibrationStatus(["P.load.mixed"], cal, "docker-insecure-dev", "bbb");
    expect(s.stale).toEqual([{ id: "P.load.mixed", measuredOn: "aaa" }]);
    expect(s.messages[0]).toMatch(/measured on package aaa, now bbb/);
  });

  it("reports a runner class with no calibration (the real team-wallet on e2b)", () => {
    const pkg = loadPackage(join(ROOT, "problems", "team-wallet"));
    const s = calibrationStatus(["P.load.mixed"], pkg.calibration, "e2b", pkg.version);
    expect(s.missing).toEqual(["P.load.mixed"]);
    expect(s.messages[0]).toMatch(/no e2b calibration for P\.load\.mixed/);
    expect(calibrationStatus(["P.load.mixed"], undefined, "docker-insecure-dev", "x").missing).toEqual([
      "P.load.mixed",
    ]);
  });

  it("is clean when there are no performance checks", () => {
    expect(calibrationStatus([], undefined, "e2b", "x").messages).toEqual([]);
  });
});

describe("buildCalibrationFile", () => {
  const meta = { reference: "correct/ts", packageVersion: "abc", measuredAt: "2026-12-20" };

  it("writes a file that parses back through the schema and keeps other runner classes", () => {
    const existing: Calibration = {
      e2b: {
        "P.load.mixed": {
          p95_ms: 40,
          runs: 5,
          reference: "correct/ts",
          package_version: "abc",
          measured_at: "x",
        },
      },
    };
    const text = buildCalibrationFile(
      existing,
      "docker-insecure-dev",
      { "P.load.mixed": [12.1, 14.3, 13.44] },
      meta,
    );
    const parsed = Calibration.parse(parseYaml(text));
    expect(parsed["e2b"]?.["P.load.mixed"]?.p95_ms).toBe(40);
    expect(parsed["docker-insecure-dev"]?.["P.load.mixed"]).toEqual({
      p95_ms: 13.4,
      runs: 3,
      samples: [12.1, 14.3, 13.4],
      ...{ reference: "correct/ts", package_version: "abc", measured_at: "2026-12-20" },
    });
    expect(text.startsWith("# Written by `epiq problem calibrate`")).toBe(true);
  });

  it("refuses to write a calibration that would break every later load (p95 rounds to 0)", () => {
    expect(() =>
      buildCalibrationFile({}, "docker-insecure-dev", { "P.load.mixed": [0.013, 0.012, 0.014] }, meta),
    ).toThrow(/refusing to write an invalid calibration.*p95_ms/);
  });
});

describe("median and spread", () => {
  it("computes the median", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });

  it("warns when samples disagree a lot", () => {
    expect(spreadWarning("P", [10, 11, 12])).toBeNull();
    expect(spreadWarning("P", [10, 11, 30])).toMatch(/from 10 to 30 ms/);
  });
});
