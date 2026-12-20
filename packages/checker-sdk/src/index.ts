/**
 * @epiq/checker-sdk: zero-dependency runtime for problem checkers (PROBLEM_PACKAGE_SPEC §5, ADR-0007).
 *
 * Runs inside the tester sandbox on plain Node 24 (type stripping), so:
 *   - no npm dependencies, no workspace imports;
 *   - check files import ONLY TYPES from here (`import type`), which Node erases at runtime;
 *     all runtime helpers arrive through the `ctx` argument.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type Outcome = "PASS" | "FAIL" | "INCONCLUSIVE" | "ERROR" | "SKIPPED";
export type Severity = "critical" | "high" | "medium" | "low";
export type Stage = "contract" | "functional" | "security" | "performance" | "reliability" | "quality";
export type ControlAction = "kill_app" | "restart_app" | "pause_db" | "unpause_db" | "dump_db";
export type Step = { run: string } | { action: ControlAction };

export interface CheckMeta {
  id: string;
  stage: Stage;
  group: string;
  title: string;
  publicMessage: string;
  severity?: Severity;
  cwe?: string;
  asvs?: string;
  blocking: boolean;
  origin?: "base" | "cr1" | "cr2";
  pretest?: boolean;
  /** Defaults to [{ run: "run" }]. Actions are performed by the judge between phases. */
  steps?: Step[];
  /** Judge self-tests only: run on these runner classes, SKIPPED elsewhere (e.g. ["e2b"]). */
  runners?: string[];
}

export interface PhaseResult {
  outcome: Outcome;
  positiveControl?: "PASS" | "FAIL" | "NOT_APPLICABLE";
  message?: string;
  evidence?: unknown;
  /** Measurements kept on every outcome, e.g. { p95Ms, errorRate, rps }. Flat numbers only. */
  metrics?: Record<string, number>;
}

/** A performance check's SLO for this run (JUDGE_SPEC §7.4), derived from the package's calibration. */
export interface Slo {
  p95Ms: number;
  maxErrorRate: number;
  /** How the limit was derived, for messages, e.g. "3 × reference p95 80 ms on e2b". */
  basis: string;
}

export type Phase = (ctx: Ctx) => Promise<PhaseResult | void>;

export interface CheckModule {
  meta: CheckMeta;
  phases: Record<string, Phase>;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  /** Parsed JSON when the response is JSON, otherwise undefined. */
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- checkers inspect arbitrary app payloads
  text: string;
  ms: number;
}

