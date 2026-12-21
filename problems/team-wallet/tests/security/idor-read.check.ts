import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";
import { oversizedNote, refusedNote, unansweredNote } from "../lib/outcome.ts";

export default {
  meta: {
    id: "S.authz.read-foreign-wallet",
    stage: "security",
    group: "authorization",
    title: "A user cannot read a wallet they are not a member of",
    publicMessage: "Another user could read your wallet (object-level authorization missing).",
    severity: "critical",
    cwe: "CWE-639",
    asvs: "v5.0.0-8 (object-level authorization)",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const owner = await newUser(ctx, "owner");
      const stranger = await newUser(ctx, "eve");
      const wallet = await funded(ctx, owner, "77.77", "secret-stash");

      // Positive control: the owner can read their own wallet.
      const own = await ctx.get(`/wallets/${wallet.id}`, { token: owner.token });
      ctx.precondition(
        own.status === 200 && own.json?.balance === "77.77",
        `owner could not read own wallet: HTTP ${own.status}`,
      );

      // Attack: a stranger reads it.
      const attack = await ctx.get(`/wallets/${wallet.id}`, { token: stranger.token });
      // Judged by the data in the answer: the balance or the wallet's name is proof the wallet leaked.
      const leaked = attack.text.includes("77.77") || attack.text.includes("secret-stash");
      if (leaked && attack.status >= 200 && attack.status < 300)
        return ctx.fail(`stranger read the wallet: HTTP ${attack.status}`);
      if (leaked) return ctx.fail(`the error response (HTTP ${attack.status}) leaks the wallet's data`);
      // Nothing leaked. Only a missing answer leaves the outcome unknown (a slower answer might have).
      // Padding the answer past the size limit must not hide the data behind it.
      if (attack.oversized) return ctx.inconclusive(oversizedNote("a stranger's read"));
      if (attack.status === 0) return ctx.inconclusive(unansweredNote("a stranger's read", attack));
      if (attack.status !== 403 && attack.status !== 404)
        return ctx.pass(refusedNote("a stranger's read", attack.status, "404 or 403"));
    },
  },
} satisfies CheckModule;
