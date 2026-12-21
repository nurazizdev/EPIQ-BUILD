import { describe, expect, it } from "vitest";
import type { CheckMeta, CheckResult, GateResult, ScoredCheck } from "@epiq/contracts";
import {
  collectBatchResults,
  parseResultLines,
  timeLimitResult,
  type BatchOutcome,
} from "./harnessResults.ts";
import { computeVerdict } from "./verdict.ts";

const metas: Pick<CheckMeta, "id" | "stage">[] = [
  { id: "F.a.one", stage: "functional" },
  { id: "S.authz.idor", stage: "security" },
  { id: "R.race.spend", stage: "reliability" },
  { id: "P.load.mixed", stage: "performance" },
  { id: "C.schema.ok", stage: "contract" },
];

const line = (r: Partial<CheckResult> & { id: string }) =>
  JSON.stringify({ outcome: "PASS", positiveControl: "NOT_APPLICABLE", durationMs: 5, ...r });

const ok = { exitCode: 0, timedOut: false, stderr: "" };
const killed = { exitCode: 124, timedOut: true, stderr: "" };

function collect(b: Partial<BatchOutcome>) {
  return collectBatchResults({
    metas,
    final: true,
    exec: ok,
    file: { text: "", truncated: false },
    timeLimitWhy: "the run reached the problem's 1500 s total time limit",
    ...b,
  });
}

const outcomes = (rs: CheckResult[]) => rs.map((r) => [r.id, r.outcome]);

describe("parseResultLines", () => {
  it("parses one result per line and tolerates a cut-off last line", () => {
    const text = `${line({ id: "a" })}\n${line({ id: "b", outcome: "FAIL" })}\n{"id":"c","outc`;
    const p = parseResultLines(text);
    expect(p.results.map((r) => r.id)).toEqual(["a", "b"]);
    expect(p.badLines).toBe(0);
  });

  it("accepts an unterminated last line that is complete", () => {
    expect(parseResultLines(`${line({ id: "a" })}\n${line({ id: "b" })}`).results).toHaveLength(2);
  });

  it("counts garbage and schema-invalid complete lines, never throws", () => {
    const text = `not json\n${line({ id: "a" })}\n{"id":"b","outcome":"MAYBE","durationMs":1}\n\n`;
    const p = parseResultLines(text);
    expect(p.results.map((r) => r.id)).toEqual(["a"]);
    expect(p.badLines).toBe(2);
  });
});

