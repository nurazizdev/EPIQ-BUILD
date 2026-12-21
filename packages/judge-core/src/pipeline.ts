/**
 * Judge pipeline (JUDGE_SPEC §5): intake → build → network lock → boot → checks → verdict.
 *
 * All side effects go through the Runner interface and the `submission.readFile` callback, so the same
 * pipeline drives the local CLI (docker-insecure-dev) and the production worker (E2B / Firecracker).
 */
import { randomBytes, randomInt } from "node:crypto";
import { posix } from "node:path";
import {
  CheckMeta,
  type Calibration,
  type CheckResult,
  type CheckStage,
  type ControlAction,
  type GateName,
  type GateResult,
  type ProblemConfig,
  type Report,
  type ReportProvenance,
  type Runner,
  type Sandbox,
  type ScoredCheck,
  type SubmissionMode,
  type TargetSandbox,
  type Verdict,
} from "@epiq/contracts";
import {
  analyzeCompose,
  checkDockerfileBaseImages,
  isSafeRelativePath,
  type ComposeAnalysis,
} from "./composeProfile.ts";
import { collectBatchResults, errorResult, timeLimitResult } from "./harnessResults.ts";
import { hostSuspended, suspensionMessage, watchHostSuspend, type HostClock } from "./hostSuspend.ts";
import { tail } from "./excerpt.ts";
import { checkManifest, type SubmissionManifest } from "./intake.ts";
import {
  APP_DATABASE,
  POSTGRES_IMAGE,
  POSTGRES_SERVICE,
  POSTGRES_SUPERUSER,
  appRoleCommand,
  buildOverlay,
  dumpCommand,
} from "./overlay.ts";
import { computeSlos } from "./slo.ts";
import { ZERO_SCORE, computeVerdict, type VerdictOutput } from "./verdict.ts";
import { JUDGE_VERSION } from "./version.ts";

export interface JudgeRequest {
  runner: Runner;
  mode: SubmissionMode;
  problem: ProblemConfig;
  problemVersion: string;
  submission: {
    /** Local directory uploaded into the target sandbox. */
    dir: string;
    /** Every entry of the submission, symlinks not followed (stage 0 checks it before reading anything). */
    listFiles(): Promise<SubmissionManifest>;
    /** Read a file of the submission by POSIX path relative to its root; null if missing. */
    readFile(relPath: string): Promise<string | null>;
  };
  /** Local problem `tests/` directory and checker SDK `src/` directory. */
  testsDir: string;
  sdkDir: string;
  /** Local problem `contract/` directory (OpenAPI etc.), uploaded to /work/contract for contract checks. */
  contractDir?: string;
  /** The package's calibration.yaml, for performance SLOs (JUDGE_SPEC §7.4). */
  calibration?: Calibration;
  runId?: string;
  log?: (line: string) => void;
  /** Dev only: leave sandboxes running after the run. */
  keepSandboxes?: boolean;
  /** Tests only: the clocks behind the run deadline and host suspension detection. */
  clock?: HostClock;
  /** Checker SDK hash and tester image identity, copied into the report (JUDGE_SPEC §10). */
  provenance?: ReportProvenance;
}

export interface JudgeOutcome {
  report: Report;
  /** Build output / app logs for package authors and local runs. Never shown to contestants during contests. */
  debug: {
    buildLog?: string;
    appLogs?: string;
    error?: string;
    /** Sandboxes or networks that could not be destroyed (they may have leaked). */
    cleanupError?: string;
  };
}

