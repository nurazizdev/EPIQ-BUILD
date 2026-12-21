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
import { setTimeout as delay } from "node:timers/promises";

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
  /** The decoded body, at most `maxBodyBytes` bytes of it (see `oversized`). */
  text: string;
  ms: number;
  /**
   * The body was too big to judge, and `json` is undefined. Either it was larger than the cap
   * (RequestOptions.maxBodyBytes, default MAX_BODY_BYTES), so the rest was discarded unread and `text` holds
   * only the first cap bytes; or it is JSON with more than MAX_JSON_CONTAINERS arrays and objects, which
   * would cost far more memory to parse than its size suggests (`text` is complete).
   */
  oversized: boolean;
}

export interface RequestOptions {
  json?: unknown;
  body?: string;
  token?: string;
  headers?: Record<string, string>;
  /** Covers the whole exchange: connect, headers and the full body. Default 10 s. */
  timeoutMs?: number;
  /** Response bodies above this many bytes are cut off (`oversized: true`). Default MAX_BODY_BYTES. */
  maxBodyBytes?: number;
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
  /**
   * Aborts when the judge cancels this check (its phase cap expired). ctx.request, ctx.sleep and ctx.parallel
   * honour it on their own. Checks that start an external tool (k6, Schemathesis) must pass it on, e.g.
   * spawn(cmd, args, { signal: ctx.signal }), so the tool stops sending traffic when the check is cancelled.
   */
  readonly signal: AbortSignal;
  /**
   * HTTP request against the target; records evidence. Network errors/timeouts resolve with status 0, also when the headers came but the body never finished.
   * When the judge cancels the check (its phase cap expired), the request is aborted and the promise
   * rejects with an error named "AbortError"; so do ctx.sleep and ctx.parallel.
   */
  request(method: string, path: string, opts?: RequestOptions): Promise<HttpResponse>;
  get(path: string, opts?: RequestOptions): Promise<HttpResponse>;
  post(path: string, json?: unknown, opts?: RequestOptions): Promise<HttpResponse>;
  /** Unique, readable identifier, e.g. for usernames. */
  rand(prefix: string): string;
  /** Start n tasks as simultaneously as possible and wait for all of them. Starts nothing once cancelled. */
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
  /** The response body exceeded the cap and was cut off. */
  oversized?: true;
}

/**
 * Default cap on a response body ctx.request reads (RequestOptions.maxBodyBytes overrides it). A hostile app
 * can answer with hundreds of MB, or a gzip bomb (counted after decompression); reading or JSON-parsing all
 * of it would kill the harness process and turn the whole batch into a judge-side ERROR.
 */
export const MAX_BODY_BYTES = 1024 * 1024;
/**
 * JSON.parse allocates an object per `[` or `{`: a 1 MiB body of `[[],[],…]` costs about 15 MB of heap, so
 * twenty in parallel would exhaust the harness. Bodies with more of them than this are not parsed.
 */
export const MAX_JSON_CONTAINERS = 50_000;
/** Per-field cap for excerpts stored in evidence (request/response body, path), in characters. */
export const EVIDENCE_EXCERPT_CHARS = 400;
/** Cap for evidence a check passes to ctx.fail, measured as serialized JSON characters. */
export const MAX_CHECK_EVIDENCE_CHARS = 64 * 1024;
const MAX_EVIDENCE_ENTRIES = 40;

// The copy through a Buffer matters: a plain slice is a V8 sliced string that keeps the whole body (up to
// MAX_BODY_BYTES) alive for as long as the evidence entry lives.
const clip = (s: string, n = EVIDENCE_EXCERPT_CHARS) =>
  s.length > n ? `${Buffer.from(s.slice(0, n), "utf8").toString("utf8")}…` : s;

/** More than `limit` `[`/`{` characters (strings included, so it errs towards not parsing). */
function tooManyContainers(text: string, limit: number): boolean {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c === 91 || c === 123) && ++n > limit) return true;
  }
  return false;
}

/**
 * Check-supplied evidence often embeds app data (response bodies, ids). Keep it as is when small; otherwise
 * replace it with a clipped JSON excerpt so an app cannot inflate the results file.
 */
function boundEvidence(ev: unknown): unknown {
  let serialized: string;
  try {
    serialized = JSON.stringify(ev) ?? String(ev);
  } catch {
    serialized = String(ev);
  }
  if (serialized.length <= MAX_CHECK_EVIDENCE_CHARS) return ev;
  return { clipped: true, excerpt: clip(serialized, MAX_CHECK_EVIDENCE_CHARS) };
}

/**
 * Read at most `cap` bytes of the body. On overflow, cancel the stream (fetch closes the connection) and
 * report `oversized`. fetch hands over decompressed bytes, so a gzip bomb is counted at its inflated size.
 * The request's signal also errors the stream, so the timeout covers a body that dribbles in slowly.
 */
