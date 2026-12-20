/**
 * judge() turns a run with a host suspension into JUDGE_ERROR whatever the gates said (F44). The run
 * here stops at intake (no compose.yaml), so no sandbox is involved; the fake clock "sleeps" while the
 * submission is being listed.
 */
import { describe, expect, it } from "vitest";
import { ProblemConfig, type Runner } from "@epiq/contracts";
import type { HostClock } from "./hostSuspend.ts";
import { judge } from "./pipeline.ts";

const problem = ProblemConfig.parse({
  schema: "epiq/problem@1",
  id: "p",
  title: { en: "P" },
  difficulty: "easy",
  kind: "api",
  limits: {},
});

const runner: Runner = {
  runnerClass: "fake",
  createTarget: () => Promise.reject(new Error("not used")),
  createTester: () => Promise.reject(new Error("not used")),
};

async function run(sleepMs: number) {
  let wall = 1_700_000_000_000;
  let mono = 1_000;
  const clock: HostClock = { wall: () => wall, mono: () => mono };
  return judge({
    runner,
    mode: "FULL",
    problem,
    problemVersion: "v",
    testsDir: "",
    sdkDir: "",
    clock,
    submission: {
      dir: "",
      listFiles: () => {
        wall += sleepMs; // asleep: every timer of the run would expire now
        mono += sleepMs;
        return Promise.resolve({ entries: [], truncated: false });
      },
      readFile: () => Promise.resolve(null),
    },
  });
}

describe("judge() host suspension", () => {
  it("an ordinary run keeps its verdict", async () => {
    const { report } = await run(0);
    expect(report.verdict).toBe("REJECTED");
    expect(report.timings.hostStall?.maxGapMs).toBe(0);
  });

  it("a suspended run is JUDGE_ERROR whatever the gates said, with the stall recorded", async () => {
    const { report } = await run(10 * 60_000);
    expect(report.verdict).toBe("JUDGE_ERROR");
    expect(report.verdictDetail[0]).toMatch(/suspended for 599 s .*rerun/);
    expect(report.score.total).toBe(0);
    expect(report.timings.hostStall?.maxGapMs).toBeGreaterThanOrEqual(30_000);
  });
});
