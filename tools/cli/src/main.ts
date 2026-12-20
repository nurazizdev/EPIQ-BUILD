/**
 * epiq: local CLI for the EPIQ BUILD judge (Phase 1).
 *
 *   epiq judge <submission-dir> --problem <package-dir> [--mode FULL|PRETEST] [--keep] [--verbose]
 *   epiq problem lint <package-dir>
 *   epiq problem validate <package-dir> [--only correct/ts,flawed/idor] [--repeat N] [--jobs N]
 *   epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]   (performance SLO baseline)
 *   epiq dev cleanup
 *   epiq e2b templates          (build the E2B target and tester templates once)
 *
 * --runner docker-insecure-dev | e2b selects the sandbox backend (default: EPIQ_RUNNER, else dev).
 *
 * The default docker-insecure-dev runner is NOT a security boundary: never run untrusted code with it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Calibration, SubmissionMode, type Report } from "@epiq/contracts";
import {
  compareToExpected,
  defaultSubmissionIgnore,
  judge,
  manifestFromDir,
  newRunId,
  readSubmissionFile,
  type JudgeOutcome,
} from "@epiq/judge-core";
import type { Runner } from "@epiq/contracts";
import { DockerDevRunner, E2BRunner, buildE2BTemplates } from "@epiq/runner";
import { c, formatReport, verdictColor } from "./format.ts";
import {
  CALIBRATION_FILE,
  lintPackage,
  loadPackage,
  materialize,
  snapshotPackage,
  type ProblemPackage,
  type Reference,
} from "./problemPackage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SDK_DIR = join(ROOT, "packages", "checker-sdk", "src");
const RUNS_DIR = join(ROOT, ".epiq", "runs");
/** Strings that must never appear in a report (see judge-selftest). */
const CANARY = /EPIQ-(?:LOG)?CANARY-[0-9a-f]{24}/;

// Secrets such as E2B_API_KEY live in the repository's gitignored .env; they are read, never printed.
// Loaded before parseArgs so .env can also set defaults such as EPIQ_RUNNER.
if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    problem: { type: "string", short: "p" },
    mode: { type: "string", default: "FULL" },
    keep: { type: "boolean", default: false },
    verbose: { type: "boolean", short: "v", default: false },
    only: { type: "string" },
    repeat: { type: "string", default: "1" },
    jobs: { type: "string", default: "1" },
    json: { type: "boolean", default: false },
    runner: { type: "string", default: process.env["EPIQ_RUNNER"] ?? "docker-insecure-dev" },
  },
});

type CliRunner = Runner & { ensureInfra(): Promise<void>; cleanup(): Promise<number> };

function makeRunner(): CliRunner {
  const log = (l: string) => console.error(c.dim(`[runner] ${l}`));
  if (values.runner === "e2b") return new E2BRunner({ log });
  if (values.runner !== "docker-insecure-dev")
    throw new Error(`unknown runner ${values.runner} (docker-insecure-dev | e2b)`);
  return new DockerDevRunner({ testerDockerfile: join(ROOT, "tester-image", "Dockerfile"), log });
}

function saveRun(outcome: JudgeOutcome, label: string): string {
  mkdirSync(RUNS_DIR, { recursive: true });
  const file = join(RUNS_DIR, `${outcome.report.runId}.json`);
  writeFileSync(file, JSON.stringify({ label, ...outcome }, null, 2));
  return file;
}

async function runJudge(
  runner: CliRunner,
  pkg: ProblemPackage,
  submissionDir: string,
  mode: SubmissionMode,
  label: string,
  verbose: boolean,
  calibration: Calibration | undefined = pkg.calibration,
): Promise<JudgeOutcome> {
  const runId = newRunId();
  const outcome = await judge({
    runner,
    mode,
    problem: pkg.config,
    problemVersion: pkg.version,
    submission: {
      dir: submissionDir,
      listFiles: async () => manifestFromDir(submissionDir, defaultSubmissionIgnore),
      readFile: async (rel) => readSubmissionFile(submissionDir, rel),
    },
    testsDir: pkg.testsDir,
    sdkDir: SDK_DIR,
    ...(pkg.contractDir ? { contractDir: pkg.contractDir } : {}),
    ...(calibration ? { calibration } : {}),
    runId,
    keepSandboxes: values.keep ?? false,
    ...(verbose ? { log: (l: string) => console.error(c.dim(`[${label}] ${l}`)) } : {}),
  });
  saveRun(outcome, label);
  return outcome;
}

async function cmdJudge(): Promise<number> {
  const submission = positionals[1];
  if (!submission || !values.problem)
    throw new Error("usage: epiq judge <submission-dir> --problem <package-dir>");
  const mode = SubmissionMode.parse(values.mode);
  const pkg = loadPackage(values.problem);
  const outcome = await runJudge(makeRunner(), pkg, resolve(submission), mode, "judge", true);
  if (values.json) console.log(JSON.stringify(outcome.report, null, 2));
  else console.log(formatReport(outcome.report));
  printDebug(outcome);
  console.error(c.dim(`report: ${join(RUNS_DIR, `${outcome.report.runId}.json`)}`));
  return outcome.report.verdict === "JUDGE_ERROR" ? 2 : 0;
}

