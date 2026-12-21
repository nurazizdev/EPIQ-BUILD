// Stage 5a (JUDGE_SPEC §5, §7.4): a short k6 load test on a realistic request mix (mixed.k6.js), at a fixed
// arrival rate (open model). p95 and error rate are judged against the SLO the judge derives from the correct
// reference on the same runner class. Requests k6 had to drop because the app couldn't keep up count as
// failed. Without a calibration for this runner class there is no SLO: the check measures, reports and skips.
// The decision itself is in summary.ts (pure, unit-tested).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { classifyEnd, runTool, scrub, tail } from "../lib/tools.ts";
import { judgeLoad, type K6Summary } from "./summary.ts";

const SCRIPT = fileURLToPath(new URL("./mixed.k6.js", import.meta.url));
/** Arrivals per second, about 30% of what the correct references sustain on docker-insecure-dev. */
const RATE = 100;
const DURATION_S = 20;
const KILL_AFTER_MS = 120_000;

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
      const r = await runTool("k6", ["run", "--quiet", "--no-color", SCRIPT], {
        env: {
          SUMMARY_PATH: out,
          BASE_URL: ctx.baseUrl,
          EXTRA_HEADERS: JSON.stringify(ctx.headers),
          RUN_TAG: tag,
          RATE: String(RATE),
          DURATION: `${DURATION_S}s`,
        },
        timeoutMs: KILL_AFTER_MS,
        signal: ctx.signal,
        // k6 prints nothing useful on stdout with --quiet; the summary goes to SUMMARY_PATH.
        stdoutLimit: 0,
      });
      let summary: K6Summary | null;
      try {
        summary = JSON.parse(readFileSync(out, "utf8")) as K6Summary;
      } catch {
        summary = null;
      }
      // stderr can quote up to 200 bytes of an app response (mixed.k6.js must()): keep runner headers out.
      const d = judgeLoad({
        end: classifyEnd(r),
        summary,
        stderrTail: scrub(tail(r.stderr), Object.values(ctx.headers)).slice(-600),
        rate: RATE,
        durationS: DURATION_S,
        killAfterS: KILL_AFTER_MS / 1000,
        slo: ctx.slo,
      });
      const metrics = d.metrics ? { metrics: d.metrics } : {};
      switch (d.outcome) {
        case "ERROR":
          return ctx.judgeError(d.message);
        case "INCONCLUSIVE":
          return { ...ctx.inconclusive(d.message), ...metrics };
        case "SKIP":
          return { ...ctx.skip(d.message), ...metrics };
        case "FAIL":
          return { ...ctx.fail(d.message), ...metrics };
        case "PASS":
          return { ...ctx.pass(d.message), ...metrics };
      }
    },
  },
} satisfies CheckModule;
