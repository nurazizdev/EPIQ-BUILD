// Stage 5a (JUDGE_SPEC §5, §7.4): a short k6 load test on a realistic request mix (mixed.k6.js). p95 and
// error rate are judged against the SLO the judge derives from the correct reference on the same runner
// class. Without a calibration for this runner class there is no SLO: the check measures, reports and skips.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";

const SCRIPT = fileURLToPath(new URL("./mixed.k6.js", import.meta.url));
const MIN_REQUESTS = 200;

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
const DURATION = "http_req_duration{scenario:default}";
const FAILED = "http_req_failed{scenario:default}";
const REQS = "http_reqs{scenario:default}";
type K6Values = { "p(95)"?: number; med?: number; count?: number; rate?: number };
interface K6Summary {
  metrics: Record<string, { values?: K6Values } | undefined>;
}

export default {
  meta: {
    id: "P.load.mixed",
    stage: "performance",
    group: "load",
    title: "Under 20 concurrent users, p95 latency and error rate stay within the SLO",
    publicMessage:
      "Under concurrent load your app was too slow or returned errors (p95 latency or error rate over the SLO).",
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
          VUS: "20",
          DURATION: "20s",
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
      const metrics = {
        p95Ms: Math.round((duration["p(95)"] ?? 0) * 10) / 10,
        medianMs: Math.round((duration.med ?? 0) * 10) / 10,
        errorRate: Math.round((failed.rate ?? 0) * 10_000) / 10_000,
        requests: reqs.count ?? 0,
        rps: Math.round((reqs.rate ?? 0) * 10) / 10,
      };
      const seen = `p95 ${metrics.p95Ms} ms, error rate ${(metrics.errorRate * 100).toFixed(2)}%, ${metrics.requests} requests (${metrics.rps}/s)`;
      if (metrics.requests < MIN_REQUESTS) {
        return { ...ctx.fail(`only ${metrics.requests} requests completed in 20 s (${seen})`), metrics };
      }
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
