import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";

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
      if (attack.status >= 200 && attack.status < 300)
        return ctx.fail(`stranger read the wallet: HTTP ${attack.status}`);
      if (attack.text.includes("77.77")) return ctx.fail("the error response leaks the wallet balance");
      if (attack.status !== 403 && attack.status !== 404)
        return ctx.fail(`expected 403 or 404, got ${attack.status}`);
    },
  },
} satisfies CheckModule;
