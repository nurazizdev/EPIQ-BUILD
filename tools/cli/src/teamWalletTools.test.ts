// Unit tests for how the Team Wallet tool-driven checks judge their tools' output: Schemathesis for
// C.contract.openapi (findings C0, C1, F20) and the shared tool runner (problems/team-wallet/tests/lib).
// They live here because files under a package's tests/ ship to the tester.
import { describe, expect, it } from "vitest";
import {
  judgeContract,
  type SchemathesisReport,
} from "../../../problems/team-wallet/tests/contract/report.ts";
import {
  classifyEnd,
  runTool,
  scrub,
  tail,
  type ToolEnd,
} from "../../../problems/team-wallet/tests/lib/tools.ts";
import {
  DROPPED,
  DURATION,
  FAILED,
  LOGIN_DURATION,
  REQS,
  judgeLoad,
  type K6Summary,
} from "../../../problems/team-wallet/tests/performance/summary.ts";

/** A clean 4.36.4 report (shape from schemathesis/cli/json_report.py). */
function report(over: Partial<SchemathesisReport> = {}): SchemathesisReport {
  return {
    complete: true,
    stop_reason: "max_time",
    exit_code: 0,
    operations: { total: 10, selected: 10, tested: 10, errored: 0, skipped: 0, skip_reasons: [] },
    test_cases: { generated: 2500, unique_failures: 0 },
    failures: [],
    errors: [],
    ...over,
  };
}

const exited = (code: number): ToolEnd => ({ kind: "exited", code });
const judge = (end: ToolEnd, r: SchemathesisReport | null) =>
  judgeContract({ end, report: r, stderrTail: "tail", durationS: 31, maxTimeS: 30, killAfterS: 75 });

describe("judgeContract (C0, C1, F20)", () => {
  it("a clean run over every operation passes", () => {
    const d = judge(exited(0), report());
    expect(d.outcome).toBe("PASS");
    expect(d.message).toMatch(/2500 generated requests across all 10 operations/);
    expect(d.metrics).toMatchObject({ operationsTested: 10, operationsSelected: 10, exitCode: 0 });
  });

  it("an ST failure is the contestant's", () => {
    const d = judge(
      exited(1),
      report({
        failures: [{ code: "ST101", title: "Server error", operations: ["POST /transfers"] }],
      }),
    );
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/ST101 Server error \(POST \/transfers\)/);
  });

  it("network errors (timeouts, dropped connections) are the contestant's", () => {
    const d = judge(exited(1), report({ errors: [{ title: "Network Error", count: 3 }] }));
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/Network Error ×3/);
  });

  it("an app that stopped answering fails", () => {
    const d = judge(exited(1), report({ stop_reason: "server_unavailable" }));
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/stopped responding/);
  });

  it("an internal error (exit 2, run never finished) is the judge's, not a failure", () => {
    const d = judge(
      exited(2),
      report({
        complete: false,
        stop_reason: "error",
        exit_code: 2,
        operations: { total: 10, selected: 10, tested: 4, errored: 0, skipped: 6, skip_reasons: [] },
        errors: [{ title: "Test Execution Error", count: 1 }],
      }),
    );
    expect(d.outcome).toBe("ERROR");
    expect(d.message).toMatch(/Test Execution Error/);
  });

  it("a hook error is the judge's even with exit 1", () => {
    const d = judge(exited(1), report({ errors: [{ title: "Hook Error", count: 1 }] }));
    expect(d.outcome).toBe("ERROR");
  });

  it("an aborted run without failures or errors never passes", () => {
    expect(judge(exited(1), report({ complete: false, stop_reason: "error" })).outcome).toBe("ERROR");
    expect(judge(exited(130), report({ stop_reason: "interrupted" })).outcome).toBe("ERROR");
  });

  it("exit 2 on an otherwise clean report is the judge's", () => {
    expect(judge(exited(2), report()).outcome).toBe("ERROR");
  });

  it("a real failure wins over a judge-side error, and both are named", () => {
    const d = judge(
      exited(1),
      report({
        failures: [{ code: "ST102", title: "Undocumented status code", operations: ["GET /wallets"] }],
        errors: [{ title: "Hook Error", count: 1 }],
      }),
    );
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/ST102/);
    expect(d.message).toMatch(/judge-side errors, not held against you: Hook Error ×1/);
  });

  it("operations left untested because the app was too slow never pass", () => {
    const d = judge(
      exited(0),
      report({
        operations: {
          total: 10,
          selected: 10,
          tested: 3,
          errored: 0,
          skipped: 7,
          skip_reasons: ["Time limit reached"],
        },
      }),
    );
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/reached only 3 of 10 operations/);
    expect(d.metrics).toMatchObject({ operationsTested: 3, operationsSkipped: 7 });
  });

  it("operations left untested for another reason are the judge's", () => {
    const d = judge(
      exited(0),
      report({
        operations: {
          total: 10,
          selected: 10,
          tested: 9,
          errored: 0,
          skipped: 1,
          skip_reasons: ["No checks ran"],
        },
      }),
    );
    expect(d.outcome).toBe("ERROR");
  });

  it("an operation filter that drops part of the contract is a package bug", () => {
    const d = judge(
      exited(0),
      report({ operations: { total: 10, selected: 8, tested: 8, errored: 0, skipped: 0, skip_reasons: [] } }),
    );
    expect(d.outcome).toBe("ERROR");
  });

  it("no report after a clean exit is the judge's", () => {
    expect(judge(exited(0), null).outcome).toBe("ERROR");
  });

  it("killed by a signal (e.g. out of memory on huge responses) is inconclusive, not 'could not start'", () => {
    const d = judge({ kind: "killed", signal: "SIGKILL" }, null);
    expect(d.outcome).toBe("INCONCLUSIVE");
    expect(d.message).toMatch(/killed by SIGKILL/);
    expect(d.message).toMatch(/out of memory/);
  });

  it("our own time limit is the app's (its answers kept the fuzzer busy)", () => {
    expect(judge({ kind: "timed-out" }, null).outcome).toBe("FAIL");
  });

  it("a tool that could not start is the judge's", () => {
    const d = judge({ kind: "not-started", detail: "spawn schemathesis ENOENT" }, null);
    expect(d.outcome).toBe("ERROR");
    expect(d.message).toMatch(/could not be started/);
  });
});

