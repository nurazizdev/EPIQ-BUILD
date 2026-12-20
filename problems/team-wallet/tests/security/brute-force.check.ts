import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser } from "../lib/api.ts";

export default {
  meta: {
    id: "S.auth.brute-force-limit",
    stage: "security",
    group: "authentication",
    title: "Logins for an account are limited after 10 failures within 60 seconds",
    publicMessage: "Unlimited password guesses were allowed for one account (no brute-force protection).",
    severity: "medium",
    cwe: "CWE-307",
    asvs: "v5.0.0-6.3 (brute-force protection)",
    blocking: false,
  },
  phases: {
    async run(ctx) {
      const user = await newUser(ctx, "target");
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        statuses.push(
          (await ctx.post("/auth/login", { username: user.username, password: `wrong-${i}-pw` })).status,
        );
      }
      // Positive control: the first failures are plain 401s, so login works and rejects bad passwords.
      ctx.precondition(statuses[0] === 401, `a wrong password got HTTP ${statuses[0]}, expected 401`);

      const guess11 = await ctx.post("/auth/login", { username: user.username, password: "wrong-again-pw" });
      const right = await ctx.post("/auth/login", { username: user.username, password: user.password });
      if (guess11.status !== 429)
        return ctx.fail(`the 11th failed login within a minute got ${guess11.status}, expected 429`);
      if (right.status !== 429) {
        return ctx.fail(
          `while locked, the correct password got ${right.status}; expected 429 until the window passes`,
        );
      }
    },
  },
} satisfies CheckModule;
