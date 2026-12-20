import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";

export default {
  meta: {
    id: "S.authz.read-foreign-history",
    stage: "security",
    group: "authorization",
    title: "A user cannot read the transaction history of a wallet they are not a member of",
    publicMessage: "Another user could read your transaction history (object-level authorization missing).",
    severity: "high",
    cwe: "CWE-639",
    asvs: "v5.0.0-8 (object-level authorization)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const owner = await newUser(ctx, "owner");
      const eve = await newUser(ctx, "eve");
      const w = await funded(ctx, owner, "31.41", "private");

      const own = await ctx.get(`/wallets/${w.id}/transactions`, { token: owner.token });
      ctx.precondition(
        own.status === 200 && Array.isArray(own.json?.items) && own.json.items.length === 1,
        `the owner could not read their own history: HTTP ${own.status}`,
      );

      const attack = await ctx.get(`/wallets/${w.id}/transactions`, { token: eve.token });
      if (attack.status >= 200 && attack.status < 300) {
        return ctx.fail(`a stranger read the wallet's history: HTTP ${attack.status}`);
      }
      if (attack.text.includes("31.41")) return ctx.fail("the error response leaks transaction data");
      if (attack.status !== 403 && attack.status !== 404)
        return ctx.fail(`expected 403 or 404, got ${attack.status}`);
    },
  },
} satisfies CheckModule;
