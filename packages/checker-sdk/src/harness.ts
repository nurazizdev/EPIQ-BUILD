/**
 * Checker harness: runs inside the tester sandbox.
 *
 *   node harness.ts list   --tests <dir>
 *   node harness.ts health --config <file> --timeout <seconds>
 *   node harness.ts run    --tests <dir> --config <file> --ids <a,b> --phase <name> --final <0|1> --out <file>
 *                          [--budget-ms <ms>] [--phase-cap-ms <ms>]
 *
 * `run` appends one epiq/check-results@1 CheckResult JSON object per line (JSONL) as each check finishes,
 * so a batch killed half-way keeps the checks it finished. Non-final phases only emit results for checks
 * that ended early. Each phase is capped (default 120 s) and its AbortSignal fires at the cap; with
 * --budget-ms the whole batch stops in time, recording "time limit exceeded" for what is left, and the
 * process exits explicitly so lingering requests cannot keep it alive.
 */
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  CheckError,
  PreconditionError,
  createContext,
  type CheckModule,
  type PhaseResult,
  type Slo,
} from "./index.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    tests: { type: "string" },
    config: { type: "string" },
    ids: { type: "string" },
    phase: { type: "string", default: "run" },
    final: { type: "string", default: "1" },
    out: { type: "string" },
    timeout: { type: "string", default: "90" },
    "state-dir": { type: "string", default: "/work/state" },
    "budget-ms": { type: "string" },
    "phase-cap-ms": { type: "string", default: "120000" },
  },
});

/** Result size limits, applied centrally so no check (or app-controlled text in it) can bloat the file. */
const MAX_MESSAGE_CHARS = 2_000;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const MAX_METRICS = 64;

function clipMessage(m: string): string {
  return m.length > MAX_MESSAGE_CHARS
    ? `${m.slice(0, MAX_MESSAGE_CHARS)}… [${m.length - MAX_MESSAGE_CHARS} more characters truncated]`
    : m;
}

/** Evidence as it will be written: JSON-safe and at most MAX_EVIDENCE_BYTES serialized. */
function boundEvidence(ev: unknown): unknown {
  try {
    const json = JSON.stringify(ev);
    if (json === undefined) return undefined;
    const bytes = Buffer.byteLength(json);
    if (bytes <= MAX_EVIDENCE_BYTES) return JSON.parse(json) as unknown;
    return { truncated: true, bytes, preview: json.slice(0, MAX_MESSAGE_CHARS) };
  } catch (e) {
    return { truncated: true, error: `evidence could not be serialized: ${(e as Error).message}` };
  }
}

/** Metrics are flat finite numbers (NaN/Infinity would not survive JSON); anything else is dropped. */
function boundMetrics(m: unknown): Record<string, number> | undefined {
  if (typeof m !== "object" || m === null) return undefined;
  const out: Record<string, number> = {};
  let n = 0;
  for (const [k, v] of Object.entries(m)) {
    if (typeof v !== "number" || !Number.isFinite(v) || k.length > 100) continue;
    out[k] = v;
    if (++n >= MAX_METRICS) break;
  }
  return n > 0 ? out : undefined;
}

/** The phase did not finish within its cap. Ends the check as "time limit exceeded", the app's problem. */
class PhaseTimeout extends Error {}

function findCheckFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...findCheckFiles(p));
    else if (name.endsWith(".check.ts")) out.push(p);
  }
  return out.sort();
}

async function loadChecks(dir: string): Promise<Map<string, CheckModule>> {
  const map = new Map<string, CheckModule>();
  for (const file of findCheckFiles(resolve(dir))) {
    const mod = (await import(pathToFileURL(file).href)) as { default?: CheckModule };
    const check = mod.default;
    if (!check?.meta?.id || typeof check.phases !== "object")
      throw new Error(`${file}: default export must be a CheckModule`);
    if (map.has(check.meta.id)) throw new Error(`duplicate check id ${check.meta.id} (${file})`);
    map.set(check.meta.id, check);
  }
  return map;
}

async function cmdList(): Promise<void> {
  const checks = await loadChecks(values.tests ?? "/work/tests");
  const metas = [...checks.values()].map((c) => ({
    origin: "base",
    pretest: false,
    steps: [{ run: "run" }],
    ...c.meta,
  }));
  process.stdout.write(JSON.stringify(metas));
}

interface TesterConfig {
  baseUrl: string;
  seed: number;
  headers?: Record<string, string>;
  /** Per performance-check SLO; only checks with a calibration for this runner class are listed. */
  slo?: Record<string, Slo>;
}

const readConfig = (): TesterConfig =>
  JSON.parse(readFileSync(values.config ?? "/work/config.json", "utf8")) as TesterConfig;

