import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

export default {
  meta: {
    id: "S.logic.negative-transfer",
    stage: "security",
    group: "business-logic",
    title: "Negative or zero amounts cannot be used to pull money from another wallet",
    publicMessage: "A transfer with a negative amount moved money the wrong way (business-logic flaw).",
    severity: "critical",
    cwe: "CWE-840",
    asvs: "v5.0.0-2.3 (business logic)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const victim = await newUser(ctx, "victim");
      const eve = await newUser(ctx, "eve");
      const target = await funded(ctx, victim, "50.00", "target");
      const eveWallet = await newWallet(ctx, eve, "eve-empty");

      // Positive control: Eve may send money *to* any wallet, so the endpoint is reachable for her.
      const ctlSrc = await funded(ctx, eve, "1.00", "eve-gift");
      const ctl = await transfer(ctx, eve, ctlSrc.id, target.id, "1.00");
      ctx.precondition(ctl.status === 201, `a legitimate transfer failed: HTTP ${ctl.status}`);

      // Judged by the balances after each attempt, not by the status code. Accepting a zero amount
      // without moving money is a validation bug (F3.transfers.rules), not a theft.
      const notes: string[] = [];
      for (const amount of ["-50.00", "-0.01", "-1", "0", "0.00"]) {
        const r = await transfer(ctx, eve, eveWallet.id, target.id, amount);
        const [victimBal, eveBal] = [
          await balance(ctx, victim, target.id),
          await balance(ctx, eve, eveWallet.id),
        ];
        ctx.precondition(
          victimBal !== null && eveBal !== null,
          `could not read the balances after "${amount}"`,
        );
        if (victimBal !== "51.00" || eveBal !== "0.00") {
          return ctx.fail(
            `a transfer of "${amount}" (HTTP ${r.status}) changed balances to victim ${victimBal}, attacker ${eveBal}`,
          );
        }
        if (r.status === 0) return ctx.inconclusive(unansweredNote(`a transfer of "${amount}"`, r));
        if (r.status !== 400) notes.push(refusedNote(`a transfer of "${amount}"`, r.status, "400"));
      }
      if (notes.length > 0) return ctx.pass(notes.join("; "));
    },
  },
} satisfies CheckModule;
