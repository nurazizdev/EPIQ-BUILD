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
import { checkManifest, type SubmissionManifest } from "./intake.ts";
import { POSTGRES_SERVICE, buildOverlay } from "./overlay.ts";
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
}

export interface JudgeOutcome {
  report: Report;
  /** Build output / app logs for package authors and local runs. Never shown to contestants during contests. */
  debug: { buildLog?: string; appLogs?: string; error?: string };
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
const POSTGRES_IMAGE = "postgres:16-alpine";

/** Files never uploaded from a submission (dev runner; production intake has its own rules). */
export function defaultSubmissionIgnore(rel: string): boolean {
  return rel.split("/").some((seg) => seg === "node_modules" || seg === ".git" || seg === ".epiq");
}

export function newRunId(): string {
  return `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

class JudgeError extends Error {}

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
    const compose = (...args: string[]) => [
      "docker",
      "compose",
      "-p",
      "sub",
      "--project-directory",
      "/work/src",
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
    if (pull && pull.exitCode !== 0)
      throw new JudgeError(`could not pull ${POSTGRES_IMAGE}: ${pull.stderr.trim().slice(-300)}`);
    if (build.exitCode !== 0) {
      debug.buildLog = tail(build.stdout + build.stderr, 200);
      const why = build.timedOut
        ? `build exceeded ${req.problem.limits.build_seconds}s`
        : `docker compose build failed:\n${tail(build.stdout + build.stderr, 25)}`;
      gate("build", false, since, why);
      return finish();
    }
    gate("build", true, since);

    const tester = await testerP;
    if (tester instanceof Error) throw new JudgeError(`tester setup failed: ${tester.message}`);

    // ---- 4. Network lock ------------------------------------------------------------------------------
    await tgt.lockNetwork();
    log("network locked (egress probe blocked)");

    // ---- 5. Boot --------------------------------------------------------------------------------------
    since = Date.now();
    if (req.problem.services.includes("postgres")) {
      const db = await tgt.exec(compose("up", "-d", "--wait", "--pull", "never", POSTGRES_SERVICE), {
        timeoutMs: 120_000,
      });
      if (db.exitCode !== 0) throw new JudgeError(`backing database did not start: ${tail(db.stderr, 10)}`);
    }
    const bootMs = req.problem.limits.boot_seconds * 1000;
    const up = await tgt.exec(compose("up", "-d", "--no-build", "--pull", "never"), { timeoutMs: bootMs });
    const healthy =
      up.exitCode === 0 && (await waitHealthy(tester, Math.max(5_000, bootMs - (Date.now() - since))));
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
      { req, target: tgt, tester, compose, deadline, now: mono, log },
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
      const tester = testerP ? await testerP : undefined;
      if (tester && !(tester instanceof Error)) await tester.destroy().catch(() => undefined);
      if (target) await target.destroy().catch(() => undefined);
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
}

/** Poll GET /health from the tester (uses /work/config.json for the URL and headers). */
async function waitHealthy(tester: Sandbox, timeoutMs: number): Promise<boolean> {
  const secs = String(Math.max(1, Math.round(timeoutMs / 1000)));
  const r = await tester.exec([...HARNESS, "health", "--config", "/work/config.json", "--timeout", secs], {
    timeoutMs: timeoutMs + 15_000,
  });
  try {
    return (JSON.parse(r.stdout) as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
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

  switch (action) {
    case "kill_app": {
      const r = await exec(["kill", "-s", "SIGKILL", "app"]);
      if (r.exitCode !== 0) return judgeFail("kill_app failed", r);
      env.appDown = true;
      return null;
    }
    case "restart_app": {
      const r = await exec(["start", "app"]);
      if (r.exitCode !== 0) return judgeFail("restart_app failed", r);
      const ok = await waitHealthy(rc.tester, rc.req.problem.limits.boot_seconds * 1000);
      if (!ok) {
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
      const r = await exec(["pause", POSTGRES_SERVICE]);
      if (r.exitCode !== 0) return judgeFail("pause_db failed", r);
      env.dbPaused = true;
      return null;
    }
    case "unpause_db": {
      const r = await exec(["unpause", POSTGRES_SERVICE]);
      if (r.exitCode !== 0) return judgeFail("unpause_db failed", r);
      env.dbPaused = false;
      return null;
    }
    case "dump_db": {
      const r = await exec(
        ["exec", "-T", POSTGRES_SERVICE, "pg_dump", "-U", "epiq", "--data-only", "epiq"],
        120_000,
      );
      if (r.exitCode !== 0) return judgeFail("dump_db failed", r);
      // A cut-off dump could hide exactly the rows a white-box check looks for: never judge on it.
      if (r.truncated) return errorResult(m.id, "dump_db output exceeded the capture limit");
      await rc.tester.writeFile(`/work/state/${m.id}/db_dump.sql`, r.stdout);
      return null;
    }
  }
}

/** Undo whatever a check left disturbed (it may have ended between a pause and an unpause). */
async function restore(rc: RunCtx, env: { dbPaused: boolean; appDown: boolean }): Promise<void> {
  if (env.dbPaused) await rc.target.exec(rc.compose("unpause", POSTGRES_SERVICE), { timeoutMs: 60_000 });
  if (env.appDown) {
    await rc.target.exec(rc.compose("start", "app"), { timeoutMs: 60_000 });
    await waitHealthy(rc.tester, rc.req.problem.limits.boot_seconds * 1000);
  }
}

function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}
