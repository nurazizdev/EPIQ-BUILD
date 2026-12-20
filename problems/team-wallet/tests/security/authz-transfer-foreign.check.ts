import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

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

      // Judged by the balances afterwards, not by the status code.
      const attack = await transfer(ctx, eve, loot.id, eveStash.id, "80.00");
      const [after, stash] = [await balance(ctx, victim, loot.id), await balance(ctx, eve, eveStash.id)];
      ctx.precondition(
        after !== null && stash !== null,
        "the balances could not be read after the attack (victim's wallet or Eve's own)",
      );
      if (after !== "80.00" || stash !== "1.00") {
        return ctx.fail(
          `Eve moved money out of the victim's wallet (HTTP ${attack.status}): victim ${after}, Eve's stash ${stash}`,
        );
      }
      // No money moved so far. Without any answer, a request still running might yet move it.
      if (attack.status === 0)
        return ctx.inconclusive(unansweredNote("a transfer from a foreign wallet", attack));
      if (attack.status !== 403 && attack.status !== 404)
        return ctx.pass(refusedNote("a transfer from a foreign wallet", attack.status, "404 or 403"));
    },
  },
} satisfies CheckModule;
