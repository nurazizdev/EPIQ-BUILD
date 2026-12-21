/**
 * epiq: local CLI for the EPIQ BUILD judge (Phase 1).
 *
 *   epiq judge <submission-dir> --problem <package-dir> [--mode FULL|PRETEST] [--keep] [--verbose]
 *   epiq problem lint <package-dir>
 *   epiq problem validate <package-dir> [--only correct/ts,flawed/idor] [--repeat N] [--jobs N]
 *                         [--allow-uncalibrated]
 *   epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]   (performance SLO baseline)
 *   epiq dev cleanup
 *   epiq e2b templates          (build the E2B target and tester templates once)
 *
 * --runner docker-insecure-dev | e2b selects the sandbox backend (default: EPIQ_RUNNER, else dev).
 *
 * The default docker-insecure-dev runner is NOT a security boundary: never run untrusted code with it.
 * Everything a submission controls (check messages, gate messages, build output, app logs) is printed
 * through safe()/safeBlock(), never raw.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  Calibration,
  RUNNER_CLASSES,
  SubmissionMode,
  type ReportProvenance,
  type Runner,
} from "@epiq/contracts";
import {
  defaultSubmissionIgnore,
  judge,
  manifestFromDir,
  newRunId,
  readSubmissionFile,
  type JudgeOutcome,
} from "@epiq/judge-core";
import {
  DockerDevRunner,
  E2BRunner,
  E2B_TESTER_TEMPLATE,
  TESTER_IMAGE,
  buildE2BTemplates,
} from "@epiq/runner";
import { buildCalibrationFile, calibrationSamples, calibrationStatus, spreadWarning } from "./calibration.ts";
import { c, formatReport, safe, safeBlock, safeJson, verdictColor } from "./format.ts";
import {
  CALIBRATION_FILE,
  lintPackage,
  loadPackage,
  materialize,
  sdkVersion,
  snapshot,
  uncommittedFiles,
  type ProblemPackage,
  type Snapshot,
} from "./problemPackage.ts";
import {
  parseOnly,
  parsePositiveInt,
  refuseKeep,
  runValidation,
  selectReferences,
  type RefRun,
} from "./validate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SDK_DIR = join(ROOT, "packages", "checker-sdk", "src");
const TESTER_DOCKERFILE = join(ROOT, "tester-image", "Dockerfile");
const RUNS_DIR = join(ROOT, ".epiq", "runs");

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
    // No defaults: validate defaults to 1 run, calibrate to 5, and an explicit value is always honoured.
    repeat: { type: "string" },
    jobs: { type: "string" },
    json: { type: "boolean", default: false },
    runner: { type: "string", default: process.env["EPIQ_RUNNER"] ?? "docker-insecure-dev" },
    "allow-uncalibrated": { type: "boolean", default: false },
  },
});

type CliRunner = Runner & { ensureInfra(): Promise<void>; cleanup(): Promise<number> };

/** The selected runner class, checked before anything is built or started. */
function runnerClass(): string {
  const r = values.runner ?? "docker-insecure-dev";
  if (!(RUNNER_CLASSES as readonly string[]).includes(r))
    throw new Error(`unknown runner ${safe(r)} (${RUNNER_CLASSES.join(" | ")})`);
  return r;
}

function makeRunner(): CliRunner {
  const log = (l: string) => console.error(c.dim(`[runner] ${safeBlock(l)}`));
  if (runnerClass() === "e2b") return new E2BRunner({ log });
  return new DockerDevRunner({ testerDockerfile: TESTER_DOCKERFILE, log });
}

/**
 * Tester image identity for the report (JUDGE_SPEC §10). On docker-insecure-dev: the image id of the tag
 * the runner starts testers from, else the tag plus the Dockerfile hash the runner builds it from. On
 * E2B: the template name (template build ids would need a runner API).
 */
