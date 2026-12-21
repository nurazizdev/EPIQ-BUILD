/**
 * Problem package loading (PROBLEM_PACKAGE_SPEC §2–§6): problem.yaml, tests, reference solutions.
 * Flawed references are either full submissions or a `flaw.patch` against reference/correct/ts.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { Calibration, CheckMeta, ExpectedOutcome, ProblemConfig, RUNNER_CLASSES } from "@epiq/contracts";
import { GATE_VERDICTS } from "@epiq/judge-core";
import { calibrationStatus } from "./calibration.ts";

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

/**
 * Files git considers part of the tree under `dir` (tracked, plus untracked files that are not ignored),
 * as POSIX paths relative to `dir`. null when `dir` is not in a git work tree, git is missing, or git
 * sees nothing there (e.g. the whole directory is ignored).
 */
function gitVisibleFiles(dir: string): Set<string> | null {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  const files = new Set(r.stdout.split("\0").filter(Boolean));
  return files.size > 0 ? files : null;
}

/**
 * Package files with uncommitted changes (modified, added or untracked and not ignored), as git prints
 * them (relative to the repository root, not to `dir`). They count toward the version and are judged, but
 * the version then names no commit. null when `dir` is not in a git work tree.
 */
export function uncommittedFiles(dir: string): string[] | null {
  const r = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], {
    cwd: resolve(dir),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  // Entries are "XY path"; a rename is followed by its source path as a separate NUL-terminated field.
  const out: string[] = [];
  const fields = r.stdout.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] ?? "";
    if (f.length < 4) continue;
    out.push(f.slice(3));
    if (f[0] === "R" || f[0] === "C") i++;
  }
  return out;
}

export interface FileSetOptions {
  /**
   * Honour .gitignore when `dir` is in a git work tree (default true). Snapshots pass false: they already
   * hold exactly the filtered file set, and a temp dir must not pick up an unrelated enclosing repository.
   */
  git?: boolean;
}

/**
 * The package's files as the judge sees them, as POSIX paths relative to `dir` in walk order: everything
 * under `dir` except SKIP_DIRS and, inside a git work tree, git-ignored files (editor folders, caches,
 * build output, .env). Untracked files that are not ignored count, so uncommitted edits change the
 * version. The same set is hashed (packageVersion) and copied into snapshots, which the judge uploads.
 */
export function packageFiles(dir: string, opts: FileSetOptions = {}): string[] {
  const root = resolve(dir);
  const all = walk(root).map((f) => relative(root, f).split(sep).join("/"));
  const visible = opts.git === false ? null : gitVisibleFiles(root);
  return visible ? all.filter((f) => visible.has(f)) : all;
}

