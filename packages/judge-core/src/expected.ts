/**
 * Package validation rule 3 (PROBLEM_PACKAGE_SPEC §6): a flawed reference must get exactly its expected
 * verdict, its declared checks must fail, and no other blocking check may fail.
 */
import type { ExpectedOutcome, Report } from "@epiq/contracts";

export interface ExpectationResult {
  ok: boolean;
  problems: string[];
}

const BAD = new Set(["FAIL", "INCONCLUSIVE", "ERROR"]);

export function compareToExpected(report: Report, expected: ExpectedOutcome): ExpectationResult {
  const problems: string[] = [];
  if (report.verdict !== expected.verdict) {
    problems.push(
      `verdict ${report.verdict} (${report.verdictDetail.join(", ")}), expected ${expected.verdict}`,
    );
  }
  const byId = new Map(report.checks.map((c) => [c.id, c]));
  for (const id of expected.failing) {
    const c = byId.get(id);
    if (!c) problems.push(`expected failing check ${id} was not run`);
    else if (!BAD.has(c.outcome)) problems.push(`expected ${id} to fail, but it was ${c.outcome}`);
  }
  const allowed = new Set(expected.failing);
  for (const c of report.checks) {
    if (c.blocking && BAD.has(c.outcome) && !allowed.has(c.id)) {
      problems.push(`unexpected blocking ${c.outcome}: ${c.id}${c.message ? ` (${c.message})` : ""}`);
    }
  }
  return { ok: problems.length === 0, problems };
}
