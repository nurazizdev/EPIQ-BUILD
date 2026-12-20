/**
 * Checker harness: runs inside the tester sandbox.
 *
 *   node harness.ts list   --tests <dir>
 *   node harness.ts health --config <file> --timeout <seconds>
 *   node harness.ts run    --tests <dir> --config <file> --ids <a,b> --phase <name> --final <0|1> --out <file>
 *
 * Output files follow epiq/check-results@1. Non-final phases only emit results for checks that ended early.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  },
});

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
  const checks = await loadChecks(values.tests ?? "/work/tests");
  const config = readConfig();
  const ids = (values.ids ?? "").split(",").filter(Boolean);
  const phaseName = values.phase ?? "run";
  const isFinal = values.final !== "0";
  const results: unknown[] = [];

  for (const id of ids) {
    const check = checks.get(id);
    const started = performance.now();
    const done = (r: PhaseResult, evidence?: unknown) =>
      results.push({
        id,
        outcome: r.outcome,
        positiveControl: r.positiveControl ?? "NOT_APPLICABLE",
        ...(r.message ? { message: r.message } : {}),
        // Evidence only for non-passing results, to keep reports small.
        ...(r.outcome !== "PASS" && (r.evidence !== undefined || evidence)
          ? { evidence: r.evidence ?? evidence }
          : {}),
        // Measurements are kept on every outcome: a PASS still reports its p95.
        ...(r.metrics ? { metrics: r.metrics } : {}),
        durationMs: Math.round(performance.now() - started),
      });

    if (!check) {
      done({ outcome: "ERROR", message: `unknown check ${id}` });
      continue;
    }
    const phase = check.phases[phaseName];
    if (!phase) {
      done({ outcome: "ERROR", message: `check ${id} has no phase "${phaseName}"` });
      continue;
    }
    const { ctx, evidence } = createContext({
      baseUrl: config.baseUrl,
      checkId: id,
      seed: config.seed,
      stateDir: values["state-dir"] ?? "/work/state",
      stage: check.meta.stage,
      ...(config.headers ? { headers: config.headers } : {}),
      slo: config.slo?.[id] ?? null,
    });
    // Security/reliability FAIL means "breach / failure proven". Anything short of an explicit ctx.fail()
    // (failed setup, unexpected response shape, timeout) is INCONCLUSIVE there, never a false breach.
    const judged = check.meta.stage === "security" || check.meta.stage === "reliability";
    try {
      const r = await withTimeout(phase(ctx), 120_000);
      if (r) done(r, evidence);
      else if (isFinal) done(ctx.pass(), evidence);
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof CheckError) done({ outcome: "ERROR", message }, evidence);
      else if (e instanceof PreconditionError)
        done(judged ? ctx.inconclusive(message) : ctx.fail(message), evidence);
      // Usually the app answering in an unexpected shape or too slowly: the contestant's problem.
      else
        done(
          judged ? ctx.inconclusive(`check aborted: ${message}`) : ctx.fail(`check aborted: ${message}`),
          evidence,
        );
    }
  }

  const out = JSON.stringify({ schema: "epiq/check-results@1", results });
  if (values.out) writeFileSync(values.out, out);
  else process.stdout.write(out);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`phase timed out after ${ms} ms`)), ms);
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
