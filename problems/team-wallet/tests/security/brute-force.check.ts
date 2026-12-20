import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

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
      // The guessing works if the app still evaluates passwords: a 401 says "wrong password" (so the 11th
      // guess was checked), a 200 hands out a token. Any other refusal stops the attacker.
      if (guess11.status === 401)
        return ctx.fail("the 11th failed login within a minute was still checked (401), expected 429");
      if (right.status >= 200 && right.status < 300) {
        return ctx.fail(
          `while the account should be locked, the correct password logged in (HTTP ${right.status}); expected 429 until the window passes`,
        );
      }
      if (guess11.status === 0) return ctx.inconclusive(unansweredNote("the 11th failed login", guess11));
      if (right.status === 0)
        return ctx.inconclusive(unansweredNote("the correct password while locked", right));
      const notes = [
        ...(guess11.status !== 429 ? [refusedNote("the 11th failed login", guess11.status, "429")] : []),
        ...(right.status !== 429
          ? [refusedNote("the correct password while locked", right.status, "429")]
          : []),
      ];
      if (notes.length > 0) return ctx.pass(notes.join("; "));
    },
  },
} satisfies CheckModule;