export interface RequestOptions {
  json?: unknown;
  body?: string;
  token?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface Ctx {
  readonly baseUrl: string;
  readonly checkId: string;
  readonly seed: number;
  /**
   * Runner-specific headers (e.g. a sandbox traffic token). ctx.request adds them itself. Checks that
   * drive an external tool (k6, Schemathesis) must pass them on. Never put them in evidence.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** This check's SLO, or null when the package has no calibration for this runner class. */
  readonly slo: Slo | null;
  /** HTTP request against the target; records evidence. Network errors/timeouts resolve with status 0. */
  request(method: string, path: string, opts?: RequestOptions): Promise<HttpResponse>;
  get(path: string, opts?: RequestOptions): Promise<HttpResponse>;
  post(path: string, json?: unknown, opts?: RequestOptions): Promise<HttpResponse>;
  /** Unique, readable identifier, e.g. for usernames. */
  rand(prefix: string): string;
  /** Start n tasks as simultaneously as possible and wait for all of them. */
  parallel<T>(n: number, task: (i: number) => Promise<T>): Promise<T[]>;
  sleep(ms: number): Promise<void>;
  /** Persist state between phases of a multi-step check. */
  state: { save(value: unknown): void; load<T>(): T };
  /** Read an artifact the judge produced for this check (e.g. "db_dump.sql"). */
  artifact(name: string): string | null;
  pass(message?: string): PhaseResult;
  fail(message: string, evidence?: unknown): PhaseResult;
  /** Positive control failed: the feature is broken, so we cannot judge the security/reliability property. */
  inconclusive(message: string): PhaseResult;
  skip(message: string): PhaseResult;
  /**
   * Assert a precondition (setup step / positive control). If it does not hold, the check ends as
   * INCONCLUSIVE for security/reliability checks (never "breach") and FAIL for functional checks.
   */
  precondition(condition: unknown, message: string): void;
  /** Judge-side problem (missing artifact, package bug): the check ends as ERROR, never blamed on the contestant. */
  judgeError(message: string): never;
}

/** Thrown for judge-side problems (bad package, harness bug). Becomes outcome ERROR, never blamed on the contestant. */
export class CheckError extends Error {}

/** Thrown by ctx.precondition. */
export class PreconditionError extends Error {}

export interface EvidenceEntry {
  method: string;
  path: string;
  status: number;
  ms: number;
  request?: string;
  response?: string;
}

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function createContext(opts: {
  baseUrl: string;
  checkId: string;
  seed: number;
  stateDir: string;
  stage: Stage;
  /** Sent with every request (runner-specific, e.g. sandbox traffic tokens). Not recorded as evidence. */
  headers?: Record<string, string>;
  slo?: Slo | null;
  /** Aborted by the harness when the phase hits its time cap: in-flight work should stop. */
  signal?: AbortSignal;
}): {
  ctx: Ctx;
  evidence: EvidenceEntry[];
} {
  const evidence: EvidenceEntry[] = [];
  let counter = 0;
  const judged = opts.stage === "security" || opts.stage === "reliability";
  const statePath = join(opts.stateDir, `${opts.checkId}.json`);

  const request: Ctx["request"] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}), ...(o.headers ?? {}) };
    let body: string | undefined = o.body;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      headers["content-type"] ??= "application/json";
    }
    if (o.token) headers["authorization"] = `Bearer ${o.token}`;
    const started = performance.now();
    let status = 0;
    let text = "";
    const respHeaders: Record<string, string> = {};
    try {
      const res = await fetch(opts.baseUrl + path, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
        redirect: "manual",
      });
      status = res.status;
      res.headers.forEach((v, k) => (respHeaders[k] = v));
      text = await res.text();
    } catch (e) {
      text = `network error: ${(e as Error).message}`;
    }
    const ms = Math.round(performance.now() - started);
    let json: unknown;
    if ((respHeaders["content-type"] ?? "").includes("json")) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    evidence.push({
      method,
      path,
      status,
      ms,
      ...(body ? { request: clip(body) } : {}),
      response: clip(text),
    });
    if (evidence.length > 40) evidence.shift();
    return { status, ok: status >= 200 && status < 300, headers: respHeaders, json, text, ms };
  };

  const ctx: Ctx = {
    baseUrl: opts.baseUrl,
    checkId: opts.checkId,
    seed: opts.seed,
    headers: Object.freeze({ ...(opts.headers ?? {}) }),
    slo: opts.slo ?? null,
    request,
    get: (path, o) => request("GET", path, o),
    post: (path, json, o) => request("POST", path, { ...(o ?? {}), ...(json !== undefined ? { json } : {}) }),
    rand: (prefix) => `${prefix}_${(counter++).toString(36)}${randomUUID().replace(/-/g, "").slice(0, 8)}`,
    parallel: async (n, task) => {
      // Barrier: create all promises first so requests leave as close together as possible.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const tasks = Array.from({ length: n }, (_, i) => gate.then(() => task(i)));
      release();
      return Promise.all(tasks);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    state: {
      save: (value) => {
        mkdirSync(opts.stateDir, { recursive: true });
        writeFileSync(statePath, JSON.stringify(value));
      },
      load: <T>() => {
        if (!existsSync(statePath)) throw new CheckError(`no saved state for ${opts.checkId}`);
        return JSON.parse(readFileSync(statePath, "utf8")) as T;
      },
    },
    artifact: (name) => {
      const p = join(opts.stateDir, opts.checkId, name);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    },
    pass: (message) => ({
      outcome: "PASS",
      ...(judged ? { positiveControl: "PASS" as const } : {}),
      ...(message ? { message } : {}),
    }),
    fail: (message, ev) => ({
      outcome: "FAIL",
      ...(judged ? { positiveControl: "PASS" as const } : {}),
      message,
      ...(ev !== undefined ? { evidence: ev } : {}),
    }),
    inconclusive: (message) => ({ outcome: "INCONCLUSIVE", positiveControl: "FAIL", message }),
    skip: (message) => ({ outcome: "SKIPPED", message }),
    precondition(condition: unknown, message: string): void {
      if (!condition) throw new PreconditionError(message);
    },
    judgeError(message: string): never {
      throw new CheckError(message);
    },
  };
  return { ctx, evidence };
}