/** sha256 over `path NUL content NUL` for each file, in order; 12 hex chars. */
function hashFiles(root: string, files: readonly string[]): string {
  const h = createHash("sha256");
  for (const rel of files) {
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(join(root, ...rel.split("/"))));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

/**
 * Content hash of the package: the "problem version" recorded in reports. Covers packageFiles() except
 * the top-level calibration.yaml (so writing a calibration cannot make it stale).
 */
export function packageVersion(dir: string, opts: FileSetOptions = {}): string {
  const root = resolve(dir);
  return hashFiles(
    root,
    packageFiles(root, opts).filter((f) => f !== CALIBRATION_FILE),
  );
}

/** Checker SDK files uploaded to the tester (the pipeline skips *.test.ts). */
function sdkFiles(dir: string): string[] {
  const root = resolve(dir);
  return walk(root)
    .map((f) => relative(root, f).split(sep).join("/"))
    .filter((f) => !f.endsWith(".test.ts"));
}

/** Content hash of the checker SDK as uploaded, recorded in reports (JUDGE_SPEC §10). */
export function sdkVersion(dir: string): string {
  return hashFiles(resolve(dir), sdkFiles(dir));
}

export function loadPackage(pkgDir: string, opts: FileSetOptions = {}): ProblemPackage {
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
    version: packageVersion(dir, opts),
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
  // Outside a repository `git apply` works like patch(1) relative to cwd and refuses paths that leave it
  // (`..`, absolute) or go through a symlink. GIT_CEILING_DIRECTORIES stops it from discovering an
  // enclosing repository, where paths would resolve against that repository's root (and paths outside
  // cwd would be skipped silently) instead.
  // core.autocrlf=false: with Git for Windows' system default (true) every patched file would be
  // rewritten with CRLF line endings, so the judged code would differ from the package's bytes.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(tmp) };
  delete env["GIT_DIR"];
  delete env["GIT_WORK_TREE"];
  const r = spawnSync("git", ["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", ref.patch], {
    cwd: tmp,
    encoding: "utf8",
    env,
  });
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

export interface LintOptions {
  /**
   * The runner class the package is being validated or judged on. Detection proof (the "exercised" set)
   * only counts flawed references that can run there, and calibration is checked for it.
   */
  runnerClass?: string;
}

const KNOWN_RUNNERS: ReadonlySet<string> = new Set(RUNNER_CLASSES);

/** Whether a reference is meaningful on (and so judged by) the given runner class. */
export function runsOn(ref: Reference, runnerClass: string): boolean {
  return !ref.expected.runners || ref.expected.runners.includes(runnerClass);
}

/** Static package checks that need no sandbox (PROBLEM_PACKAGE_SPEC §6, rules 1–2 and 6). */
export async function lintPackage(pkg: ProblemPackage, opts: LintOptions = {}): Promise<LintResult> {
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
    for (const r of meta.runners ?? [])
      if (!KNOWN_RUNNERS.has(r))
        errors.push(`${rel}: unknown runner class "${r}" in runners (known: ${RUNNER_CLASSES.join(", ")})`);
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
    const v = r.expected.verdict;
    if (v === "ACCEPTED") errors.push(`${r.name}: a flawed reference cannot expect ACCEPTED`);
    // A judge error proves nothing about the flaw: it is the judge failing, not the check detecting.
    if (v === "JUDGE_ERROR") errors.push(`${r.name}: a flawed reference cannot expect JUDGE_ERROR`);
    if (GATE_VERDICTS.has(v)) {
      if (!r.expected.detail)
        errors.push(
          `${r.name}: gate verdict ${v} needs \`detail\` (text the gate's message must contain), ` +
            `or any ${v} would validate`,
        );
      if (r.expected.failing.length > 0)
        errors.push(`${r.name}: gate verdict ${v} runs no checks, so \`failing\` must be empty`);
    }
    for (const runner of r.expected.runners ?? [])
      if (!KNOWN_RUNNERS.has(runner))
        errors.push(
          `${r.name}: unknown runner class "${runner}" in expected.yaml runners (known: ${RUNNER_CLASSES.join(", ")})`,
        );
    for (const id of r.expected.failing)
      if (!ids.has(id)) errors.push(`${r.name}: expected failing check ${id} does not exist`);
  }

  // A blocking security/reliability check that no flawed reference trips has never been shown to detect
  // anything: it might pass vacuously. Only references that actually run here count as proof.
  const runnable = flawed.filter((r) =>
    opts.runnerClass
      ? runsOn(r, opts.runnerClass)
      : !r.expected.runners || r.expected.runners.some((x) => KNOWN_RUNNERS.has(x)),
  );
  const exercised = new Set(runnable.flatMap((r) => r.expected.failing));
  const unproven = checks.filter(
    (c) => c.blocking && (c.stage === "security" || c.stage === "reliability") && !exercised.has(c.id),
  );
  if (unproven.length > 0) {
    warnings.push(
      `checks no flawed reference trips${opts.runnerClass ? ` on ${opts.runnerClass}` : ""} ` +
        `(detection unproven): ${unproven.map((c) => c.id).join(", ")}`,
    );
  }

  // Performance SLOs are relative to a calibration (JUDGE_SPEC §7.4). Without one the checks skip.
  // (validate turns a missing or stale calibration for its runner class into an error.)
  const perf = checks.filter((c) => c.stage === "performance").map((c) => c.id);
  if (perf.length > 0 && !pkg.calibration)
    warnings.push(`no ${CALIBRATION_FILE}: performance checks skip until \`epiq problem calibrate\` runs`);
  for (const [runnerClass, entries] of Object.entries(pkg.calibration ?? {})) {
    if (!KNOWN_RUNNERS.has(runnerClass))
      warnings.push(`${CALIBRATION_FILE}: ${runnerClass} is not a known runner class`);
    for (const id of Object.keys(entries))
      if (!ids.has(id))
        warnings.push(`${CALIBRATION_FILE}: ${runnerClass}/${id} is not a check in this package`);
  }
  const classes = new Set([
    ...Object.keys(pkg.calibration ?? {}).filter((x) => KNOWN_RUNNERS.has(x)),
    ...(opts.runnerClass && pkg.calibration ? [opts.runnerClass] : []),
  ]);
  for (const runnerClass of classes) {
    const status = calibrationStatus(perf, pkg.calibration, runnerClass, pkg.version);
    warnings.push(...status.messages);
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

function copyFiles(fromDir: string, toDir: string, files: readonly string[]): void {
  for (const rel of files) {
    const dst = join(toDir, ...rel.split("/"));
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(fromDir, ...rel.split("/")), dst);
  }
}

export interface Snapshot {
  /** Copy of the package: exactly packageFiles(), so it hashes to the same version. */
  pkgDir: string;
  /** Copy of the checker SDK as uploaded (no *.test.ts). */
  sdkDir: string;
  cleanup: () => void;
}

/**
 * Copy the package and the checker SDK to a temp dir so a run (or a long validation) judges one
 * consistent version of both, even if files are edited meanwhile. Load the copy with `{ git: false }`.
 */
export function snapshot(pkgDir: string, sdkDir: string): Snapshot {
  const tmp = mkdtempSync(join(tmpdir(), "epiq-snap-"));
  try {
    const pkg = join(tmp, "package");
    const sdk = join(tmp, "sdk");
    mkdirSync(pkg);
    mkdirSync(sdk);
    copyFiles(resolve(pkgDir), pkg, packageFiles(pkgDir));
    copyFiles(resolve(sdkDir), sdk, sdkFiles(sdkDir));
    return { pkgDir: pkg, sdkDir: sdk, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}
