/**
 * Judging a Schemathesis run for C.contract.openapi. Pure, so it is unit-tested without Schemathesis.
 *
 * Read against Schemathesis 4.36.4 (src/schemathesis/cli/json_report.py, engine/summary.py, engine/errors.py):
 * - `errors[]` entries are `{ title, count }`. Network trouble ("Network Error", timeouts included) and a
 *   dead app ("Server Unavailable", ...) are the app's doing. Every other title ("Hook Error", "Schema Error",
 *   "Runtime Error", "Failed Health Check", ...) is the judge's: our hooks, our schema, the tool itself.
 *   Such errors exit 1, like real failures, so the exit code alone cannot tell them apart.
 * - `stop_reason` is "max_time" on a normal run (we pass --max-time), "completed" when everything was
 *   generated first, "server_unavailable" when the app stopped answering, "error" when the engine never
 *   finished (then `complete` is false) and "interrupted" on a signal.
 * - `operations.skipped` counts operations never tested; "Time limit reached" among `skip_reasons` means
 *   the budget ran out before the fuzzer reached them, which only a slow app causes.
 * Real failures (ST1xx, each with a curl) are proof and win over everything else.
 */
import { killedMessage, type ToolEnd } from "../lib/tools.ts";

export interface SchemathesisReport {
  complete?: boolean;
  stop_reason?: string;
  exit_code?: number;
  operations?: {
    total?: number;
    selected?: number;
    tested?: number;
    errored?: number;
    skipped?: number;
    skip_reasons?: string[];
  } | null;
  test_cases?: { generated?: number; unique_failures?: number };
  failures?: { code: string; title: string; severity?: string; count?: number; operations?: string[] }[];
  errors?: unknown[];
}

/** Error titles caused by the app's behaviour (engine/errors.py EngineErrorInfo.title). */
export const APP_ERROR_TITLES = new Set([
  "Network Error",
  "Server Unavailable",
  "Unresponsive Operation",
  "Unhealthy API",
]);

const NORMAL_STOPS = new Set(["completed", "max_time", "failure_limit"]);
const SLOW_APP_SKIPS = new Set(["Time limit reached", "Server stopped responding"]);

export interface ContractDecision {
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "ERROR";
  message: string;
  metrics?: Record<string, number>;
  /** Failure and error entries, for the evidence of a FAIL. */
  details?: {
    failures: NonNullable<SchemathesisReport["failures"]>;
    errors: { title: string; count: number }[];
  };
}

function errorEntries(errors: unknown[]): { title: string; count: number }[] {
  return errors.map((e) => {
    const o = (typeof e === "object" && e !== null ? e : {}) as { title?: unknown; count?: unknown };
    return {
      title: typeof o.title === "string" ? o.title : JSON.stringify(e).slice(0, 120),
      count: typeof o.count === "number" ? o.count : 1,
    };
  });
}

