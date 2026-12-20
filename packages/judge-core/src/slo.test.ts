import { describe, expect, it } from "vitest";
import { ProblemConfig, type Calibration } from "@epiq/contracts";
import { computeSlos } from "./slo.ts";

const problem = ProblemConfig.parse({
  schema: "epiq/problem@1",
  id: "p",
  title: { en: "P" },
  difficulty: "easy",
  kind: "api",
  limits: {},
  performance: { k: 3, floor_p95_ms: 200, max_error_rate: 0.02 },
});
const entry = (p95_ms: number) => ({
  p95_ms,
  runs: 5,
  reference: "correct/ts",
  package_version: "abc",
  measured_at: "2026-12-19",
});

describe("computeSlos", () => {
  it("uses k × reference p95 when that is above the floor", () => {
    const cal: Calibration = { e2b: { "P.load.mixed": entry(120) } };
    expect(computeSlos(problem, cal, "e2b")["P.load.mixed"]).toEqual({
      p95Ms: 360,
      maxErrorRate: 0.02,
      basis: "3 × reference p95 120 ms on e2b",
    });
  });

  it("never goes below the floor", () => {
    const cal: Calibration = { dev: { "P.load.mixed": entry(12) } };
    expect(computeSlos(problem, cal, "dev")["P.load.mixed"]?.p95Ms).toBe(200);
  });

  it("never applies one runner class's calibration to another", () => {
    const cal: Calibration = { dev: { "P.load.mixed": entry(12) } };
    expect(computeSlos(problem, cal, "e2b")).toEqual({});
    expect(computeSlos(problem, undefined, "e2b")).toEqual({});
  });
});
