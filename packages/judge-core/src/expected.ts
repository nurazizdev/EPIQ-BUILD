/**
 * Package validation rule 3 (PROBLEM_PACKAGE_SPEC §6): a flawed reference must get exactly its expected
 * verdict, its declared checks must fail, and no other blocking check may fail.
 *
 * A judge ERROR is never evidence of detection: it means the check could not reach a conclusion. So an
 * expected-failing check must FAIL or be INCONCLUSIVE, and an ERROR on any check (blocking or not) is a
 * validation problem. Gate verdicts carry no checks, so `detail` pins down why the gate failed.
 */
import type { ExpectedOutcome, Report, Verdict } from "@epiq/contracts";

export interface ExpectationResult {
  ok: boolean;
  problems: string[];
}

/** Verdicts decided by a gate (intake, build, boot) before any check runs. */
export const GATE_VERDICTS: ReadonlySet<Verdict> = new Set<Verdict>([
  "REJECTED",
  "BUILD_FAILED",
  "BOOT_FAILED",
]);

/** Outcomes that show a check detected the flaw. */
const DETECTED = new Set(["FAIL", "INCONCLUSIVE"]);
/** Outcomes that break the verdict when a blocking check has them unexpectedly. */
const BAD = new Set(["FAIL", "INCONCLUSIVE", "ERROR"]);

export function compareToExpected(report: Report, expected: ExpectedOutcome): ExpectationResult {
  const problems: string[] = [];
  if (report.verdict !== expected.verdict) {
    problems.push(
      `verdict ${report.verdict} (${report.verdictDetail.join(", ")}), expected ${expected.verdict}`,
    );
  }
  for (const entry of expected.detail ?? []) {
    const anyOf = typeof entry === "string" ? [entry] : entry;
    if (!anyOf.some((pattern) => report.verdictDetail.some((d) => d.includes(pattern))))
      problems.push(
        `verdict detail does not mention ${anyOf.map((p) => `"${p}"`).join(" or ")} (got: ${report.verdictDetail.join(" | ")})`,
      );
  }
  const byId = new Map(report.checks.map((c) => [c.id, c]));
  for (const id of expected.failing) {
    const c = byId.get(id);
    if (!c) problems.push(`expected failing check ${id} was not run`);
    else if (!DETECTED.has(c.outcome))
      problems.push(
        `expected ${id} to fail, but it was ${c.outcome}${c.outcome === "ERROR" && c.message ? ` (${c.message})` : ""}`,
      );
  }
  const allowed = new Set(expected.failing);
  for (const c of report.checks) {
    if (allowed.has(c.id)) continue;
    if (c.outcome === "ERROR" || (c.blocking && BAD.has(c.outcome))) {
      const kind = c.outcome === "ERROR" ? "judge ERROR" : `blocking ${c.outcome}`;
      problems.push(`unexpected ${kind}: ${c.id}${c.message ? ` (${c.message})` : ""}`);
    }
  }
  return { ok: problems.length === 0, problems };
}
