// Stage 5a (JUDGE_SPEC §5, §7.4): a short k6 load test on a realistic request mix (mixed.k6.js), at a fixed
// arrival rate (open model). p95 and error rate are judged against the SLO the judge derives from the correct
// reference on the same runner class. Requests k6 had to drop because the app couldn't keep up count as
// failed. Without a calibration for this runner class there is no SLO: the check measures, reports and skips.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";

const SCRIPT = fileURLToPath(new URL("./mixed.k6.js", import.meta.url));
/** Arrivals per second, about 30% of what the correct references sustain on docker-insecure-dev. */
const RATE = 100;
const DURATION_S = 20;

function runK6(args: string[], env: Record<string, string>, timeoutMs: number) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const p = spawn("k6", args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: String(e) });
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

// Sub-metrics restricted to the load scenario (mixed.k6.js declares thresholds on them so k6 computes
// them): setup() requests (registrations with password hashing) are not part of the measured load.
// p95 over non-login requests (see mixed.k6.js: hash cost is a security choice). Logins are reported apart.
const DURATION = "http_req_duration{scenario:load,kind:api}";
const LOGIN_DURATION = "http_req_duration{scenario:load,kind:auth}";
const FAILED = "http_req_failed{scenario:load}";
const REQS = "http_reqs{scenario:load}";
const DROPPED = "dropped_iterations"; // absent when nothing was dropped
type K6Values = { "p(95)"?: number; med?: number; count?: number; rate?: number };
interface K6Summary {
  metrics: Record<string, { values?: K6Values } | undefined>;
}

export default {
  meta: {
    id: "P.load.mixed",
    stage: "performance",
    group: "load",
    title: "At 100 requests per second, p95 latency and error rate stay within the SLO",
    publicMessage:
      "At 100 requests per second your app was too slow, returned errors or couldn't keep up (p95 latency or error rate over the SLO).",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const out = `/work/out/k6-${Date.now().toString(36)}.json`;
      const tag = `${Date.now().toString(36)}${ctx.seed % 1000}`;
      const r = await runK6(
        ["run", "--quiet", "--no-color", SCRIPT],
        {
          SUMMARY_PATH: out,
          BASE_URL: ctx.baseUrl,
          EXTRA_HEADERS: JSON.stringify(ctx.headers),
          RUN_TAG: tag,
          RATE: String(RATE),
          DURATION: `${DURATION_S}s`,
        },
        120_000,
      );
      if (r.code === null) return ctx.judgeError(`k6 could not be started in the tester: ${r.stderr}`);
      let summary: K6Summary;
      try {
        summary = JSON.parse(readFileSync(out, "utf8")) as K6Summary;
      } catch {
        // k6 aborts in setup() when the app cannot register users or fund wallets: functional checks
        // already cover that, but there is no load result to judge.
        return ctx.fail(
          `the load test could not run (k6 exit ${r.code}): ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`,
        );
      }
      const v = (name: string) => summary.metrics[name]?.values;
      const duration = v(DURATION);
      const failed = v(FAILED);
      const reqs = v(REQS);
      if (!duration || !failed || !reqs)
        return ctx.judgeError("k6 summary lacks the scenario sub-metrics (package bug)");
      const requests = reqs.count ?? 0;
      const dropped = v(DROPPED)?.count ?? 0;
      const failedRequests = (failed.rate ?? 0) * requests;
      const metrics = {
        p95Ms: Math.round((duration["p(95)"] ?? 0) * 10) / 10,
        medianMs: Math.round((duration.med ?? 0) * 10) / 10,
        loginP95Ms: Math.round((v(LOGIN_DURATION)?.["p(95)"] ?? 0) * 10) / 10,
        // A request the app never got to (dropped arrival) is as failed as a 5xx.
        errorRate:
          requests + dropped > 0
            ? Math.round(((failedRequests + dropped) / (requests + dropped)) * 10_000) / 10_000
            : 1,
        requests,
        dropped,
        rps: Math.round((reqs.rate ?? 0) * 10) / 10,
      };
      const seen =
        `p95 ${metrics.p95Ms} ms (logins apart: ${metrics.loginP95Ms} ms), error rate ` +
        `${(metrics.errorRate * 100).toFixed(2)}%, ${requests} requests` +
        (dropped > 0 ? `, ${dropped} more dropped because the app couldn't keep up` : "");
      if (requests === 0) return { ...ctx.fail(`no request completed (${seen})`), metrics };
      const slo = ctx.slo;
      if (!slo)
        return { ...ctx.skip(`no performance calibration for this runner class; measured ${seen}`), metrics };
      if (metrics.errorRate > slo.maxErrorRate) {
        return {
          ...ctx.fail(
            `error rate ${(metrics.errorRate * 100).toFixed(2)}% is over the ${(slo.maxErrorRate * 100).toFixed(2)}% limit (${seen})`,
          ),
          metrics,
        };
      }
      if (metrics.p95Ms > slo.p95Ms) {
        // sloRatio drives partial points: full at the SLO, none at 2× (JUDGE_SPEC §7.3).
        const sloRatio = Math.round((metrics.p95Ms / slo.p95Ms) * 1000) / 1000;
        return {
          ...ctx.fail(`p95 ${metrics.p95Ms} ms is over the ${slo.p95Ms} ms SLO (${slo.basis}); ${seen}`),
          metrics: { ...metrics, sloRatio },
        };
      }
      return { ...ctx.pass(`${seen}; SLO p95 ≤ ${slo.p95Ms} ms (${slo.basis})`), metrics };
    },
  },
} satisfies CheckModule;