async function testerIdentity(runner: CliRunner): Promise<string | undefined> {
  if (runner instanceof DockerDevRunner) {
    const id = await runner
      .dockerRun(["image", "inspect", "-f", "{{.Id}}", TESTER_IMAGE], { timeoutMs: 30_000 })
      .catch(() => null);
    const digest = id && id.exitCode === 0 ? id.stdout.trim() : "";
    if (/^sha256:[0-9a-f]{64}$/.test(digest)) return `${TESTER_IMAGE}@${digest}`;
    const sha = createHash("sha256").update(readFileSync(TESTER_DOCKERFILE, "utf8")).digest("hex");
    return `${TESTER_IMAGE} (Dockerfile sha256 ${sha.slice(0, 16)})`;
  }
  if (runner.runnerClass === "e2b") return `e2b template ${E2B_TESTER_TEMPLATE}`;
  return undefined;
}

async function provenanceFor(runner: CliRunner, sdkDir: string): Promise<ReportProvenance> {
  const testerImage = await testerIdentity(runner);
  return { checkerSdk: sdkVersion(sdkDir), ...(testerImage ? { testerImage } : {}) };
}

/**
 * The version hash covers uncommitted edits too, so it then names no commit: say so, so a published
 * problem_version can be traced to the files it was computed from.
 */
function warnUncommitted(dir: string): void {
  const files = uncommittedFiles(dir);
  if (!files || files.length === 0) return;
  const shown = files.slice(0, 5).map(safe).join(", ");
  console.error(
    c.yellow(
      `warning: ${files.length} package file(s) not committed to git (${shown}${files.length > 5 ? ", ..." : ""}); ` +
        "they are hashed and judged, but the version names no commit",
    ),
  );
}

function saveRun(outcome: JudgeOutcome, label: string): string {
  mkdirSync(RUNS_DIR, { recursive: true });
  const file = join(RUNS_DIR, `${outcome.report.runId}.json`);
  writeFileSync(file, JSON.stringify({ label, ...outcome }, null, 2));
  return file;
}

interface RunOptions {
  /** Judge from these copies (see snapshot()). */
  snap: Snapshot;
  provenance: ReportProvenance;
  verbose: boolean;
  /** Only `epiq judge` may keep sandboxes. */
  keep?: boolean;
  calibration?: Calibration | undefined;
}

async function runJudge(
  runner: CliRunner,
  pkg: ProblemPackage,
  submissionDir: string,
  mode: SubmissionMode,
  label: string,
  opts: RunOptions,
): Promise<JudgeOutcome> {
  const runId = newRunId();
  const calibration = "calibration" in opts ? opts.calibration : pkg.calibration;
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
    sdkDir: opts.snap.sdkDir,
    ...(pkg.contractDir ? { contractDir: pkg.contractDir } : {}),
    ...(calibration ? { calibration } : {}),
    runId,
    keepSandboxes: opts.keep ?? false,
    provenance: opts.provenance,
    ...(opts.verbose ? { log: (l: string) => console.error(c.dim(`[${safe(label)}] ${safeBlock(l)}`)) } : {}),
  });
  saveRun(outcome, label);
  return outcome;
}

function printProvenance(p: ReportProvenance): void {
  console.error(c.dim(`checker SDK ${p.checkerSdk ?? "?"}, tester ${safe(p.testerImage ?? "unknown")}`));
}

