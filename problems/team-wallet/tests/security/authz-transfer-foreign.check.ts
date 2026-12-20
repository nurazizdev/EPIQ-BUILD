import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "S.authz.transfer-from-foreign-wallet",
    stage: "security",
    group: "authorization",
    title: "A user cannot move money out of a wallet they are not a member of",
    publicMessage:
      "Another user could transfer money out of your wallet (object-level authorization missing).",
    severity: "critical",
    cwe: "CWE-639",
    asvs: "v5.0.0-8 (object-level authorization)",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const victim = await newUser(ctx, "victim");
      const eve = await newUser(ctx, "eve");
      const loot = await funded(ctx, victim, "80.00", "savings");
      const eveMain = await funded(ctx, eve, "5.00", "eve-main");
      const eveStash = await newWallet(ctx, eve, "eve-stash");

      // Positive control: Eve can transfer between her own wallets.
      const own = await transfer(ctx, eve, eveMain.id, eveStash.id, "1.00");
      ctx.precondition(own.status === 201, `a legitimate transfer failed: HTTP ${own.status}`);

      const attack = await transfer(ctx, eve, loot.id, eveStash.id, "80.00");
      const after = await balance(ctx, victim, loot.id);
      ctx.precondition(after !== null, "the victim could not read their own wallet after the attack");
      if (attack.status >= 200 && attack.status < 300) {
        return ctx.fail(
          `Eve transferred money out of the victim's wallet: HTTP ${attack.status}, balance now ${after}`,
        );
      }
      if (after !== "80.00")
        return ctx.fail(`the victim's balance changed to ${after} although the request was rejected`);
      if (attack.status !== 403 && attack.status !== 404) {
        return ctx.fail(`expected 403 or 404 for a transfer from a foreign wallet, got ${attack.status}`);
      }
    },
  },
} satisfies CheckModule;