const STAGE_ORDER: readonly CheckStage[] = [
  "contract",
  "functional",
  "security",
  "performance",
  "reliability",
  "quality",
];
const HARNESS = ["node", "--disable-warning=ExperimentalWarning", "/work/sdk/harness.ts"];
/** Exec budget per check in a batch: the harness's 120 s phase cap plus slack. */
const PHASE_BUDGET_MS = 130_000;
/** The harness stops itself this long before its exec timeout, so it can record and exit cleanly. */
const HARNESS_GRACE_MS = 5_000;
/** dump_db: honest apps stay far below this even after fuzzing and the load test (JUDGE_SPEC §7.2). */
const DUMP_MAX_BYTES = 64 * 1024 * 1024;
const DUMP_SECONDS = 90;
/**
 * Every compose call in the target names this judge-owned, empty env file. Without --env-file, compose
 * reads the project directory's .env, which is the submission's: it could set COMPOSE_PROFILES,
 * COMPOSE_FILE and other COMPOSE_* options, or feed ${...} interpolation in compose.yaml.
 */
const COMPOSE_ENV_FILE = "/work/epiq.compose.env";

/**
 * docker compose is a Go program: when it cannot create a thread (a build fork bomb took every PID in the
 * sandbox) it dies printing its goroutines. Only the tail of that survives, so match the dump itself.
 */