function printDebug(o: JudgeOutcome): void {
  if (o.debug.error) console.error(c.yellow(`judge error detail:\n${o.debug.error}`));
  if (o.debug.appLogs) console.error(c.dim(`--- app logs (dev only) ---\n${o.debug.appLogs}`));
}

async function cmdLint(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem lint <package-dir>");
  const pkg = loadPackage(dir);
  const lint = await lintPackage(pkg);
  console.log(
    `${c.bold(pkg.config.id)} @ ${pkg.version}: ${lint.checks.length} checks, ${pkg.references.length} references`,
  );
  for (const w of lint.warnings) console.log(c.yellow(`  warning: ${w}`));
  for (const e of lint.errors) console.log(c.red(`  error: ${e}`));
  if (lint.errors.length === 0) console.log(c.green("  lint ok"));
  return lint.errors.length === 0 ? 0 : 1;
}

interface RefRun {
  ref: Reference;
  attempt: number;
  report?: Report;
  problems: string[];
}

async function cmdValidate(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem validate <package-dir>");
  const snap = snapshotPackage(dir);
  try {
    return await validateSnapshot(snap.dir);
  } finally {
    snap.cleanup();
  }
}

async function validateSnapshot(dir: string): Promise<number> {
  const pkg = loadPackage(dir);
  const lint = await lintPackage(pkg);
  for (const w of lint.warnings) console.log(c.yellow(`warning: ${w}`));
  if (lint.errors.length) {
    for (const e of lint.errors) console.log(c.red(`error: ${e}`));
    return 1;
  }
  const only = values.only?.split(",").map((s) => s.trim());
  const runner = makeRunner();
  const selected = pkg.references.filter((r) => !only || only.includes(r.name));
  const refs = selected.filter((r) => !r.expected.runners || r.expected.runners.includes(runner.runnerClass));
  for (const r of selected.filter((x) => !refs.includes(x)))
    console.log(c.dim(`- ${r.name}: skipped (meaningful only on ${r.expected.runners?.join(", ")})`));
  const repeat = Math.max(1, Number(values.repeat));
  const jobs = Math.max(1, Number(values.jobs));
  await runner.ensureInfra();

  const queue: { ref: Reference; attempt: number }[] = [];
  for (let a = 1; a <= repeat; a++) for (const ref of refs) queue.push({ ref, attempt: a });
  console.log(
    `${c.bold(pkg.config.id)} @ ${pkg.version}: validating ${refs.length} references × ${repeat} on ${runner.runnerClass} (jobs=${jobs})`,
  );

  const runs: RefRun[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { ref, attempt } = item;
      const label = repeat > 1 ? `${ref.name}#${attempt}` : ref.name;
      const run: RefRun = { ref, attempt, problems: [] };
      try {
        const src = materialize(ref);
        try {
          const outcome = await runJudge(runner, pkg, src.dir, "FULL", label, values.verbose ?? false);
          run.report = outcome.report;
          run.problems = compareToExpected(outcome.report, ref.expected).problems;
          if (ref.kind === "correct") {
            for (const ch of outcome.report.checks) {
              if (ch.outcome !== "PASS" && ch.outcome !== "SKIPPED")
                run.problems.push(`correct reference: ${ch.id} was ${ch.outcome}`);
            }
          }
          // Canaries are planted by self-test checks (and may be by any package): seeing one in a report
          // means hidden data reached what a contestant can read.
          const leak = JSON.stringify(outcome.report).match(CANARY);
          if (leak)
            run.problems.push(`report contains a canary (${leak[0]}): hidden data leaked into the report`);
          if (run.problems.length && outcome.debug.error) run.problems.push(outcome.debug.error);
        } finally {
          src.cleanup();
        }
      } catch (e) {
        run.problems.push((e as Error).message);
      }
      runs.push(run);
      const r = run.report;
      const status = run.problems.length === 0 ? c.green("✓") : c.red("✗");
      const got = r
        ? `${verdictColor(r.verdict)}${r.verdictDetail.length ? ` (${r.verdictDetail.join(", ")})` : ""}`
        : "no report";
      console.log(
        `${status} ${label.padEnd(28)} expected ${ref.expected.verdict.padEnd(20)} got ${got} ${c.dim(r ? `${(r.timings.totalMs / 1000).toFixed(1)}s` : "")}`,
      );
      for (const p of run.problems) console.log(c.red(`    - ${p}`));
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));

  const failed = runs.filter((r) => r.problems.length > 0);
  console.log(
    failed.length === 0
      ? c.green(`\nall ${runs.length} runs matched their expected outcome`)
      : c.red(`\n${failed.length} of ${runs.length} runs did not match their expected outcome`),
  );
  return failed.length === 0 ? 0 : 1;
}