async function cmdJudge(): Promise<number> {
  const submission = positionals[1];
  if (!submission || !values.problem)
    throw new Error("usage: epiq judge <submission-dir> --problem <package-dir>");
  const mode = SubmissionMode.parse(values.mode);
  runnerClass();
  warnUncommitted(values.problem);
  const snap = snapshot(values.problem, SDK_DIR);
  try {
    const pkg = loadPackage(snap.pkgDir, { git: false });
    const runner = makeRunner();
    await runner.ensureInfra();
    const provenance = await provenanceFor(runner, snap.sdkDir);
    printProvenance(provenance);
    const outcome = await runJudge(runner, pkg, resolve(submission), mode, "judge", {
      snap,
      provenance,
      verbose: true,
      keep: values.keep ?? false,
    });
    if (values.json) console.log(safeJson(outcome.report));
    else console.log(formatReport(outcome.report));
    printDebug(outcome);
    // Rule 5 (PROBLEM_PACKAGE_SPEC §6): without a current calibration the SLO is missing or outdated.
    const perf = outcome.report.checks.filter((ch) => ch.stage === "performance").map((ch) => ch.id);
    for (const m of calibrationStatus(perf, pkg.calibration, runner.runnerClass, pkg.version).messages)
      console.error(c.yellow(`warning: ${m}`));
    if (values.keep)
      console.error(
        c.yellow(`sandboxes of run ${outcome.report.runId} kept; remove with \`epiq dev cleanup\``),
      );
    console.error(c.dim(`report: ${join(RUNS_DIR, `${outcome.report.runId}.json`)}`));
    return outcome.report.verdict === "JUDGE_ERROR" ? 2 : 0;
  } finally {
    snap.cleanup();
  }
}

function printDebug(o: JudgeOutcome): void {
  if (o.debug.error) console.error(c.yellow(`judge error detail:\n${safeBlock(o.debug.error)}`));
  if (o.debug.appLogs) console.error(c.dim(`--- app logs (dev only) ---\n${safeBlock(o.debug.appLogs)}`));
}

async function cmdLint(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem lint <package-dir>");
  const pkg = loadPackage(dir);
  warnUncommitted(dir);
  const lint = await lintPackage(pkg, { runnerClass: runnerClass() });
  console.log(
    `${c.bold(safe(pkg.config.id))} @ ${pkg.version}: ${lint.checks.length} checks, ${pkg.references.length} references`,
  );
  for (const w of lint.warnings) console.log(c.yellow(`  warning: ${safe(w)}`));
  for (const e of lint.errors) console.log(c.red(`  error: ${safe(e)}`));
  if (lint.errors.length === 0) console.log(c.green("  lint ok"));
  return lint.errors.length === 0 ? 0 : 1;
}

interface ValidateArgs {
  repeat: number;
  jobs: number;
  only: string[] | undefined;
  allowUncalibrated: boolean;
}

async function cmdValidate(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem validate <package-dir>");
  // Every argument is checked before anything is copied, built or started.
  refuseKeep("epiq problem validate", values.keep);
  const args: ValidateArgs = {
    repeat: parsePositiveInt(values.repeat, "repeat", 1),
    jobs: parsePositiveInt(values.jobs, "jobs", 1),
    only: parseOnly(values.only),
    allowUncalibrated: values["allow-uncalibrated"] ?? false,
  };
  runnerClass();
  warnUncommitted(dir);
  // The package and the checker SDK are frozen together, so a long validation judges one version of both.
  const snap = snapshot(dir, SDK_DIR);
  try {
    return await validateSnapshot(snap, args);
  } finally {
    snap.cleanup();
  }
}

