/**
 * `epiq problem validate` core (PROBLEM_PACKAGE_SPEC §6, the publishing gate): argument checks, reference
 * selection, the run queue and the final decision. The judge is injected, so all of it is unit-tested
 * without a sandbox. A validation that judged nothing, or less than it queued, never passes.
 */
import type { Report } from "@epiq/contracts";
import { compareToExpected, type JudgeOutcome } from "@epiq/judge-core";
import { runsOn, type Reference } from "./problemPackage.ts";

/** Strings that must never appear in a report (see judge-selftest). */
export const CANARY = /EPIQ-(?:LOG)?CANARY-[0-9a-f]{24}/;

/** `--name N`: an integer ≥ 1, or `fallback` when the option was not given. */
export function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 1)
    throw new Error(`--${name} must be a whole number ≥ 1 (got "${raw}")`);
  return n;
}

/** Names given to --only, or undefined for "all". Empty items are an error, not "nothing". */
export function parseOnly(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(",").map((s) => s.trim());
  if (names.some((n) => n === "")) throw new Error(`--only has an empty name (got "${raw}")`);
  return names;
}

/**
 * The references to judge on `runnerClass`, and the ones skipped because they are meaningful only on
 * other runner classes. An --only name that matches no reference is an error (a typo must not turn the
 * gate into a silent pass).
 */
export function selectReferences(
  refs: readonly Reference[],
  only: readonly string[] | undefined,
  runnerClass: string,
): { run: Reference[]; skipped: Reference[] } {
  const unknown = (only ?? []).filter((n) => !refs.some((r) => r.name === n));
  if (unknown.length > 0)
    throw new Error(
      `--only: no reference named ${unknown.join(", ")} (have: ${refs.map((r) => r.name).join(", ")})`,
    );
  const selected = refs.filter((r) => !only || only.includes(r.name));
  return {
    run: selected.filter((r) => runsOn(r, runnerClass)),
    skipped: selected.filter((r) => !runsOn(r, runnerClass)),
  };
}

/**
 * --keep leaves every run's privileged target, tester and network behind. One run (`epiq judge`) is a
 * debugging aid; dozens (validate, calibrate) exhaust memory and the network pool and turn later runs
 * into false FAILs and JUDGE_ERRORs.
 */
export function refuseKeep(command: string, keep: boolean | undefined): void {
  if (keep) throw new Error(`--keep is only supported by \`epiq judge\`, not \`${command}\``);
}

/** Everything that is wrong with one reference run (empty when it matched its expected outcome). */
export function assessRun(ref: Reference, outcome: JudgeOutcome): string[] {
  const problems = compareToExpected(outcome.report, ref.expected).problems;
  if (ref.kind === "correct") {
    // ERRORs are already reported by compareToExpected.
    for (const ch of outcome.report.checks) {
      if (ch.outcome !== "PASS" && ch.outcome !== "SKIPPED" && ch.outcome !== "ERROR")
        problems.push(`correct reference: ${ch.id} was ${ch.outcome}`);
    }
  }
  // Canaries are planted by self-test checks (and may be by any package): seeing one in a report
  // means hidden data reached what a contestant can read.
  const leak = JSON.stringify(outcome.report).match(CANARY);
  if (leak) problems.push(`report contains a canary (${leak[0]}): hidden data leaked into the report`);
  if (problems.length && outcome.debug.error) problems.push(outcome.debug.error);
  return problems;
}

export interface RefRun {
  ref: Reference;
  attempt: number;
  label: string;
  report?: Report;
  problems: string[];
}

export interface ValidationPlan {
  refs: readonly Reference[];
  repeat: number;
  jobs: number;
  /** Judge one reference (materialize, run, clean up). */
  judgeRef: (ref: Reference, label: string) => Promise<JudgeOutcome>;
  /** Called after every run, e.g. to print it. */
  onRun?: (run: RefRun) => void;
}

export interface ValidationResult {
  ok: boolean;
  runs: RefRun[];
  queued: number;
  summary: string;
}

export async function runValidation(plan: ValidationPlan): Promise<ValidationResult> {
  const queue: { ref: Reference; attempt: number }[] = [];
  for (let a = 1; a <= plan.repeat; a++) for (const ref of plan.refs) queue.push({ ref, attempt: a });
  const queued = queue.length;

  const runs: RefRun[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { ref, attempt } = item;
      const label = plan.repeat > 1 ? `${ref.name}#${attempt}` : ref.name;
      const run: RefRun = { ref, attempt, label, problems: [] };
      try {
        const outcome = await plan.judgeRef(ref, label);
        run.report = outcome.report;
        run.problems = assessRun(ref, outcome);
      } catch (e) {
        run.problems.push((e as Error).message);
      }
      runs.push(run);
      plan.onRun?.(run);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, plan.jobs) }, worker));
  return { ...decide(runs, queued), runs, queued };
}

/** The gate's decision: every queued run happened and matched. Zero runs is a failure, not a pass. */
export function decide(runs: readonly RefRun[], queued: number): { ok: boolean; summary: string } {
  if (queued === 0 || runs.length === 0)
    return { ok: false, summary: "no reference was judged: nothing was validated" };
  if (runs.length !== queued)
    return { ok: false, summary: `only ${runs.length} of ${queued} queued runs happened` };
  const failed = runs.filter((r) => r.problems.length > 0);
  return failed.length === 0
    ? { ok: true, summary: `all ${runs.length} runs matched their expected outcome` }
    : { ok: false, summary: `${failed.length} of ${runs.length} runs did not match their expected outcome` };
}
