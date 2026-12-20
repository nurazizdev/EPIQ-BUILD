import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, deposit, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "F3.transfers.precision",
    stage: "functional",
    group: "F3-transfers",
    title: "Money arithmetic is exact to the cent",
    publicMessage:
      "Balances drifted by cents: money must be handled as exact decimals or integer cents, never floats.",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const a = await newWallet(ctx, alice, "cents");
      const b = await newWallet(ctx, bob, "cents-dst");

      // Values that binary floating point cannot represent exactly (e.g. 0.29 * 100 = 28.999…).
      for (const amount of ["0.29", "0.57", "1.13", "2.01", "4.35"]) {
        const d = await deposit(ctx, alice, a.id, amount);
        if (d.status !== 201) return ctx.fail(`deposit ${amount} returned ${d.status}`);
        if (d.json?.amount !== amount)
          return ctx.fail(`deposit ${amount} was recorded as ${String(d.json?.amount)}`);
      }
      const bal = await balance(ctx, alice, a.id);
      if (bal !== "8.35")
        return ctx.fail(`after deposits 0.29+0.57+1.13+2.01+4.35 the balance is ${bal}, expected 8.35`);

      const t = await transfer(ctx, alice, a.id, b.id, "8.35");
      if (t.status !== 201)
        return ctx.fail(`transferring the full balance 8.35 returned ${t.status}, expected 201`);
      const [src, dst] = [await balance(ctx, alice, a.id), await balance(ctx, bob, b.id)];
      if (src !== "0.00" || dst !== "8.35")
        return ctx.fail(`after the transfer balances are ${src} / ${dst}, expected 0.00 / 8.35`);
    },
  },
} satisfies CheckModule;