async function validateSnapshot(snap: Snapshot, args: ValidateArgs): Promise<number> {
  const cls = runnerClass();
  const pkg = loadPackage(snap.pkgDir, { git: false });
  const lint = await lintPackage(pkg, { runnerClass: cls });
  for (const w of lint.warnings) console.log(c.yellow(`warning: ${safe(w)}`));
  if (lint.errors.length) {
    for (const e of lint.errors) console.log(c.red(`error: ${safe(e)}`));
    return 1;
  }
  const { run: refs, skipped } = selectReferences(pkg.references, args.only, cls);
  for (const r of skipped)
    console.log(c.dim(`- ${r.name}: skipped (meaningful only on ${r.expected.runners?.join(", ")})`));
  if (refs.length === 0) {
    console.log(c.red(`no selected reference runs on ${cls}: nothing would be validated`));
    return 1;
  }

  // Rule 5: performance SLOs are calibrated on the target runner class. Without a current calibration
  // the performance checks skip (or use an outdated SLO) and validation would prove nothing about them.
  const perf = lint.checks
    .filter((ch) => ch.stage === "performance" && (!ch.runners || ch.runners.includes(cls)))
    .map((ch) => ch.id);
  const cal = calibrationStatus(perf, pkg.calibration, cls, pkg.version);
  if (cal.messages.length > 0) {
    for (const m of cal.messages) console.log(c.red(`CALIBRATION: ${m}`));
    if (!args.allowUncalibrated) {
      console.log(
        c.red(
          `refusing to validate on ${cls} without a current calibration; run \`epiq problem calibrate --runner ${cls}\` first, or pass --allow-uncalibrated`,
        ),
      );
      return 1;
    }
    console.log(
      c.yellow("--allow-uncalibrated: continuing; performance results on this runner prove nothing"),
    );
  }

  const runner = makeRunner();
  await runner.ensureInfra();
  const provenance = await provenanceFor(runner, snap.sdkDir);
  console.log(
    `${c.bold(safe(pkg.config.id))} @ ${pkg.version}: validating ${refs.length} references × ${args.repeat} on ${runner.runnerClass} (jobs=${args.jobs})`,
  );
  printProvenance(provenance);

  const printRun = (run: RefRun) => {
    const r = run.report;
    const status = run.problems.length === 0 ? c.green("✓") : c.red("✗");
    const got = r
      ? `${verdictColor(r.verdict)}${r.verdictDetail.length ? ` (${r.verdictDetail.map(safe).join(", ")})` : ""}`
      : "no report";
    console.log(
      `${status} ${safe(run.label).padEnd(28)} expected ${run.ref.expected.verdict.padEnd(20)} got ${got} ${c.dim(r ? `${(r.timings.totalMs / 1000).toFixed(1)}s` : "")}`,
    );
    for (const p of run.problems) console.log(c.red(`    - ${safeBlock(p).split("\n").join("\n      ")}`));
  };

  const result = await runValidation({
    refs,
    repeat: args.repeat,
    jobs: args.jobs,
    onRun: printRun,
    judgeRef: async (ref, label) => {
      const src = materialize(ref);
      try {
        return await runJudge(runner, pkg, src.dir, "FULL", label, {
          snap,
          provenance,
          verbose: values.verbose ?? false,
        });
      } finally {
        src.cleanup();
      }
    },
  });
  console.log(result.ok ? c.green(`\n${result.summary}`) : c.red(`\n${result.summary}`));
  return result.ok ? 0 : 1;
}

/**
 * JUDGE_SPEC §7.4: measure the correct reference's performance-check p95 on this runner class and store it
 * in calibration.yaml. Runs without this runner's SLO in force (performance checks report metrics and
 * skip), one run at a time, and only samples runs that were ACCEPTED and healthy under load (no errors
 * over the limit, no dropped arrivals). Nothing stops another judge run from sharing the runner: keep it
 * otherwise idle, and read the spread warning.
 */
