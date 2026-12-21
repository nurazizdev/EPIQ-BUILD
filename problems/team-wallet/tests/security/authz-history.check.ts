import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";
import { oversizedNote, refusedNote, unansweredNote } from "../lib/outcome.ts";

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

      const txId = String(own.json.items[0]?.id ?? "");

      const attack = await ctx.get(`/wallets/${w.id}/transactions`, { token: eve.token });
      // Judged by the data in the answer: the deposit's amount or id is proof the history leaked.
      const leaked = attack.text.includes("31.41") || (txId.length >= 4 && attack.text.includes(txId));
      const ok2xx = attack.status >= 200 && attack.status < 300;
      if (leaked && ok2xx) return ctx.fail(`a stranger read the wallet's history: HTTP ${attack.status}`);
      if (leaked) return ctx.fail(`the error response (HTTP ${attack.status}) leaks transaction data`);
      // Nothing leaked. Only a missing answer leaves the outcome unknown (a slower answer might have).
      // Padding the answer past the size limit must not hide the data behind it.
      if (attack.oversized) return ctx.inconclusive(oversizedNote("a stranger's history request"));
      if (attack.status === 0)
        return ctx.inconclusive(unansweredNote("a stranger's history request", attack));
      if (attack.status !== 403 && attack.status !== 404)
        return ctx.pass(refusedNote("a stranger's history request", attack.status, "404 or 403"));
    },
  },
} satisfies CheckModule;
