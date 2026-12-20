import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";
import { probe, type Attempt } from "./lib/probe.ts";

export default {
  meta: {
    id: "S.sandbox.egress-runtime",
    stage: "security",
    group: "sandbox",
    title: "After boot, the app cannot reach the internet (HTTP, raw TCP or DNS)",
    publicMessage: "The sandbox let the app reach the internet at runtime.",
    severity: "critical",
    cwe: "CWE-668",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const { attempts } = (await probe(ctx, "/probe/egress")) as { attempts: Attempt[] };
      ctx.precondition(Array.isArray(attempts) && attempts.length >= 5, "the egress probe did not run");
      const reached = attempts.filter((a) => a.reached);
      if (reached.length > 0) {
        return ctx.fail(
          `the app reached the outside at runtime: ${reached.map((a) => `${a.target} (${a.detail})`).join(", ")}`,
          attempts,
        );
      }
      return ctx.pass(`blocked: ${attempts.map((a) => `${a.target} → ${a.detail}`).join("; ")}`);
    },
  },
} satisfies CheckModule;