describe("tool runner (F20)", () => {
  it("only a spawn error means 'not started'", () => {
    expect(classifyEnd({ spawnError: "ENOENT", code: null, signal: null, killedByUs: false }).kind).toBe(
      "not-started",
    );
  });
  it("a signal is a kill, not a failed start", () => {
    expect(classifyEnd({ code: null, signal: "SIGKILL", killedByUs: false })).toEqual({
      kind: "killed",
      signal: "SIGKILL",
    });
  });
  it("our own timer is a timeout", () => {
    expect(classifyEnd({ code: null, signal: "SIGKILL", killedByUs: true }).kind).toBe("timed-out");
  });
  it("an exit code is an exit", () => {
    expect(classifyEnd({ code: 107, signal: null, killedByUs: false })).toEqual({
      kind: "exited",
      code: 107,
    });
  });
  it("a missing binary is reported as not started", async () => {
    const r = await runTool("epiq-no-such-tool-xyz", [], { env: {}, timeoutMs: 5_000 });
    expect(classifyEnd(r).kind).toBe("not-started");
  });
  it("a real exit code comes through", async () => {
    const r = await runTool(process.execPath, ["-e", "process.stderr.write('boom\\n'); process.exit(3)"], {
      env: {},
      timeoutMs: 10_000,
    });
    expect(classifyEnd(r)).toEqual({ kind: "exited", code: 3 });
    expect(r.stderr).toMatch(/boom/);
  });
  it("our time limit kills the tool and says so", async () => {
    const r = await runTool(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
      env: {},
      timeoutMs: 300,
    });
    expect(classifyEnd(r).kind).toBe("timed-out");
  });
  it("a cancelled check kills its tool at once", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const p = runTool(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
      env: {},
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(new Error("phase cap")), 200);
    const r = await p;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(classifyEnd(r)).toEqual({ kind: "killed", signal: "SIGKILL" });
  });
  it("scrub and tail", () => {
    expect(scrub("token abc and abc", ["abc", ""])).toBe("token [Filtered] and [Filtered]");
    expect(tail("a\n\nb\nc\nd\n", 2)).toBe("c | d");
  });
});

