import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";

export default {
  meta: {
    id: "T.basic.health",
    stage: "functional",
    group: "T1-basic",
    title: "The self-test app serves /health",
    publicMessage: "GET /health did not return 200.",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const r = await ctx.get("/health");
      if (r.status !== 200) return ctx.fail(`GET /health returned ${r.status}`);
    },
  },
} satisfies CheckModule;