export function judgeContract(input: {
  end: ToolEnd;
  /** null when no report file was written or it was not JSON. */
  report: SchemathesisReport | null;
  stderrTail: string;
  durationS: number;
  maxTimeS: number;
  killAfterS: number;
}): ContractDecision {
  const { end, report } = input;
  if (end.kind === "not-started")
    return { outcome: "ERROR", message: `schemathesis could not be started in the tester: ${end.detail}` };
  if (end.kind === "timed-out") {
    return {
      outcome: "FAIL",
      message: `contract fuzzing did not finish within ${input.killAfterS} s (its own budget is ${input.maxTimeS} s): the app's answers kept it busy`,
    };
  }
  if (end.kind === "killed") {
    return {
      outcome: "INCONCLUSIVE",
      message: `${killedMessage("schemathesis", end.signal)}, so the contract could not be checked`,
    };
  }
  const code = end.code;
  if (!report) {
    return {
      outcome: "ERROR",
      message: `schemathesis wrote no report (exit ${code}): ${input.stderrTail}`,
    };
  }

  const failures = report.failures ?? [];
  const errors = errorEntries(report.errors ?? []);
  const appErrors = errors.filter((e) => APP_ERROR_TITLES.has(e.title));
  const judgeErrors = errors.filter((e) => !APP_ERROR_TITLES.has(e.title));
  const ops = report.operations ?? undefined;
  const selected = ops?.selected ?? ops?.total ?? 0;
  const tested = ops?.tested ?? 0;
  const untested = Math.max(0, selected - tested);
  const skipReasons = ops?.skip_reasons ?? [];
  const stop = report.stop_reason ?? "unknown";
  const metrics = {
    testCases: report.test_cases?.generated ?? 0,
    uniqueFailures: report.test_cases?.unique_failures ?? 0,
    errors: errors.reduce((n, e) => n + e.count, 0),
    durationS: input.durationS,
    exitCode: code,
    operationsSelected: selected,
    operationsTested: tested,
    operationsSkipped: ops?.skipped ?? untested,
  };
  const list = (es: { title: string; count: number }[]) => es.map((e) => `${e.title} ×${e.count}`).join(", ");
  const coverage =
    untested > 0
      ? `; only ${tested} of ${selected} operations reached (${skipReasons.join(", ") || "no reason given"})`
      : "";

  // Proof first: a real failure or an app that stopped answering is the contestant's, whatever else happened.
  if (failures.length > 0 || appErrors.length > 0 || stop === "server_unavailable") {
    const summary = [
      ...failures.map((f) => `${f.code} ${f.title} (${(f.operations ?? []).join(", ")})`),
      ...(appErrors.length > 0
        ? [`request errors: ${list(appErrors)} (timeouts or dropped connections)`]
        : []),
      ...(stop === "server_unavailable" && appErrors.length === 0 ? ["the app stopped responding"] : []),
    ].join("; ");
    const internal =
      judgeErrors.length > 0 ? `; also judge-side errors, not held against you: ${list(judgeErrors)}` : "";
    return {
      outcome: "FAIL",
      message: `${metrics.testCases} generated requests: ${summary}${coverage}${internal}`,
      metrics,
      details: { failures, errors },
    };
  }
  if (judgeErrors.length > 0) {
    return {
      outcome: "ERROR",
      message: `schemathesis hit judge-side errors (exit ${code}, stop ${stop}): ${list(judgeErrors)}`,
    };
  }
  if (report.complete === false || !NORMAL_STOPS.has(stop)) {
    return {
      outcome: "ERROR",
      message: `schemathesis did not complete (exit ${code}, stop ${stop}): ${input.stderrTail}`,
    };
  }
  if (code === 2) {
    return {
      outcome: "ERROR",
      message: `schemathesis could not do its job (exit 2: configuration, schema or internal error): ${input.stderrTail}`,
    };
  }
  if (!ops || selected === 0)
    return { outcome: "ERROR", message: `schemathesis selected no operations (exit ${code})` };
  if (ops.total !== undefined && ops.selected !== undefined && ops.selected !== ops.total) {
    return {
      outcome: "ERROR",
      message: `schemathesis selected ${ops.selected} of the contract's ${ops.total} operations (package bug)`,
    };
  }
  if (untested > 0) {
    if (skipReasons.some((r) => SLOW_APP_SKIPS.has(r))) {
      return {
        outcome: "FAIL",
        message: `in ${input.maxTimeS} s, contract fuzzing reached only ${tested} of ${selected} operations (${skipReasons.join(", ")}): the app answered too slowly to be checked`,
        metrics,
      };
    }
    return {
      outcome: "ERROR",
      message: `schemathesis tested only ${tested} of ${selected} operations (${skipReasons.join(", ") || "no reason given"})`,
    };
  }
  return {
    outcome: "PASS",
    message: `${metrics.testCases} generated requests across all ${selected} operations, all conforming`,
    metrics,
  };
}