export function isGoCrashDump(output: string): boolean {
  return /^goroutine \d+ (gp=|\[)/m.test(output) && output.includes("runtime.");
}

/** Files never uploaded from a submission (dev runner; production intake has its own rules). */
export function defaultSubmissionIgnore(rel: string): boolean {
  return rel.split("/").some((seg) => seg === "node_modules" || seg === ".git" || seg === ".epiq");
}

export function newRunId(): string {
  return `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

class JudgeError extends Error {}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function judge(req: JudgeRequest): Promise<JudgeOutcome> {
  const runId = req.runId ?? newRunId();
  const log = req.log ?? (() => undefined);
  const startedAt = new Date();
  // Deadlines and durations use the monotonic clock: a wall-clock step must not move them. Host sleep
  // is caught by the heartbeat instead, which invalidates the run (see finish()).
  const clock = req.clock;
  const mono = clock ? () => clock.mono() : () => performance.now();
  const t0 = mono();
  const deadline = t0 + req.problem.limits.total_seconds * 1000;
  const heartbeat = watchHostSuspend(clock ? { clock } : {});
  const gates: GateResult[] = [];
  const debug: JudgeOutcome["debug"] = {};
  let checks: ScoredCheck[] = [];

  let target: TargetSandbox | undefined;
  let testerP: Promise<Sandbox | Error> | undefined;

  const finish = (forced?: { verdict: Verdict; detail: string[] }): JudgeOutcome => {
    const finishedAt = new Date();
    const hostStall = heartbeat.stop();
    let v: VerdictOutput = forced
      ? { ...forced, score: { ...ZERO_SCORE }, erroredChecks: [] }
      : computeVerdict({ mode: req.mode, gates, checks, problem: req.problem });
    if (hostSuspended(hostStall)) {
      // Every timer expired at once on resume, so gate failures, time limits and harness timeouts in
      // this run say nothing about the submission: whatever the checks said, the run must be repeated.
      const why = suspensionMessage(hostStall);
      log(`judge error: ${why}`);
      v = {
        verdict: "JUDGE_ERROR",
        detail: [why, ...(forced?.detail ?? [])],
        score: { ...ZERO_SCORE },
        erroredChecks: [],
      };
    }
    const report: Report = {
      schema: "epiq/report@1",
      runId,
      mode: req.mode,
      problem: { id: req.problem.id, version: req.problemVersion },
      judgeVersion: JUDGE_VERSION,
      runnerClass: req.runner.runnerClass,
      verdict: v.verdict,
      verdictDetail: v.detail,
      ...(v.erroredChecks.length > 0 ? { erroredChecks: v.erroredChecks } : {}),
      score: v.score,
      gates,
      checks,
      timings: {
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        totalMs: Math.round(mono() - t0),
        hostStall,
      },
      ...(req.provenance ? { provenance: req.provenance } : {}),
    };
    return { report, debug };
  };

  const gate = (name: GateName, ok: boolean, since: number, message?: string) => {
    gates.push({ gate: name, ok, durationMs: Date.now() - since, ...(message ? { message } : {}) });
    log(
      `${name}: ${ok ? "ok" : "FAILED"} (${((Date.now() - since) / 1000).toFixed(1)}s)${message && !ok ? ` - ${message}` : ""}`,
    );
  };

  try {
    // ---- 1. Intake (static, no sandbox) -------------------------------------------------------------
    let since = Date.now();
    const intake = await runIntake(req);
    gate("intake", intake.errors.length === 0, since, intake.errors.join("; "));
    if (intake.errors.length > 0 || !intake.analysis) return finish();
    const analysis = intake.analysis;

    // ---- 2. Sandboxes + upload ------------------------------------------------------------------------
    const { vcpu, memory_gib } = req.problem.limits.target;
    target = await req.runner.createTarget({ runId, vcpu, memoryGib: memory_gib });
    const tgt = target;
    log(`target sandbox ${tgt.id} ready`);
    // Tester setup overlaps with the build.
    testerP = setupTester(req, runId, tgt).catch((e: unknown) =>
      e instanceof Error ? e : new Error(String(e)),
    );

    await tgt.uploadDir(req.submission.dir, "/work/src", { ignore: defaultSubmissionIgnore });
    const overlay = buildOverlay({ analysis, services: req.problem.services, publicBaseUrl: tgt.appUrl });
    await tgt.writeFile("/work/epiq.overlay.yaml", overlay.yaml);
    await tgt.writeFile(COMPOSE_ENV_FILE, "# judge-owned and intentionally empty\n");
    const compose = (...args: string[]) => [
      "docker",
      "compose",
      "-p",
      "sub",
      "--project-directory",
      "/work/src",
      "--env-file",
      COMPOSE_ENV_FILE,
      "-f",
      `/work/src/${intake.composeFile}`,
      "-f",
      "/work/epiq.overlay.yaml",
      ...args,
    ];

    // ---- 3. Build (internet allowed) ------------------------------------------------------------------
    since = Date.now();
    const [build, pull] = await Promise.all([
      tgt.exec(compose("build"), { timeoutMs: req.problem.limits.build_seconds * 1000 }),
      req.problem.services.includes("postgres")
        ? tgt.exec(["docker", "pull", "-q", POSTGRES_IMAGE], { timeoutMs: 300_000 })
        : Promise.resolve(null),
    ]);
    // The contestant's build result comes first: a build that exhausts the target's PIDs or memory also
    // breaks the judge's concurrent pull, and that run is BUILD_FAILED, not JUDGE_ERROR.
    if (build.exitCode !== 0) {
      debug.buildLog = tail(build.stdout + build.stderr, 200);
      const out = build.stdout + build.stderr;
      const why = build.timedOut
        ? `build exceeded ${req.problem.limits.build_seconds}s`
        : isGoCrashDump(out)
          ? "docker compose build failed: the build client crashed, usually because the build used up the " +
            `sandbox's process limit:\n${tail(out, 25)}`
          : `docker compose build failed:\n${tail(out, 25)}`;
      gate("build", false, since, why);
      return finish();
    }
    if (pull && pull.exitCode !== 0)
      throw new JudgeError(`could not pull ${POSTGRES_IMAGE}: ${pull.stderr.trim().slice(-300)}`);
    gate("build", true, since);

    const tester = await testerP;
    if (tester instanceof Error) throw new JudgeError(`tester setup failed: ${tester.message}`);

    // ---- 4. Network lock ------------------------------------------------------------------------------
    await tgt.lockNetwork();
    log("network locked (egress probe blocked)");

    // ---- 5. Boot --------------------------------------------------------------------------------------
    if (overlay.db) {
      const db = await tgt.exec(compose("up", "-d", "--wait", "--pull", "never", POSTGRES_SERVICE), {
        timeoutMs: 120_000,
      });
      if (db.exitCode !== 0) throw new JudgeError(`backing database did not start: ${tail(db.stderr, 10)}`);
      // The app's own unprivileged role, created before the app can connect.
      const role = await tgt.exec(compose("exec", "-T", POSTGRES_SERVICE, ...appRoleCommand(overlay.db)), {
        timeoutMs: 60_000,
      });
      if (role.exitCode !== 0)
        throw new JudgeError(`could not create the app's database role: ${tail(role.stderr, 10)}`);
    }
    // The boot budget starts now: the judge's own database start-up is not the contestant's time.
    since = Date.now();
    const bootMs = req.problem.limits.boot_seconds * 1000;
    const up = await tgt.exec(compose("up", "-d", "--no-build", "--pull", "never"), { timeoutMs: bootMs });
    const healthy =
      up.exitCode === 0 &&
      (await waitHealthy(tester, Math.max(5_000, bootMs - (Date.now() - since)))) === "healthy";
    if (!healthy) {
      debug.appLogs = tail(
        (await tgt.exec(compose("logs", "--no-color", "--tail", "200"), { timeoutMs: 30_000 })).stdout,
        200,
      );
      gate(
        "boot",
        false,
        since,
        up.exitCode !== 0
          ? `docker compose up failed: ${tail(up.stderr, 10)}`
          : `GET /health did not return 200 within ${req.problem.limits.boot_seconds}s`,
      );
      return finish();
    }
    gate("boot", true, since);

    // ---- 6. Checks ------------------------------------------------------------------------------------
    const metas = await listChecks(tester);
    const selected = metas
      .filter((m) => req.mode !== "PRETEST" || m.pretest)
      .sort((a, b) => stageRank(a) - stageRank(b) || a.id.localeCompare(b.id));
    const runnerClass = req.runner.runnerClass;
    const elsewhere = (m: CheckMeta) => m.runners !== undefined && !m.runners.includes(runnerClass);
    log(`running ${selected.filter((m) => !elsewhere(m)).length} checks`);
    const results = await runChecks(
      { req, target: tgt, tester, compose, deadline, now: mono, log, services: analysis.runtimeServices },
      selected.filter((m) => !elsewhere(m)),
    );
    for (const m of selected.filter(elsewhere)) {
      results.set(m.id, {
        id: m.id,
        outcome: "SKIPPED",
        positiveControl: "NOT_APPLICABLE",
        message: `only meaningful on ${m.runners?.join(", ")}; this run used ${runnerClass}`,
        durationMs: 0,
      });
    }
    checks = selected.map((m) => {
      const r = results.get(m.id) ?? {
        id: m.id,
        outcome: "ERROR" as const,
        positiveControl: "NOT_APPLICABLE" as const,
        message: "no result",
        durationMs: 0,
      };
      return {
        ...m,
        outcome: r.outcome,
        positiveControl: r.positiveControl,
        message: r.message,
        ...(r.evidence !== undefined ? { evidence: r.evidence } : {}),
        ...(r.metrics !== undefined ? { metrics: r.metrics } : {}),
        durationMs: r.durationMs,
      };
    });
    return finish();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    debug.error = e instanceof Error && !(e instanceof JudgeError) ? (e.stack ?? message) : message;
    log(`judge error: ${message}`);
    return finish({ verdict: "JUDGE_ERROR", detail: [message] });
  } finally {
    if (!req.keepSandboxes) {
      // The verdict stands, but a sandbox or network that could not be removed is reported, not swallowed.
      const leaks: string[] = [];
      const tester = testerP ? await testerP : undefined;
      if (tester && !(tester instanceof Error))
        await tester.destroy().catch((e: unknown) => leaks.push(`tester ${tester.id}: ${errorText(e)}`));
      if (target) {
        const t = target;
        await t.destroy().catch((e: unknown) => leaks.push(`target ${t.id}: ${errorText(e)}`));
      }
      if (leaks.length > 0) {
        debug.cleanupError = leaks.join("; ");
        log(`cleanup failed: ${debug.cleanupError}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------------------------------

async function runIntake(
  req: JudgeRequest,
): Promise<{ errors: string[]; analysis?: ComposeAnalysis; composeFile: string }> {
  let composeFile = "compose.yaml";
  const manifest = await req.submission.listFiles();
  const repoErrors = checkManifest(manifest);
  if (repoErrors.length > 0) return { errors: repoErrors, composeFile };
  let text = await req.submission.readFile(composeFile);
  if (text === null) {
    composeFile = "compose.yml";
    text = await req.submission.readFile(composeFile);
  }
  if (text === null) return { errors: ["compose.yaml not found at the repository root"], composeFile };

  const analysis = analyzeCompose(text, manifest);
  const errors = [...analysis.errors];
  for (const [service, b] of Object.entries(analysis.builds)) {
    const path = posix.normalize(posix.join(b.context, b.dockerfile));
    if (!isSafeRelativePath(path)) {
      errors.push(`services.${service}: dockerfile path escapes the repository`);
      continue;
    }
    const dockerfile = await req.submission.readFile(path);
    if (dockerfile === null) errors.push(`services.${service}: ${path} not found`);
    else
      errors.push(...checkDockerfileBaseImages(dockerfile).map((e) => `services.${service} (${path}): ${e}`));
  }
  return { errors, analysis, composeFile };
}

// ---------------------------------------------------------------------------------------------------
// Tester
// ---------------------------------------------------------------------------------------------------

async function setupTester(req: JudgeRequest, runId: string, target: TargetSandbox): Promise<Sandbox> {
  const tester = await req.runner.createTester({ runId, target });
  try {
    await tester.uploadDir(req.sdkDir, "/work/sdk", { ignore: (p) => p.endsWith(".test.ts") });
    await tester.uploadDir(req.testsDir, "/work/tests");
    if (req.contractDir) await tester.uploadDir(req.contractDir, "/work/contract");
    await tester.writeFile("/work/package.json", JSON.stringify({ type: "module", private: true }));
    await tester.writeFile(
      "/work/config.json",
      JSON.stringify({
        baseUrl: target.appUrl,
        seed: randomInt(1, 2 ** 31),
        headers: target.appHeaders,
        slo: computeSlos(req.problem, req.calibration, req.runner.runnerClass),
      }),
    );
    return tester;
  } catch (e) {
    // judge() only ever sees the error, never this sandbox, so it is destroyed here or not at all.
    if (req.keepSandboxes) throw e;
    const destroyed = await tester.destroy().then(
      () => "",
      (d: unknown) => `; destroying tester ${tester.id} also failed: ${errorText(d)}`,
    );
    throw new Error(`${errorText(e)}${destroyed}`, { cause: e });
  }
}

/**
 * Poll GET /health from the tester (uses /work/config.json for the URL and headers). "unhealthy" means the
 * probe ran and the app never answered 200. A probe that could not run (non-zero exit, timeout, output
 * that is not the harness's verdict) is the judge's fault, never the app's: it throws JudgeError.
 */
async function waitHealthy(tester: Sandbox, timeoutMs: number): Promise<"healthy" | "unhealthy"> {
  const secs = String(Math.max(1, Math.round(timeoutMs / 1000)));
  const r = await tester.exec([...HARNESS, "health", "--config", "/work/config.json", "--timeout", secs], {
    timeoutMs: timeoutMs + 15_000,
  });
  if (r.timedOut || r.exitCode !== 0) {
    const why = r.timedOut ? "timed out" : `exit ${r.exitCode}`;
    throw new JudgeError(`health probe failed (${why}): ${tail(r.stderr, 5, 2048)}`);
  }
  let ok: unknown;
  try {
    ok = (JSON.parse(r.stdout) as { ok?: unknown } | null)?.ok;
  } catch {
    ok = undefined;
  }
  if (typeof ok !== "boolean")
    throw new JudgeError(`health probe printed unexpected output: ${JSON.stringify(r.stdout.slice(0, 200))}`);
  return ok ? "healthy" : "unhealthy";
}

async function listChecks(tester: Sandbox): Promise<CheckMeta[]> {
  const r = await tester.exec([...HARNESS, "list", "--tests", "/work/tests"], { timeoutMs: 60_000 });
  if (r.exitCode !== 0) throw new JudgeError(`could not load checks: ${tail(r.stderr, 15)}`);
  const parsed = CheckMeta.array().safeParse(JSON.parse(r.stdout));
  if (!parsed.success) throw new JudgeError(`invalid check metadata: ${parsed.error.message.slice(0, 800)}`);
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------------

interface RunCtx {
  req: JudgeRequest;
  target: TargetSandbox;
  tester: Sandbox;
  compose: (...args: string[]) => string[];
  /** Run deadline on the `now` clock (monotonic). */
  deadline: number;
  now: () => number;
  log: (line: string) => void;
  /**
   * Every contestant runtime service (the Compose Profile analysis). A crash or restart acts on all of
   * them, never on judge-injected backing services: `app` may be a stateless proxy in front of the others.
   */
  services: readonly string[];
}

const isSimple = (m: CheckMeta) => m.steps.length === 1 && m.steps[0] !== undefined && "run" in m.steps[0];
const stageRank = (m: CheckMeta) => STAGE_ORDER.indexOf(m.stage);

async function runChecks(rc: RunCtx, metas: CheckMeta[]): Promise<Map<string, CheckResult>> {
  const results = new Map<string, CheckResult>();
  let batchNo = 0;

  // Single-phase checks: one harness process per (stage, phase name), in stage order.
  const simple = metas.filter(isSimple).sort((a, b) => stageRank(a) - stageRank(b));
  const batches = new Map<string, CheckMeta[]>();
  for (const m of simple) {
    const phase = (m.steps[0] as { run: string }).run;
    const key = `${m.stage}\u0000${phase}`;
    batches.set(key, [...(batches.get(key) ?? []), m]);
  }
  for (const [key, batch] of batches) {
    const phase = key.split("\u0000")[1] ?? "run";
    rc.log(`  ${batch[0]?.stage}: ${batch.map((m) => m.id).join(", ")}`);
    for (const r of await harnessRun(rc, batch, phase, true, batchNo++)) results.set(r.id, r);
  }

  // Multi-step checks with judge actions run last, one at a time, because they disturb the app.
  const phased = metas.filter((m) => !isSimple(m)).sort((a, b) => stageRank(a) - stageRank(b));
  for (const m of phased) {
    rc.log(
      `  ${m.stage}: ${m.id} [${m.steps.map((s) => ("run" in s ? s.run : `<${s.action}>`)).join(" → ")}]`,
    );
    const env = { dbPaused: false, appDown: false };
    const started = rc.now();
    const elapsed = () => Math.round(rc.now() - started);
    for (let i = 0; i < m.steps.length; i++) {
      const step = m.steps[i];
      if (!step) break;
      const last = i === m.steps.length - 1;
      if ("run" in step) {
        const [r] = await harnessRun(rc, [m], step.run, last, batchNo++);
        if (r) {
          results.set(m.id, { ...r, durationMs: elapsed() });
          break;
        }
        if (last) results.set(m.id, errorResult(m.id, "check produced no result in its final phase"));
      } else {
        const failure = await control(rc, step.action, m, env);
        if (failure) {
          results.set(m.id, { ...failure, durationMs: elapsed() });
          break;
        }
        if (last)
          results.set(m.id, errorResult(m.id, "check ends with an action instead of a phase (package bug)"));
      }
    }
    await restore(rc, env);
  }
  return results;
}

async function harnessRun(
  rc: RunCtx,
  metas: readonly CheckMeta[],
  phase: string,
  final: boolean,
  n: number,
): Promise<CheckResult[]> {
  const totalSeconds = rc.req.problem.limits.total_seconds;
  const remaining = rc.deadline - rc.now();
  if (remaining <= 0) {
    const why = `the run reached the problem's ${totalSeconds} s total time limit before this check ran`;
    return metas.map((m) => timeLimitResult(m, why));
  }
  const budget = metas.length * PHASE_BUDGET_MS;
  const timeoutMs = Math.min(budget, remaining);
  const timeLimitWhy =
    timeoutMs < budget
      ? `the run reached the problem's ${totalSeconds} s total time limit`
      : `the check batch ran over its ${Math.round(budget / 1000)} s budget`;
  const out = `/work/out/${n}.jsonl`;
  const r = await rc.tester.exec(
    [
      ...HARNESS,
      "run",
      "--tests",
      "/work/tests",
      "--config",
      "/work/config.json",
      "--ids",
      metas.map((m) => m.id).join(","),
      "--phase",
      phase,
      "--final",
      final ? "1" : "0",
      "--out",
      out,
      // The harness ends unfinished checks itself before this exec is killed, and exits.
      "--budget-ms",
      String(Math.max(1_000, Math.round(timeoutMs - HARNESS_GRACE_MS))),
    ],
    { timeoutMs },
  );
  // Read the results even after a timeout or crash: finished checks keep their result. `cat` through
  // exec (not readFile) because exec reports when the runner cut the output off.
  const read = await rc.tester.exec(["cat", out], { timeoutMs: 60_000 });
  const file = read.exitCode === 0 ? { text: read.stdout, truncated: read.truncated === true } : null;
  return collectBatchResults({ metas, final, exec: r, file, timeLimitWhy });
}

/** Perform a judge action between checker phases. Returns a result only if the check must end here. */
async function control(
  rc: RunCtx,
  action: ControlAction,
  m: CheckMeta,
  env: { dbPaused: boolean; appDown: boolean },
): Promise<CheckResult | null> {
  const needsDb = action === "pause_db" || action === "unpause_db" || action === "dump_db";
  if (needsDb && !rc.req.problem.services.includes("postgres")) {
    return errorResult(m.id, `action ${action} needs the postgres backing service (package bug)`);
  }
  const exec = (args: string[], timeoutMs = 60_000) => rc.target.exec(rc.compose(...args), { timeoutMs });
  const judgeFail = (what: string, r: { stderr: string }) =>
    errorResult(m.id, `${what}: ${tail(r.stderr, 5)}`);

  // Each flag is set BEFORE its action: an action that fails or times out may still have taken effect
  // inside the target, and restore() must then assume the worst.
  switch (action) {
    case "kill_app": {
      env.appDown = true;
      const r = await exec(["kill", "-s", "SIGKILL", ...rc.services]);
      if (r.exitCode !== 0 && !(await noneRunning(rc))) return judgeFail("kill_app failed", r);
      return null;
    }
    case "restart_app": {
      const r = await exec(["start", ...rc.services]);
      if (r.exitCode !== 0) return judgeFail("restart_app failed", r);
      // A probe failure throws JudgeError: the judge, not the app, failed here.
      const health = await waitHealthy(rc.tester, rc.req.problem.limits.boot_seconds * 1000);
      if (health !== "healthy") {
        // The services were started; an app that stays unhealthy is its own failure. restore() would only
        // start them again and wait another boot budget for the same answer.
        env.appDown = false;
        return {
          id: m.id,
          outcome: "FAIL",
          positiveControl: "PASS",
          message: `the app did not become healthy within ${rc.req.problem.limits.boot_seconds}s after a restart`,
          durationMs: 0,
        };
      }
      env.appDown = false;
      return null;
    }
    case "pause_db": {
      env.dbPaused = true;
      const r = await exec(["pause", POSTGRES_SERVICE]);
      if (r.exitCode !== 0) return judgeFail("pause_db failed", r);
      return null;
    }
    case "unpause_db": {
      const r = await exec(["unpause", POSTGRES_SERVICE]);
      if (r.exitCode !== 0) return judgeFail("unpause_db failed", r);
      env.dbPaused = false;
      return null;
    }
    case "dump_db": {
      const dump = [
        "exec",
        "-T",
        POSTGRES_SERVICE,
        ...dumpCommand({ superuser: POSTGRES_SUPERUSER, database: APP_DATABASE }, DUMP_SECONDS),
      ];
      const r = await rc.target.exec(rc.compose(...dump), {
        timeoutMs: (DUMP_SECONDS + 30) * 1000,
        maxOutput: DUMP_MAX_BYTES,
      });
      // pg_dump is killed inside the container after DUMP_SECONDS (exit 137), so outliving the exec's own,
      // longer timeout means the judge's control channel hung, not the dump.
      if (r.timedOut) return judgeFail("dump_db: docker compose exec hung", r);
      // A dump that fails, is blocked or is cut off says nothing either way: never judge on it. The app
      // controls everything that can cause that (its locks, its data volume, the load it puts on the
      // database), so it is INCONCLUSIVE, not a judge error: unless the judge cannot even reach the target.
      if (r.exitCode !== 0 || r.truncated) {
        const alive = await rc.target.exec(["true"], { timeoutMs: 30_000 });
        if (alive.exitCode !== 0) return judgeFail("dump_db failed and the target does not respond", r);
        const why = r.truncated
          ? `the data is larger than ${DUMP_MAX_BYTES / 1024 / 1024} MiB`
          : r.exitCode === 137
            ? `pg_dump did not finish within ${DUMP_SECONDS}s`
            : `pg_dump failed (locked or refused): ${tail(r.stderr, 3, 1024)}`;
        return {
          id: m.id,
          outcome: "INCONCLUSIVE",
          positiveControl: "FAIL",
          message: `database could not be inspected: ${why}`,
          durationMs: 0,
        };
      }
      await rc.tester.writeFile(`/work/state/${m.id}/db_dump.sql`, r.stdout);
      return null;
    }
  }
}

/** True if none of the contestant's runtime services is running (e.g. a kill that "failed" on exited ones). */
async function noneRunning(rc: RunCtx): Promise<boolean> {
  const ps = await rc.target.exec(rc.compose("ps", "-q", "--status", "running", ...rc.services), {
    timeoutMs: 30_000,
  });
  return ps.exitCode === 0 && ps.stdout.trim() === "";
}

/**
 * Undo whatever a check left disturbed (it may have ended between a pause and an unpause, or after a kill),
 * so the next check does not run against a frozen database or a dead app. A restore the judge cannot
 * complete is a judge fault and throws JudgeError: blaming later checks' failures on the contestant would
 * be wrong. An app that is restarted but stays unhealthy is the app's own failure, not the judge's.
 */
async function restore(rc: RunCtx, env: { dbPaused: boolean; appDown: boolean }): Promise<void> {
  if (env.dbPaused) {
    const r = await rc.target.exec(rc.compose("unpause", POSTGRES_SERVICE), { timeoutMs: 60_000 });
    if (r.exitCode !== 0) {
      // `unpause` also fails if the database is not paused at all (a pause that failed without effect).
      const ps = await rc.target.exec(rc.compose("ps", "-q", "--status", "paused", POSTGRES_SERVICE), {
        timeoutMs: 30_000,
      });
      if (ps.exitCode !== 0 || ps.stdout.trim() !== "")
        throw new JudgeError(`could not unpause the backing database: ${tail(r.stderr, 5, 2048)}`);
    }
    env.dbPaused = false;
  }
  if (env.appDown) {
    const r = await rc.target.exec(rc.compose("start", ...rc.services), { timeoutMs: 60_000 });
    if (r.exitCode !== 0)
      throw new JudgeError(`could not restart the app's services: ${tail(r.stderr, 5, 2048)}`);
    if ((await waitHealthy(rc.tester, rc.req.problem.limits.boot_seconds * 1000)) === "healthy")
      env.appDown = false;
    else rc.log("    the app is still unhealthy after a restart; later checks run against it as it is");
  }
}