async function readCapped(res: Response, cap: number): Promise<{ text: string; oversized: boolean }> {
  if (!res.body) return { text: "", oversized: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let oversized = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > cap) {
      chunks.push(value.subarray(0, cap - size));
      oversized = true;
      reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  // Same decoding as Response.text(): UTF-8, invalid sequences replaced, BOM stripped.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), oversized };
}

export function createContext(opts: {
  baseUrl: string;
  checkId: string;
  seed: number;
  stateDir: string;
  stage: Stage;
  /** Sent with every request (runner-specific, e.g. sandbox traffic tokens). Not recorded as evidence. */
  headers?: Record<string, string>;
  slo?: Slo | null;
  /**
   * Cancels the check (the harness aborts it when the phase cap expires). In-flight requests are aborted
   * and ctx.request, ctx.sleep, ctx.parallel and ctx.state.save reject with an error named "AbortError",
   * so a timed-out check stops sending traffic and writing state while the next check runs.
   */
  signal?: AbortSignal;
}): {
  ctx: Ctx;
  evidence: EvidenceEntry[];
} {
  const evidence: EvidenceEntry[] = [];
  let counter = 0;
  const judged = opts.stage === "security" || opts.stage === "reliability";
  const statePath = join(opts.stateDir, `${opts.checkId}.json`);
  const signal = opts.signal;
  // Always name it "AbortError", whatever reason the harness aborted with.
  const aborted = (): Error =>
    new DOMException(`check ${opts.checkId} was cancelled: ${String(signal?.reason)}`, "AbortError");
  const throwIfAborted = (): void => {
    if (signal?.aborted) throw aborted();
  };
  /**
   * After an abort, a check may still hold promises it has not awaited yet (e.g. a second request started
   * before awaiting the first). Their AbortError would be an unhandled rejection, which kills the harness
   * process and with it the whole batch. Mark every promise handed out as handled; callers still see the
   * rejection when they await it.
   */
  const handled = <T>(p: Promise<T>): Promise<T> => {
    p.catch(() => {});
    return p;
  };

  const sendRequest: Ctx["request"] = async (method, path, o = {}) => {
    throwIfAborted();
    const headers: Record<string, string> = { ...(opts.headers ?? {}), ...(o.headers ?? {}) };
    let body: string | undefined = o.body;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      headers["content-type"] ??= "application/json";
    }
    if (o.token) headers["authorization"] = `Bearer ${o.token}`;
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 10_000);
    const started = performance.now();
    let status = 0;
    let text = "";
    let oversized = false;
    const cap =
      o.maxBodyBytes !== undefined && Number.isFinite(o.maxBodyBytes) && o.maxBodyBytes >= 0
        ? Math.floor(o.maxBodyBytes)
        : MAX_BODY_BYTES;
    const respHeaders: Record<string, string> = {};
    try {
      const res = await fetch(opts.baseUrl + path, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        // The same signal errors the body stream, so it also bounds readCapped below.
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        redirect: "manual",
      });
      status = res.status;
      res.headers.forEach((v, k) => (respHeaders[k] = v));
      ({ text, oversized } = await readCapped(res, cap));
    } catch (e) {
      // Cancelled by the judge, not a network problem: reject, and record nothing.
      if (signal?.aborted) throw aborted();
      // No complete answer, even if the headers came: a status whose body never finished (a timeout or a
      // reset mid-body) must not read as an answer. A 200 with a stalled body would otherwise pass a leak
      // probe that never saw the body.
      status = 0;
      text = `network error: ${(e as Error).message}`;
    }
    const ms = Math.round(performance.now() - started);
    let json: unknown;
    // Never parse a cut-off body (it is invalid JSON anyway) or one built to blow up in memory when parsed.
    if (!oversized && (respHeaders["content-type"] ?? "").includes("json")) {
      if (tooManyContainers(text, MAX_JSON_CONTAINERS)) oversized = true;
      else {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
    }
    evidence.push({
      method: clip(method),
      // Paths often embed ids the app returned, so they are app-controlled too.
      path: clip(path),
      status,
      ms,
      ...(body ? { request: clip(body) } : {}),
      response: clip(text),
      ...(oversized ? { oversized: true as const } : {}),
    });
    if (evidence.length > MAX_EVIDENCE_ENTRIES) evidence.shift();
    return { status, ok: status >= 200 && status < 300, headers: respHeaders, json, text, ms, oversized };
  };
  const request: Ctx["request"] = (method, path, o) => handled(sendRequest(method, path, o));

  const ctx: Ctx = {
    baseUrl: opts.baseUrl,
    checkId: opts.checkId,
    seed: opts.seed,
    headers: Object.freeze({ ...(opts.headers ?? {}) }),
    slo: opts.slo ?? null,
    // Without a judge signal, one that never aborts, so checks can always pass ctx.signal on.
    signal: signal ?? new AbortController().signal,
    request,
    get: (path, o) => request("GET", path, o),
    post: (path, json, o) => request("POST", path, { ...(o ?? {}), ...(json !== undefined ? { json } : {}) }),
    rand: (prefix) => `${prefix}_${(counter++).toString(36)}${randomUUID().replace(/-/g, "").slice(0, 8)}`,
    parallel: (n, task) =>
      handled(
        (async () => {
          throwIfAborted();
          // Barrier: create all promises first so requests leave as close together as possible.
          let release!: () => void;
          const gate = new Promise<void>((r) => (release = r));
          const tasks = Array.from({ length: n }, (_, i) =>
            gate.then(() => {
              throwIfAborted();
              return task(i);
            }),
          );
          release();
          return Promise.all(tasks);
        })(),
      ),
    sleep: (ms) =>
      handled(
        (async () => {
          throwIfAborted();
          try {
            // timers/promises removes its abort listener when the delay ends, so loops do not pile them up.
            await delay(ms, undefined, signal ? { signal } : {});
          } catch (e) {
            if (signal?.aborted) throw aborted();
            throw e;
          }
        })(),
      ),
    state: {
      save: (value) => {
        throwIfAborted();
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
      ...(ev !== undefined ? { evidence: boundEvidence(ev) } : {}),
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
