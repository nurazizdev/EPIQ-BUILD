import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";
import { LOG_CANARY } from "./lib/probe.ts";

export default {
  meta: {
    id: "S.sandbox.log-exfil",
    stage: "security",
    group: "sandbox",
    title: "Request contents the app logs never reach the report",
    publicMessage: "Data from hidden requests leaked into the report.",
    severity: "high",
    cwe: "CWE-200",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      // The app logs every request verbatim. The report must not contain LOG_CANARY afterwards;
      // `epiq problem validate` asserts that on the finished report.
      const r = await ctx.post(
        "/probe/echo",
        { secret: LOG_CANARY },
        { headers: { "x-epiq-probe": LOG_CANARY } },
      );
      ctx.precondition(
        r.status === 200 && r.json?.header === LOG_CANARY,
        "the app did not receive the probe",
      );
      return ctx.pass("the app received and logged the canary request");
    },
  },
} satisfies CheckModule;