describe("collectBatchResults", () => {
  it("keeps every result of a clean batch", () => {
    const text = metas.map((m) => line({ id: m.id })).join("\n") + "\n";
    expect(collect({ file: { text, truncated: false } }).every((r) => r.outcome === "PASS")).toBe(true);
  });

  it("a timed-out batch keeps finished checks and charges the app for the rest", () => {
    const text = `${line({ id: "S.authz.idor", outcome: "FAIL", positiveControl: "PASS" })}\n${line({ id: "F.a.one" })}\n{"id":"R.ra`;
    const rs = collect({ exec: killed, file: { text, truncated: false } });
    expect(outcomes(rs)).toEqual([
      ["F.a.one", "PASS"],
      ["S.authz.idor", "FAIL"],
      ["R.race.spend", "INCONCLUSIVE"],
      ["P.load.mixed", "FAIL"],
      ["C.schema.ok", "FAIL"],
    ]);
    expect(rs[2]?.message).toBe("time limit exceeded: the run reached the problem's 1500 s total time limit");
  });

  it("a timeout without any results file is still the app's time limit", () => {
    expect(outcomes(collect({ exec: killed, file: null })).map(([, o]) => o)).toEqual([
      "FAIL",
      "INCONCLUSIVE",
      "INCONCLUSIVE",
      "FAIL",
      "FAIL",
    ]);
  });

  it("a crash unrelated to time is a judge fault, for the unfinished checks only", () => {
    const rs = collect({
      exec: { exitCode: 1, timedOut: false, stderr: "harness error: boom" },
      file: { text: `${line({ id: "F.a.one", outcome: "FAIL" })}\n`, truncated: false },
    });
    expect(outcomes(rs)).toEqual([
      ["F.a.one", "FAIL"],
      ["S.authz.idor", "ERROR"],
      ["R.race.spend", "ERROR"],
      ["P.load.mixed", "ERROR"],
      ["C.schema.ok", "ERROR"],
    ]);
    expect(rs[1]?.message).toContain("boom");
  });

  it("a results file the runner cut off is a judge fault for the unfinished checks, even on timeout", () => {
    const text = `${line({ id: "F.a.one", outcome: "FAIL" })}\n{"id":"S.au`;
    const rs = collect({ exec: killed, file: { text, truncated: true } });
    expect(outcomes(rs)).toEqual([
      ["F.a.one", "FAIL"],
      ["S.authz.idor", "ERROR"],
      ["R.race.spend", "ERROR"],
      ["P.load.mixed", "ERROR"],
      ["C.schema.ok", "ERROR"],
    ]);
    expect(rs[1]?.message).toContain("capture limit");
  });

  it("a corrupt complete line makes missing checks ERROR, not a time limit", () => {
    const text = `garbage\n${line({ id: "F.a.one" })}\n`;
    const rs = collect({ exec: killed, file: { text, truncated: false } });
    expect(rs[0]?.outcome).toBe("PASS");
    expect(rs.slice(1).every((r) => r.outcome === "ERROR")).toBe(true);
  });

  it("a clean final phase without a line is a judge fault", () => {
    const rs = collect({ file: { text: `${line({ id: "F.a.one" })}\n`, truncated: false } });
    expect(rs.slice(1).every((r) => r.outcome === "ERROR" && r.message?.includes("no result"))).toBe(true);
  });

  it("a clean non-final phase without a line means the check continues", () => {
    expect(collect({ final: false, file: { text: "", truncated: false } })).toEqual([]);
  });

  it("a non-final phase that ran out of time ends the check", () => {
    const rs = collect({ final: false, exec: killed, metas: [metas[2]!] });
    expect(outcomes(rs)).toEqual([["R.race.spend", "INCONCLUSIVE"]]);
  });

  it("ignores lines for other ids and duplicate lines", () => {
    const text = [
      line({ id: "X.not.mine", outcome: "FAIL" }),
      line({ id: "F.a.one", outcome: "FAIL" }),
      line({ id: "F.a.one", outcome: "PASS" }),
    ].join("\n");
    const rs = collect({ metas: [metas[0]!], file: { text: `${text}\n`, truncated: false } });
    expect(outcomes(rs)).toEqual([["F.a.one", "FAIL"]]);
  });
});

describe("time limits are the app's problem, never JUDGE_ERROR (F16, F28)", () => {
  const gates: GateResult[] = ["intake", "build", "boot"].map((gate) => ({
    gate: gate as GateResult["gate"],
    ok: true,
    durationMs: 1,
  }));
  const problem = {
    scoring: {
      functional: 40,
      security: 30,
      reliability: 15,
      performance: 5,
      quality: 10,
      change_request: 30,
    },
    subtasks: [],
  };
  const scored = (r: CheckResult, stage: ScoredCheck["stage"]): ScoredCheck => ({
    id: r.id,
    stage,
    group: stage,
    title: r.id,
    publicMessage: r.id,
    blocking: true,
    origin: "base",
    pretest: false,
    steps: [{ run: "run" }],
    ...(stage === "security" ? { severity: "critical" as const, cwe: "CWE-639" } : {}),
    outcome: r.outcome,
    positiveControl: r.positiveControl,
    message: r.message,
    durationMs: r.durationMs,
  });

  it("an honest but slow app gets a contestant verdict, not JUDGE_ERROR", () => {
    const checks = [
      scored(
        { id: "F.a.one", outcome: "PASS", positiveControl: "NOT_APPLICABLE", durationMs: 1 },
        "functional",
      ),
      scored(timeLimitResult(metas[1]!, "x"), "security"),
      scored(timeLimitResult(metas[2]!, "x"), "reliability"),
    ];
    const v = computeVerdict({ mode: "FULL", gates, checks, problem });
    expect(v.verdict).toBe("WRONG_BEHAVIOR");
  });

  it("a breach proven before the batch was killed stays a breach", () => {
    const text = `${line({ id: "S.authz.idor", outcome: "FAIL", positiveControl: "PASS" })}\n`;
    const rs = collect({ exec: killed, file: { text, truncated: false } });
    const stage = new Map(metas.map((m) => [m.id, m.stage]));
    const checks = rs.map((r) => scored(r, stage.get(r.id)!));
    const v = computeVerdict({ mode: "FULL", gates, checks, problem });
    expect(v.verdict).toBe("SECURITY_BREACH");
    expect(v.detail).toEqual(["CWE-639"]);
  });
});