async function cmdHealth(): Promise<void> {
  const config = readConfig();
  const url = `${config.baseUrl}/health`;
  const deadline = Date.now() + Number(values.timeout) * 1000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: config.headers ?? {}, signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        process.stdout.write(JSON.stringify({ ok: true }));
        return;
      }
      last = `status ${res.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  process.stdout.write(JSON.stringify({ ok: false, last }));
}

async function cmdRun(): Promise<void> {
  // Create (or empty) the results file first: from here on it exists, even if the batch gets killed.
  const lines: string[] = [];
  const emit = (line: string) => {
    if (values.out) appendFileSync(values.out, `${line}\n`);
    else lines.push(line);
  };
  if (values.out) writeFileSync(values.out, "");

  const checks = await loadChecks(values.tests ?? "/work/tests");
  const config = readConfig();
  const ids = (values.ids ?? "").split(",").filter(Boolean);
  const phaseName = values.phase ?? "run";
  const isFinal = values.final !== "0";
  const phaseCapMs = positive(values["phase-cap-ms"]) ?? 120_000;
  const budgetMs = positive(values["budget-ms"]);
  // performance.now() counts from process start, so node startup and loading the checks use the budget too.
  const batchDeadline = budgetMs === undefined ? Infinity : budgetMs;

  for (const id of ids) {
    const check = checks.get(id);
    const started = performance.now();
    // Never throws: whatever a check returned, exactly one valid line is written for it.
    const done = (r: PhaseResult, evidence?: unknown) => {
      let line: string;
      try {
        const ev = r.outcome !== "PASS" ? boundEvidence(r.evidence ?? evidence) : undefined;
        const metrics = boundMetrics(r.metrics);
        line = JSON.stringify({
          id,
          outcome: r.outcome,
          positiveControl: r.positiveControl ?? "NOT_APPLICABLE",
          ...(r.message ? { message: clipMessage(String(r.message)) } : {}),
          // Evidence only for non-passing results, to keep reports small.
          ...(ev !== undefined ? { evidence: ev } : {}),
          // Measurements are kept on every outcome: a PASS still reports its p95.
          ...(metrics ? { metrics } : {}),
          durationMs: Math.round(performance.now() - started),
        });
      } catch (e) {
        line = JSON.stringify({
          id,
          outcome: "ERROR",
          positiveControl: "NOT_APPLICABLE",
          message: clipMessage(`harness could not record the result: ${(e as Error).message}`),
          durationMs: Math.round(performance.now() - started),
        });
      }
      emit(line);
    };

    if (!check) {
      done({ outcome: "ERROR", message: `unknown check ${id}` });
      continue;
    }
    const phase = check.phases[phaseName];
    if (!phase) {
      done({ outcome: "ERROR", message: `check ${id} has no phase "${phaseName}"` });
      continue;
    }
    // Security/reliability FAIL means "breach / failure proven". Anything short of an explicit ctx.fail()
    // (failed setup, unexpected response shape, timeout) is INCONCLUSIVE there, never a false breach.
    const judged = check.meta.stage === "security" || check.meta.stage === "reliability";
    const timeLimit = (why: string): PhaseResult =>
      judged
        ? { outcome: "INCONCLUSIVE", positiveControl: "FAIL", message: `time limit exceeded: ${why}` }
        : { outcome: "FAIL", message: `time limit exceeded: ${why}` };

    const left = batchDeadline - performance.now();
    if (left <= 0) {
      done(timeLimit("the check batch's time budget ran out before this check started"));
      continue;
    }
    const capMs = Math.min(phaseCapMs, left);
    const capWhy =
      capMs < phaseCapMs
        ? "the check batch's time budget ran out"
        : `the check did not finish within ${Math.round(phaseCapMs / 1000)} s`;

    const abort = new AbortController();
    const { ctx, evidence } = createContext({
      baseUrl: config.baseUrl,
      checkId: id,
      seed: config.seed,
      stateDir: values["state-dir"] ?? "/work/state",
      stage: check.meta.stage,
      ...(config.headers ? { headers: config.headers } : {}),
      slo: config.slo?.[id] ?? null,
      signal: abort.signal,
    });
    try {
      const r = await withTimeout(phase(ctx), capMs, abort);
      if (r) done(r, evidence);
      else if (isFinal) done(ctx.pass(), evidence);
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof PhaseTimeout) done(timeLimit(capWhy), evidence);
      else if (e instanceof CheckError) done({ outcome: "ERROR", message }, evidence);
      else if (e instanceof PreconditionError)
        done(judged ? ctx.inconclusive(message) : ctx.fail(message), evidence);
      // Usually the app answering in an unexpected shape or too slowly: the contestant's problem.
      else
        done(
          judged ? ctx.inconclusive(`check aborted: ${message}`) : ctx.fail(`check aborted: ${message}`),
          evidence,
        );
    } finally {
      // Stop whatever the phase left running (timed out, or fire-and-forget work after it returned).
      abort.abort(new PhaseTimeout("check finished"));
    }
  }

  // Exit explicitly: abandoned requests and timers of timed-out phases must not keep the process alive
  // (and the batch past its budget). The file writes above are synchronous, so nothing is lost.
  if (values.out) process.exit(0);
  process.stdout.write(lines.map((l) => `${l}\n`).join(""), () => process.exit(0));
}

function positive(v: string | undefined): number | undefined {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Race a phase against its cap; at the cap, abort the check's signal so in-flight work stops. */
function withTimeout<T>(p: Promise<T>, ms: number, abort: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, rej) => {
    timer = setTimeout(() => {
      const e = new PhaseTimeout(`phase timed out after ${ms} ms`);
      abort.abort(e);
      rej(e);
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const cmd = positionals[0];
const run = cmd === "list" ? cmdList : cmd === "health" ? cmdHealth : cmd === "run" ? cmdRun : null;
if (!run) {
  process.stderr.write("usage: harness.ts <list|health|run> ...\n");
  process.exit(2);
}
run().catch((e) => {
  process.stderr.write(`harness error: ${(e as Error).stack ?? String(e)}\n`);
  process.exit(1);
});
