/**
 * Reading a harness batch's results (pure, so it is unit-tested without sandboxes).
 *
 * The harness appends one CheckResult JSON object per line as each check finishes (JSONL), so a batch
 * that is killed keeps the checks it finished. Checks without a result line are then attributed:
 *   - the runner cut the file off, or a complete line is garbage  -> ERROR (judge fault);
 *   - the batch ran out of time                                   -> the submission's time limit;
 *   - the harness crashed for another reason                      -> ERROR (judge fault);
 *   - a clean exit without the line in a final phase              -> ERROR (judge fault);
 *   - a clean exit in a non-final phase                           -> no result: the check continues.
 */
import { CheckResult, type CheckMeta } from "@epiq/contracts";

type MetaLike = Pick<CheckMeta, "id" | "stage">;

export function errorResult(id: string, message: string): CheckResult {
  return { id, outcome: "ERROR", positiveControl: "NOT_APPLICABLE", message, durationMs: 0 };
}

/**
 * Running out of time is the submission's problem (the app is what was slow), never a judge fault. It
 * mirrors the harness's own phase cap: FAIL where FAIL means "did not do it" (contract, functional,
 * performance), INCONCLUSIVE where FAIL means "breach proven" (security, reliability). INCONCLUSIVE is
 * never ACCEPTED (it maps to WRONG_BEHAVIOR when blocking). Host suspensions are told apart separately
 * (hostSuspend.ts) and turn the whole run into JUDGE_ERROR.
 */
export function timeLimitResult(meta: MetaLike, why: string): CheckResult {
  const judged = meta.stage === "security" || meta.stage === "reliability";
  return {
    id: meta.id,
    outcome: judged ? "INCONCLUSIVE" : "FAIL",
    positiveControl: "NOT_APPLICABLE",
    message: `time limit exceeded: ${why}`,
    durationMs: 0,
  };
}

export interface ParsedResults {
  results: CheckResult[];
  /** Complete lines (newline-terminated) that are not a valid CheckResult. */
  badLines: number;
}

/** Parse JSONL leniently: a cut-off last line (the harness was killed mid-write) is ignored. */
export function parseResultLines(text: string): ParsedResults {
  const results: CheckResult[] = [];
  let badLines = 0;
  const lines = text.split("\n");
  // Everything after the last "\n" is an unterminated tail: keep it only if it happens to be whole.
  const tail = lines.pop() ?? "";
  const parse = (line: string): CheckResult | null => {
    try {
      const r = CheckResult.safeParse(JSON.parse(line));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  };
  for (const line of lines) {
    if (line.trim() === "") continue;
    const r = parse(line);
    if (r) results.push(r);
    else badLines++;
  }
  if (tail.trim() !== "") {
    const r = parse(tail);
    if (r) results.push(r);
  }
  return { results, badLines };
}

export interface BatchOutcome {
  metas: readonly MetaLike[];
  /** Whether this is the check's last phase (a missing line then means "no result"). */
  final: boolean;
  exec: { exitCode: number; timedOut: boolean; stderr: string };
  /** The results file as read back, or null if it does not exist. */
  file: { text: string; truncated: boolean } | null;
  /** Why the batch ran out of time, for the "time limit exceeded: …" message. */
  timeLimitWhy: string;
}

export function collectBatchResults(b: BatchOutcome): CheckResult[] {
  const wanted = new Set(b.metas.map((m) => m.id));
  const parsed = b.file ? parseResultLines(b.file.text) : { results: [], badLines: 0 };
  const got = new Map<string, CheckResult>();
  // Only ids of this batch; the first line per id wins.
  for (const r of parsed.results) if (wanted.has(r.id) && !got.has(r.id)) got.set(r.id, r);

  const fault = b.file?.truncated
    ? "the harness results file exceeded the runner's capture limit"
    : parsed.badLines > 0
      ? "harness produced an invalid results file"
      : null;

  const out: CheckResult[] = [];
  for (const m of b.metas) {
    const r = got.get(m.id);
    if (r) out.push(r);
    else if (fault) out.push(errorResult(m.id, fault));
    else if (b.exec.timedOut) out.push(timeLimitResult(m, b.timeLimitWhy));
    else if (b.exec.exitCode !== 0) out.push(errorResult(m.id, `harness failed: ${tail(b.exec.stderr, 8)}`));
    else if (!b.file) out.push(errorResult(m.id, "harness produced no results file"));
    else if (b.final) out.push(errorResult(m.id, "harness produced no result for this check"));
    // Non-final phase, clean exit, no line: the check did not end early and goes on to its next step.
  }
  return out;
}

function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n").slice(-2_000);
}