const median = (v: number[]): number => {
  const s = [...v].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};

/**
 * JUDGE_SPEC §7.4: measure the correct reference's performance-check p95 on this runner class and store it
 * in calibration.yaml. Runs without this runner's SLO in force (performance checks report metrics and
 * skip), one run at a time to keep the measurement quiet, and only on a reference that is ACCEPTED.
 */
async function cmdCalibrate(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]");
  const runs = values.repeat === "1" ? 5 : Math.max(1, Number(values.repeat));
  const refName = values.only ?? "correct/ts";
  const snap = snapshotPackage(dir);
  try {
    const pkg = loadPackage(snap.dir);
    const ref = pkg.references.find((r) => r.name === refName && r.kind === "correct");
    if (!ref) throw new Error(`${refName} is not a correct reference of ${pkg.config.id}`);
    const runner = makeRunner();
    await runner.ensureInfra();
    const others = Object.fromEntries(
      Object.entries(pkg.calibration ?? {}).filter(([cls]) => cls !== runner.runnerClass),
    );
    const samples: Record<string, number[]> = {};
    for (let i = 1; i <= runs; i++) {
      const src = materialize(ref);
      try {
        const o = await runJudge(
          runner,
          pkg,
          src.dir,
          "FULL",
          `calibrate#${i}`,
          values.verbose ?? false,
          others,
        );
        if (o.report.verdict !== "ACCEPTED") {
          throw new Error(
            `run ${i}: ${ref.name} got ${o.report.verdict} (${o.report.verdictDetail.join(", ")})`,
          );
        }
        for (const ch of o.report.checks.filter((x) => x.stage === "performance")) {
          const p95 = ch.metrics?.["p95Ms"];
          if (typeof p95 !== "number")
            throw new Error(`run ${i}: ${ch.id} reported no p95Ms (${ch.message ?? ""})`);
          (samples[ch.id] ??= []).push(p95);
        }
        const line = Object.entries(samples).map(([id, v]) => `${id} p95 ${v.at(-1)} ms`);
        console.log(`run ${i}/${runs}: ${line.join(", ") || "no performance checks"}`);
      } finally {
        src.cleanup();
      }
    }
    if (Object.keys(samples).length === 0) throw new Error("the package has no performance checks");

    const file = join(resolve(dir), CALIBRATION_FILE);
    const existing = existsSync(file) ? Calibration.parse(parseYaml(readFileSync(file, "utf8")) ?? {}) : {};
    const round = (x: number) => Math.round(x * 10) / 10;
    existing[runner.runnerClass] = Object.fromEntries(
      Object.entries(samples).map(([id, v]) => [
        id,
        {
          p95_ms: round(median(v)),
          runs: v.length,
          samples: v.map(round),
          reference: ref.name,
          package_version: pkg.version,
          measured_at: new Date().toISOString().slice(0, 10),
        },
      ]),
    );
    const header =
      "# Written by `epiq problem calibrate` (JUDGE_SPEC §7.4): reference p95 per runner class.\n";
    writeFileSync(file, header + stringifyYaml(existing));
    console.log(c.green(`wrote the ${runner.runnerClass} calibration to ${file}`));
    return 0;
  } finally {
    snap.cleanup();
  }
}

async function cmdE2BTemplates(): Promise<number> {
  await buildE2BTemplates({ log: (l) => console.error(c.dim(l)) });
  console.log("E2B templates built");
  return 0;
}

async function cmdCleanup(): Promise<number> {
  const n = await makeRunner().cleanup();
  console.log(`removed ${n} leftover sandbox containers`);
  return 0;
}

const [cmd, sub] = positionals;
const handler =
  cmd === "judge"
    ? cmdJudge
    : cmd === "problem" && sub === "lint"
      ? cmdLint
      : cmd === "problem" && sub === "validate"
        ? cmdValidate
        : cmd === "problem" && sub === "calibrate"
          ? cmdCalibrate
          : cmd === "dev" && sub === "cleanup"
            ? cmdCleanup
            : cmd === "e2b" && sub === "templates"
              ? cmdE2BTemplates
              : null;

if (!handler) {
  console.error(
    "usage:\n  epiq judge <submission-dir> --problem <package-dir> [--mode FULL|PRETEST] [--keep] [--json]\n  epiq problem lint <package-dir>\n  epiq problem validate <package-dir> [--only a,b] [--repeat N] [--jobs N] [--verbose]\n  epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]\n  epiq dev cleanup\n  epiq e2b templates\n\n  --runner docker-insecure-dev|e2b (default: EPIQ_RUNNER or docker-insecure-dev); E2B_API_KEY is read from .env",
  );
  process.exit(2);
}
handler().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(c.red(`error: ${(e as Error).message}`));
    process.exit(2);
  },
);
