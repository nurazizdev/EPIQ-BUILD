import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ExpectedOutcome, type Report, type ScoredCheck } from "@epiq/contracts";
import type { JudgeOutcome } from "@epiq/judge-core";
import { loadPackage, type Reference } from "./problemPackage.ts";
import {
  assessRun,
  decide,
  parseOnly,
  parsePositiveInt,
  refuseKeep,
  runValidation,
  selectReferences,
} from "./validate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("parsePositiveInt", () => {
  it("rejects anything that is not a whole number ≥ 1", () => {
    for (const raw of ["auto", "10x", "0", "-1", "2.5", "", " ", "NaN", "Infinity", "1e400"])
      expect(() => parsePositiveInt(raw, "jobs", 1), raw).toThrow(/--jobs must be a whole number ≥ 1/);
  });

  it("accepts whole numbers and falls back when the option is absent", () => {
    expect(parsePositiveInt("3", "repeat", 1)).toBe(3);
    expect(parsePositiveInt("1", "repeat", 5)).toBe(1);
    expect(parsePositiveInt(undefined, "repeat", 5)).toBe(5);
  });
});

describe("parseOnly", () => {
  it("splits and trims names, and rejects empty ones", () => {
    expect(parseOnly(undefined)).toBeUndefined();
    expect(parseOnly("correct/ts, flawed/idor")).toEqual(["correct/ts", "flawed/idor"]);
    expect(() => parseOnly("correct/ts,")).toThrow(/empty name/);
    expect(() => parseOnly("")).toThrow(/empty name/);
  });
});

describe("selectReferences", () => {
  const teamWallet = loadPackage(join(ROOT, "problems", "team-wallet"));
  const selftest = loadPackage(join(ROOT, "judge-selftest"));

  it("rejects an --only name that matches no reference (a typo is not a pass)", () => {
    expect(() => selectReferences(teamWallet.references, ["flawed/idr"], "docker-insecure-dev")).toThrow(
      /--only: no reference named flawed\/idr/,
    );
  });

  it("selects the named references", () => {
    const s = selectReferences(teamWallet.references, ["flawed/idor", "correct/ts"], "docker-insecure-dev");
    expect(s.run.map((r) => r.name).sort()).toEqual(["correct/ts", "flawed/idor"]);
    expect(s.skipped).toEqual([]);
  });

  it("skips references meant for other runner classes", () => {
    const dev = selectReferences(selftest.references, undefined, "docker-insecure-dev");
    expect(dev.skipped.map((r) => r.name)).toEqual(["flawed/egress-build"]);
    expect(dev.run.map((r) => r.name)).not.toContain("flawed/egress-build");
    const e2b = selectReferences(selftest.references, undefined, "e2b");
    expect(e2b.run.map((r) => r.name)).toContain("flawed/egress-build");
  });
});

describe("refuseKeep", () => {
  it("refuses --keep outside epiq judge", () => {
    expect(() => refuseKeep("epiq problem validate", true)).toThrow(
      /--keep is only supported by `epiq judge`/,
    );
    expect(() => refuseKeep("epiq problem calibrate", true)).toThrow(/--keep/);
    expect(() => refuseKeep("epiq problem validate", false)).not.toThrow();
    expect(() => refuseKeep("epiq problem validate", undefined)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------

function check(id: string, outcome: ScoredCheck["outcome"]): ScoredCheck {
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
  };
}

function outcome(
  verdict: Report["verdict"],
  checks: ScoredCheck[],
  extra: Partial<Report> = {},
): JudgeOutcome {
  return {
    report: {
      schema: "epiq/report@1",
      runId: "r",
      mode: "FULL",
      problem: { id: "p", version: "v" },
      judgeVersion: "0",
      runnerClass: "docker-insecure-dev",
      verdict,
      verdictDetail: [],
      score: { total: 0, functional: 0, security: 0, reliability: 0, performance: 0, quality: 0 },
      gates: [],
      checks,
      timings: { startedAt: "", finishedAt: "", totalMs: 0 },
      ...extra,
    },
    debug: {},
  };
}

const correct: Reference = {
  name: "correct/ts",
  kind: "correct",
  dir: ".",
  expected: { verdict: "ACCEPTED", failing: [] },
};
const idor: Reference = {
  name: "flawed/idor",
  kind: "flawed",
  dir: ".",
  expected: ExpectedOutcome.parse({ verdict: "SECURITY_BREACH", failing: ["S.idor"] }),
};

/** A fake judge that gives each reference the outcome it should get. */
const honestJudge = async (ref: Reference): Promise<JudgeOutcome> =>
  ref.kind === "correct"
    ? outcome("ACCEPTED", [check("S.idor", "PASS")])
    : outcome("SECURITY_BREACH", [check("S.idor", "FAIL")]);

describe("runValidation", () => {
  it("passes when every queued run happened and matched", async () => {
    const seen: string[] = [];
    const r = await runValidation({
      refs: [correct, idor],
      repeat: 2,
      jobs: 3,
      judgeRef: async (ref, label) => {
        seen.push(label);
        return honestJudge(ref);
      },
    });
    expect(r).toMatchObject({ ok: true, queued: 4, summary: "all 4 runs matched their expected outcome" });
    expect(seen.sort()).toEqual(["correct/ts#1", "correct/ts#2", "flawed/idor#1", "flawed/idor#2"]);
  });

  it("fails when nothing was judged (every reference filtered out)", async () => {
    const r = await runValidation({ refs: [], repeat: 1, jobs: 1, judgeRef: honestJudge });
    expect(r).toMatchObject({
      ok: false,
      queued: 0,
      summary: "no reference was judged: nothing was validated",
    });
  });

  it("fails when a run does not match, and records judge crashes as problems", async () => {
    const r = await runValidation({
      refs: [correct, idor],
      repeat: 1,
      jobs: 1,
      judgeRef: async (ref) => {
        if (ref.kind === "flawed") throw new Error("flaw.patch does not apply");
        return outcome("ACCEPTED", [check("S.idor", "FAIL")]);
      },
    });
    expect(r.ok).toBe(false);
    expect(r.runs.find((x) => x.ref.name === "flawed/idor")?.problems).toEqual(["flaw.patch does not apply"]);
    expect(r.runs.find((x) => x.ref.name === "correct/ts")?.problems).toEqual(
      expect.arrayContaining(["correct reference: S.idor was FAIL"]),
    );
  });
});

describe("decide", () => {
  it("fails when fewer runs happened than were queued", () => {
    expect(decide([{ ref: correct, attempt: 1, label: "correct/ts", problems: [] }], 2)).toEqual({
      ok: false,
      summary: "only 1 of 2 queued runs happened",
    });
  });
});

describe("assessRun", () => {
  it("flags a canary in the report", () => {
    const o = outcome("ACCEPTED", [
      { ...check("S.idor", "PASS"), message: "saw EPIQ-CANARY-0123456789abcdef01234567" },
    ]);
    expect(assessRun(correct, o).join("\n")).toMatch(/report contains a canary/);
  });

  it("does not count a judge ERROR as the expected failure", () => {
    const o = outcome("SECURITY_BREACH", [check("S.idor", "ERROR")]);
    expect(assessRun(idor, o)).toEqual(expect.arrayContaining(["expected S.idor to fail, but it was ERROR"]));
  });
});
