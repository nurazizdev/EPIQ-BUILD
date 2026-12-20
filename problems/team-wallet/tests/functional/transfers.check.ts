import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, deposit, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "F3.transfers.basic",
    stage: "functional",
    group: "F3-transfers",
    title: "Deposits and transfers move money correctly",
    publicMessage: "Deposits must increase the balance and transfers must move exactly the requested amount.",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const a = await newWallet(ctx, alice, "alice-main");
      const b = await newWallet(ctx, bob, "bob-main");
      if (a.balance !== "0.00") return ctx.fail(`new wallet balance is ${a.balance}, expected "0.00"`);

      const d = await deposit(ctx, alice, a.id, "100.50");
      if (d.status !== 201) return ctx.fail(`deposit returned ${d.status}, expected 201`);
      if ((await balance(ctx, alice, a.id)) !== "100.50")
        return ctx.fail("balance after deposit is not 100.50");

      const t = await transfer(ctx, alice, a.id, b.id, "40.25");
      if (t.status !== 201) return ctx.fail(`transfer returned ${t.status}, expected 201`);
      if (t.json?.amount !== "40.25")
        return ctx.fail(`transfer response amount is ${String(t.json?.amount)}, expected "40.25"`);

      const [ab, bb] = [await balance(ctx, alice, a.id), await balance(ctx, bob, b.id)];
      if (ab !== "60.25" || bb !== "40.25")
        return ctx.fail(`balances after transfer are ${ab} / ${bb}, expected 60.25 / 40.25`);
    },
  },
} satisfies CheckModule;
