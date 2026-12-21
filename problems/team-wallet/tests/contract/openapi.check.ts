// Stage 3a (JUDGE_SPEC §5): property-based fuzzing generated from contract/openapi.yaml with Schemathesis.
// Every response must have a documented status code, the documented content type and a body matching the
// schema, and no input may cause a 5xx.
//
// Fuzzing is time-boxed (Schemathesis only fuzzes deeply in its time-budget mode; a single pass sends a few
// hundred requests and misses real bugs). Generation is deterministic, so every submission gets the same
// request sequence, but a faster app gets through more of it. Every failure is real and comes with a curl
// to reproduce it; a pass is strong evidence, not proof.
//
// contract/schemathesis_hooks.py (public, so contestants can run it too) gives each request a fresh
// Idempotency-Key and swaps about half of the generated wallet ids for real wallets, so success responses
// get checked too.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser, newWallet } from "../lib/api.ts";
import { classifyEnd, runTool, scrub, tail } from "../lib/tools.ts";
import { judgeContract, type SchemathesisReport } from "./report.ts";

const CONTRACT = fileURLToPath(new URL("../../contract/openapi.yaml", import.meta.url));
const HOOKS = fileURLToPath(new URL("../../contract/schemathesis_hooks.py", import.meta.url));
const SEED = 20261219;
const CHECKS =
  "not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance";
// The harness allows 120 s per phase. Setup takes about 1 s, and Schemathesis stops itself at MAX_TIME_S.
// On docker-insecure-dev, 30 s is about 2,500 to 3,000 requests.
const MAX_TIME_S = 30;
const KILL_AFTER_MS = 75_000;
/**
 * What Node's fetch sends, so fuzzing traffic looks like the functional and security checks' traffic
 * (finding C2). Schemathesis would otherwise announce itself as "schemathesis/<version>".
 */
const USER_AGENT = "node";

/** The failure headlines and curl reproductions from Schemathesis' console output, clipped for the report. */
function failureDetails(stdout: string, secrets: string[]): string[] {
  const keep =
    /^(_{3,} .+ _{3,}|\s*\d+\. Test Case ID|\s*- ST\d+|\s*(Received|Documented):|\[\d{3}\] |\s*curl )/;
  const lines = stdout
    .split("\n")
    .filter((l) => keep.test(l))
    .map((l) => {
      const s = scrub(l.trim(), secrets);
      return s.length > 300 ? `${s.slice(0, 300)}…` : s;
    });
  return lines.slice(0, 40);
}

export default {
  meta: {
    id: "C.contract.openapi",
    stage: "contract",
    group: "openapi",
    title: "Responses follow contract/openapi.yaml under generated and malformed input",
    publicMessage:
      "Some responses don't match contract/openapi.yaml: an undocumented status code, a body that doesn't match " +
      "the schema, the wrong content type, or a 5xx on unexpected input.",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const user = await newUser(ctx, "sx");
      const a = await funded(ctx, user, "1000.00", "sx-a");
      const b = await newWallet(ctx, user, "sx-b");
      const out = `/work/out/schemathesis-${Date.now().toString(36)}.json`;

      const headers = ["-H", `User-Agent: ${USER_AGENT}`, "-H", `Authorization: Bearer ${user.token}`];
      for (const [k, v] of Object.entries(ctx.headers)) headers.push("-H", `${k}: ${v}`);
      const started = Date.now();
      const r = await runTool(
        "schemathesis",
        [
          "run",
          CONTRACT,
          "-u",
          ctx.baseUrl,
          ...headers,
          "-c",
          CHECKS,
          "--phases",
          "examples,coverage,fuzzing",
          "-n",
          "40",
          "--seed",
          String(SEED),
          "--max-time",
          String(MAX_TIME_S),
          // One worker and deterministic generation: the same app gets the same failures on every run
          // (measured: 3 of 3 identical on a buggy reference; with 2 random workers the set varied).
          // Deterministic mode implies no example database.
          "-w",
          "1",
          "--generation-deterministic",
          "--request-timeout",
          "10",
          "--no-color",
          "--report",
          "json",
          "--report-json-path",
          out,
        ],
        {
          env: { SCHEMATHESIS_HOOKS: HOOKS, EPIQ_WALLETS: `${a.id},${b.id}` },
          timeoutMs: KILL_AFTER_MS,
          signal: ctx.signal,
          cwd: "/tmp",
        },
      );
      const durationS = Math.round((Date.now() - started) / 100) / 10;
      const secrets = [user.token, ...Object.values(ctx.headers)];

      let report: SchemathesisReport | null = null;
      try {
        report = JSON.parse(readFileSync(out, "utf8")) as SchemathesisReport;
      } catch {
        report = null;
      }
      const d = judgeContract({
        end: classifyEnd(r),
        report,
        stderrTail: scrub(tail(r.stderr, 6), secrets).slice(-600),
        durationS,
        maxTimeS: MAX_TIME_S,
        killAfterS: KILL_AFTER_MS / 1000,
      });
      const metrics = d.metrics ? { metrics: d.metrics } : {};
      switch (d.outcome) {
        case "ERROR":
          return ctx.judgeError(d.message);
        case "INCONCLUSIVE":
          return { ...ctx.inconclusive(d.message), ...metrics };
        case "FAIL":
          return {
            ...ctx.fail(
              d.message,
              d.details && {
                failures: d.details.failures,
                errors: d.details.errors.slice(0, 5),
                details: failureDetails(r.stdout, secrets),
              },
            ),
            ...metrics,
          };
        case "PASS":
          return { ...ctx.pass(d.message), ...metrics };
      }
    },
  },
} satisfies CheckModule;
