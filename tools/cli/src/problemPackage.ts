/**
 * Problem package loading (PROBLEM_PACKAGE_SPEC §2–§6): problem.yaml, tests, reference solutions.
 * Flawed references are either full submissions or a `flaw.patch` against reference/correct/ts.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { Calibration, CheckMeta, ExpectedOutcome, ProblemConfig } from "@epiq/contracts";

export interface Reference {
  /** e.g. "correct/ts", "flawed/idor" */
  name: string;
  kind: "correct" | "flawed";
  /** Full submission directory, or the base directory a patch applies to. */
  dir: string;
  patch?: string;
  expected: ExpectedOutcome;
}

export interface ProblemPackage {
  dir: string;
  config: ProblemConfig;
  version: string;
  testsDir: string;
  /** contract/ (OpenAPI etc.), if the package has one. */
  contractDir?: string;
  /** calibration.yaml: reference p95 per runner class for performance checks. */
  calibration?: Calibration;
  references: Reference[];
}

/** Written by `epiq problem calibrate`; excluded from the version hash so writing it cannot make it stale. */
export const CALIBRATION_FILE = "calibration.yaml";

const SKIP_DIRS = new Set(["node_modules", ".git", ".epiq", "__pycache__", ".venv"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** Content hash of the whole package: the "problem version" recorded in reports. */
export function packageVersion(dir: string): string {
  const h = createHash("sha256");
  for (const file of walk(dir)) {
    if (relative(dir, file) === CALIBRATION_FILE) continue;
    h.update(relative(dir, file).split(sep).join("/"));
    h.update("\0");
    h.update(readFileSync(file));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

export function loadPackage(pkgDir: string): ProblemPackage {
  const dir = resolve(pkgDir);
  const config = ProblemConfig.parse(parse(readFileSync(join(dir, "problem.yaml"), "utf8")));
  const references: Reference[] = [];

  const correctRoot = join(dir, "reference", "correct");
  if (existsSync(correctRoot)) {
    for (const name of readdirSync(correctRoot).sort()) {
      const d = join(correctRoot, name);
      if (statSync(d).isDirectory()) {
        references.push({
          name: `correct/${name}`,
          kind: "correct",
          dir: d,
          expected: { verdict: "ACCEPTED", failing: [] },
        });
      }
    }
  }

  const flawedRoot = join(dir, "reference", "flawed");
  if (existsSync(flawedRoot)) {
    for (const name of readdirSync(flawedRoot).sort()) {
      const d = join(flawedRoot, name);
      if (!statSync(d).isDirectory()) continue;
      const expected = ExpectedOutcome.parse(parse(readFileSync(join(d, "expected.yaml"), "utf8")));
      const patch = join(d, "flaw.patch");
      if (existsSync(patch)) {
        const base = expected.base ?? "correct/ts";
        if (!/^correct\/[\w.-]+$/.test(base) || !existsSync(join(dir, "reference", ...base.split("/"))))
          throw new Error(`flawed/${name}: base ${base} is not an existing correct/<name> reference`);
        references.push({
          name: `flawed/${name}`,
          kind: "flawed",
          dir: join(dir, "reference", ...base.split("/")),
          patch,
          expected,
        });
      } else {
        references.push({ name: `flawed/${name}`, kind: "flawed", dir: d, expected });
      }
    }
  }

  const calibrationFile = join(dir, CALIBRATION_FILE);
  const contractDir = join(dir, "contract");
  return {
    dir,
    config,
    version: packageVersion(dir),
    testsDir: join(dir, "tests"),
    ...(existsSync(contractDir) ? { contractDir } : {}),
    ...(existsSync(calibrationFile)
      ? { calibration: Calibration.parse(parse(readFileSync(calibrationFile, "utf8")) ?? {}) }
      : {}),
    references,
  };
}

/** A directory holding the reference's source; patched references are materialized into a temp dir. */
export function materialize(ref: Reference): { dir: string; cleanup: () => void } {
  if (!ref.patch) return { dir: ref.dir, cleanup: () => undefined };
  const tmp = mkdtempSync(join(tmpdir(), "epiq-ref-"));
  cpSync(ref.dir, tmp, { recursive: true, filter: (src) => !src.split(sep).some((s) => SKIP_DIRS.has(s)) });
  const r = spawnSync("git", ["apply", "--whitespace=nowarn", ref.patch], { cwd: tmp, encoding: "utf8" });
  if (r.error) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(
      `${ref.name}: could not run git to apply flaw.patch (is git on PATH?): ${r.error.message}`,
    );
  }
  if (r.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(
      `${ref.name}: flaw.patch does not apply to ${relative(process.cwd(), ref.dir)}: ${r.stderr.trim()}`,
    );
  }
  return { dir: tmp, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

export interface LintResult {
  errors: string[];
  warnings: string[];
  checks: CheckMeta[];
}

/** Static package checks that need no sandbox (PROBLEM_PACKAGE_SPEC §6, rules 1–2 and 6). */
export async function lintPackage(pkg: ProblemPackage): Promise<LintResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const checks: CheckMeta[] = [];

  const files = existsSync(pkg.testsDir) ? walk(pkg.testsDir).filter((f) => f.endsWith(".check.ts")) : [];
  if (files.length === 0) errors.push("tests/: no *.check.ts files");

  // Checkers run alone in the tester: runtime imports must stay inside tests/ (or be node: builtins).
  // Type-only imports (e.g. from the checker SDK) are erased by Node and are fine.
  const allTs = existsSync(pkg.testsDir) ? walk(pkg.testsDir).filter((f) => f.endsWith(".ts")) : [];
  for (const file of allTs) {
    const rel = relative(pkg.dir, file).split(sep).join("/");
    for (const spec of runtimeImports(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) continue;
      const escapes = relative(pkg.testsDir, resolve(dirname(file), spec)).startsWith("..");
      if (!spec.startsWith(".") || escapes) {
        errors.push(
          `${rel}: runtime import "${spec}" is not available in the tester (use "import type" or a file under tests/)`,
        );
      }
    }
  }

  const seen = new Map<string, string>();
  for (const file of files) {
    const rel = relative(pkg.dir, file).split(sep).join("/");
    let mod: { default?: { meta?: unknown; phases?: Record<string, unknown> } };
    try {
      mod = (await import(pathToFileURL(file).href)) as typeof mod;
    } catch (e) {
      errors.push(`${rel}: cannot be imported: ${(e as Error).message}`);
      continue;
    }
    const raw = mod.default?.meta as Record<string, unknown> | undefined;
    const parsed = CheckMeta.safeParse({ steps: [{ run: "run" }], ...raw });
    if (!parsed.success) {
      errors.push(
        `${rel}: invalid meta: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
      continue;
    }
    const meta = parsed.data;
    if (seen.has(meta.id))
      errors.push(`${rel}: duplicate check id ${meta.id} (also in ${seen.get(meta.id)})`);
    seen.set(meta.id, rel);
    if (meta.runners)
      warnings.push(
        `${meta.id}: only runs on ${meta.runners.join(", ")} (SKIPPED elsewhere); meant for judge self-tests`,
      );
    for (const step of meta.steps) {
      if ("run" in step && typeof mod.default?.phases?.[step.run] !== "function")
        errors.push(`${rel}: steps reference missing phase "${step.run}"`);
    }
    const lastStep = meta.steps[meta.steps.length - 1];
    if (lastStep && !("run" in lastStep)) errors.push(`${rel}: the last step must be a phase, not an action`);
    if (
      meta.steps.some(
        (s) =>
          "action" in s && (s.action === "pause_db" || s.action === "dump_db" || s.action === "unpause_db"),
      ) &&
      !pkg.config.services.includes("postgres")
    ) {
      errors.push(`${rel}: database actions need services: [postgres] in problem.yaml`);
    }
    checks.push(meta);
  }

  for (const t of pkg.config.subtasks) {
    if (!checks.some((c) => c.stage === "functional" && c.group === t.id))
      errors.push(`subtask ${t.id} has no functional checks`);
  }
  for (const c of checks.filter((c) => c.stage === "functional")) {
    if (pkg.config.subtasks.length > 0 && !pkg.config.subtasks.some((t) => t.id === c.group)) {
      errors.push(`${c.id}: group ${c.group} is not a declared subtask`);
    }
  }
  if (!checks.some((c) => c.pretest))
    warnings.push("no pretest checks: contestants get no feedback during contests");

  const ids = new Set(checks.map((c) => c.id));
  if (!pkg.references.some((r) => r.kind === "correct"))
    errors.push("reference/correct: at least one correct solution is required");
  const flawed = pkg.references.filter((r) => r.kind === "flawed");
  if (flawed.length < 5)
    warnings.push(`only ${flawed.length} flawed references (spec requires ≥ 5 before publishing)`);
  for (const r of flawed) {
    if (r.expected.verdict === "ACCEPTED")
      errors.push(`${r.name}: a flawed reference cannot expect ACCEPTED`);
    for (const id of r.expected.failing)
      if (!ids.has(id)) errors.push(`${r.name}: expected failing check ${id} does not exist`);
  }

  // A blocking security/reliability check that no flawed reference trips has never been shown to detect
  // anything: it might pass vacuously.
  const exercised = new Set(flawed.flatMap((r) => r.expected.failing));
  const unproven = checks.filter(
    (c) => c.blocking && (c.stage === "security" || c.stage === "reliability") && !exercised.has(c.id),
  );
  if (unproven.length > 0) {
    warnings.push(
      `checks no flawed reference trips (detection unproven): ${unproven.map((c) => c.id).join(", ")}`,
    );
  }

  // Performance SLOs are relative to a calibration (JUDGE_SPEC §7.4). Without one the checks skip.
  const perf = checks.filter((c) => c.stage === "performance");
  if (perf.length > 0 && !pkg.calibration)
    warnings.push(`no ${CALIBRATION_FILE}: performance checks skip until \`epiq problem calibrate\` runs`);
  for (const [runnerClass, entries] of Object.entries(pkg.calibration ?? {})) {
    for (const [id, entry] of Object.entries(entries)) {
      if (!ids.has(id))
        warnings.push(`${CALIBRATION_FILE}: ${runnerClass}/${id} is not a check in this package`);
      else if (entry.package_version !== pkg.version)
        warnings.push(
          `${CALIBRATION_FILE}: ${runnerClass}/${id} was measured on package ${entry.package_version}, ` +
            `now ${pkg.version}; recalibrate if the workload or the app under test changed`,
        );
    }
  }
  return { errors, warnings, checks };
}

/** Module specifiers of value (non-type) imports and re-exports in a TS source file. */
export function runtimeImports(source: string): string[] {
  const out: string[] = [];
  const re = /^\s*(?:import|export)\s+(type\s+)?(?:[^;]*?\sfrom\s+)?["']([^"']+)["']/gm;
  for (const m of source.matchAll(re)) {
    if (!m[1] && m[2]) out.push(m[2]);
  }
  return out;
}

/**
 * Copy the package to a temp dir so a long validation run judges one consistent version, even if
 * files are edited meanwhile.
 */
export function snapshotPackage(pkgDir: string): { dir: string; cleanup: () => void } {
  const tmp = mkdtempSync(join(tmpdir(), "epiq-pkg-"));
  cpSync(resolve(pkgDir), tmp, {
    recursive: true,
    filter: (src) => !src.split(sep).some((s) => SKIP_DIRS.has(s)),
  });
  return { dir: tmp, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}