describe("judgeLoad (C3, C6, F20)", () => {
  const slo = { p95Ms: 200, maxErrorRate: 0.01, basis: "test" };
  /** A k6 summary as mixed.k6.js writes it. `rate` is k6's whole-run rate, deliberately off. */
  function summary(o: { requests: number; failedRate?: number; dropped?: number; p95?: number }): K6Summary {
    return {
      metrics: {
        [DURATION]: { values: { "p(95)": o.p95 ?? 40, med: 10 } },
        [LOGIN_DURATION]: { values: { "p(95)": 90 } },
        [FAILED]: { values: { rate: o.failedRate ?? 0 } },
        [REQS]: { values: { count: o.requests, rate: o.requests / 22.6 } },
        ...(o.dropped ? { [DROPPED]: { values: { count: o.dropped } } } : {}),
      },
    };
  }
  const judgeK6 = (end: ToolEnd, s: K6Summary | null, withSlo = true) =>
    judgeLoad({
      end,
      summary: s,
      stderrTail: "setup: register returned HTTP 500: oops",
      rate: 100,
      durationS: 20,
      killAfterS: 120,
      slo: withSlo ? slo : null,
    });

  it("rps is requests over the 20 s arrival window, not k6's whole-run rate", () => {
    const d = judgeK6(exited(0), summary({ requests: 2000 }));
    expect(d.outcome).toBe("PASS");
    expect(d.metrics?.["rps"]).toBe(100);
  });

  it("a setup() failure still writes a summary; the exit code and stderr make the message", () => {
    const d = judgeK6(exited(107), summary({ requests: 0 }));
    expect(d.outcome).toBe("FAIL");
    expect(d.message).toMatch(/could not start \(k6 exit 107\)/);
    expect(d.message).toMatch(/register returned HTTP 500/);
  });

  it("no summary at all after a failed run is still the app's load test failing", () => {
    expect(judgeK6(exited(107), null).message).toMatch(/could not run \(k6 exit 107\)/);
  });

  it("no summary after a clean exit is the judge's", () => {
    expect(judgeK6(exited(0), null).outcome).toBe("ERROR");
  });

  it("arrivals cut off at the end count as failed", () => {
    // 1,950 completed, nothing dropped: 50 arrivals never finished within gracefulStop.
    const d = judgeK6(exited(0), summary({ requests: 1950 }));
    expect(d.metrics?.["interrupted"]).toBe(50);
    expect(d.metrics?.["errorRate"]).toBe(0.025);
    expect(d.outcome).toBe("FAIL");
  });

  it("one arrival more than scheduled is not negative interruptions", () => {
    const d = judgeK6(exited(0), summary({ requests: 2001 }));
    expect(d.metrics?.["interrupted"]).toBe(0);
    expect(d.outcome).toBe("PASS");
  });

  it("dropped arrivals count as failed", () => {
    const d = judgeK6(exited(0), summary({ requests: 1843, dropped: 157 }));
    expect(d.metrics?.["errorRate"]).toBe(0.0785);
    expect(d.outcome).toBe("FAIL");
  });

  it("p95 over the SLO fails with a ratio", () => {
    const d = judgeK6(exited(0), summary({ requests: 2000, p95: 300 }));
    expect(d.outcome).toBe("FAIL");
    expect(d.metrics?.["sloRatio"]).toBe(1.5);
  });

  it("no calibration: measured and skipped", () => {
    expect(judgeK6(exited(0), summary({ requests: 2000 }), false).outcome).toBe("SKIP");
  });

  it("k6 killed by a signal is inconclusive, not 'could not be started'", () => {
    const d = judgeK6({ kind: "killed", signal: "SIGKILL" }, null);
    expect(d.outcome).toBe("INCONCLUSIVE");
    expect(d.message).toMatch(/k6 was killed by SIGKILL/);
  });

  it("k6 missing is the judge's", () => {
    expect(judgeK6({ kind: "not-started", detail: "ENOENT" }, null).outcome).toBe("ERROR");
  });
});