async function cmdCalibrate(): Promise<number> {
  const dir = positionals[2];
  if (!dir) throw new Error("usage: epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]");
  refuseKeep("epiq problem calibrate", values.keep);
  if (values.jobs !== undefined)
    throw new Error("calibrate measures one run at a time; --jobs is not supported");
  const runs = parsePositiveInt(values.repeat, "repeat", 5);
  const only = parseOnly(values.only) ?? ["correct/ts"];
  if (only.length !== 1) throw new Error("calibrate measures one reference: give a single --only name");
  const refName = only[0] ?? "correct/ts";
  const cls = runnerClass();
  warnUncommitted(dir);
  const snap = snapshot(dir, SDK_DIR);
  try {
    const pkg = loadPackage(snap.pkgDir, { git: false });
    const ref = pkg.references.find((r) => r.name === refName && r.kind === "correct");
    if (!ref) throw new Error(`${safe(refName)} is not a correct reference of ${pkg.config.id}`);

    // Say loudly what is being replaced.
    const current = pkg.calibration?.[cls] ?? {};
    if (Object.keys(current).length === 0)
      console.log(
        c.yellow(`no ${cls} calibration yet: performance checks skip on ${cls} until this finishes`),
      );
    for (const [id, e] of Object.entries(current)) {
      console.log(
        e.package_version === pkg.version
          ? c.dim(`replacing the current ${cls} calibration of ${id} (p95 ${e.p95_ms} ms, ${e.measured_at})`)
          : c.yellow(
              `the ${cls} calibration of ${id} is STALE (measured on package ${e.package_version}, now ${pkg.version}); replacing it`,
            ),
      );
    }

    const runner = makeRunner();
    await runner.ensureInfra();
    const provenance = await provenanceFor(runner, snap.sdkDir);
    printProvenance(provenance);
    const others = Object.fromEntries(Object.entries(pkg.calibration ?? {}).filter(([k]) => k !== cls));
    const samples: Record<string, number[]> = {};
    for (let i = 1; i <= runs; i++) {
      const src = materialize(ref);
      try {
        const o = await runJudge(runner, pkg, src.dir, "FULL", `calibrate#${i}`, {
          snap,
          provenance,
          verbose: values.verbose ?? false,
          calibration: others,
        });
        const got = calibrationSamples(o.report, { runnerClass: cls, performance: pkg.config.performance });
        if (!got.ok) throw new Error(`run ${i}: ${ref.name} ${got.reason}; refusing to calibrate`);
        for (const [id, p95] of Object.entries(got.samples)) (samples[id] ??= []).push(p95);
        const line = Object.entries(got.samples).map(([id, p95]) => `${id} p95 ${p95} ms`);
        console.log(`run ${i}/${runs}: ${line.join(", ") || "no performance checks"}`);
      } finally {
        src.cleanup();
      }
    }
    if (Object.keys(samples).length === 0)
      throw new Error(`the package has no performance checks that run on ${cls}`);
    for (const [id, v] of Object.entries(samples)) {
      const w = spreadWarning(id, v);
      if (w) console.log(c.yellow(`warning: ${w}`));
    }

    const file = join(resolve(dir), CALIBRATION_FILE);
    const existing = existsSync(file) ? Calibration.parse(parseYaml(readFileSync(file, "utf8")) ?? {}) : {};
    const text = buildCalibrationFile(existing, cls, samples, {
      reference: ref.name,
      packageVersion: pkg.version,
      measuredAt: new Date().toISOString().slice(0, 10),
    });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, text);
    renameSync(tmp, file);
    console.log(c.green(`wrote the ${cls} calibration to ${file}`));
    return 0;
  } finally {
    snap.cleanup();
  }
}

async function cmdE2BTemplates(): Promise<number> {
  await buildE2BTemplates({ log: (l) => console.error(c.dim(safeBlock(l))) });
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
    "usage:\n  epiq judge <submission-dir> --problem <package-dir> [--mode FULL|PRETEST] [--keep] [--json]\n  epiq problem lint <package-dir>\n  epiq problem validate <package-dir> [--only a,b] [--repeat N] [--jobs N] [--allow-uncalibrated] [--verbose]\n  epiq problem calibrate <package-dir> [--only correct/ts] [--repeat 5]\n  epiq dev cleanup\n  epiq e2b templates\n\n  --runner docker-insecure-dev|e2b (default: EPIQ_RUNNER or docker-insecure-dev); E2B_API_KEY is read from .env",
  );
  process.exit(2);
}
handler().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(c.red(`error: ${safeBlock((e as Error).message)}`));
    process.exit(2);
  },
);
