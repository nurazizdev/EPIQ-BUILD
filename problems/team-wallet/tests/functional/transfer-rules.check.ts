import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "F3.transfers.rules",
    stage: "functional",
    group: "F3-transfers",
    title: "Amount validation, insufficient funds, same-wallet and missing-key rules",
    publicMessage:
      "Transfers must reject invalid amounts (400), insufficient funds (422), same-wallet transfers (400) and missing Idempotency-Key (400).",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const a = await funded(ctx, alice, "10.00", "rules-src");
      const b = await newWallet(ctx, bob, "rules-dst");

      for (const amount of [
        "abc",
        "1.234",
        "1e3",
        "",
        " 5",
        "-5",
        "0",
        "0.00",
        "1000000.01",
        "5.",
        ".5",
        "05",
      ]) {
        const r = await transfer(ctx, alice, a.id, b.id, amount);
        if (r.status !== 400)
          return ctx.fail(`amount ${JSON.stringify(amount)} returned ${r.status}, expected 400`);
      }
      const asNumber = await ctx.post(
        "/transfers",
        { from_wallet_id: a.id, to_wallet_id: b.id, amount: 5 },
        { token: alice.token, headers: { "idempotency-key": ctx.rand("k") } },
      );
      if (asNumber.status !== 400)
        return ctx.fail(`a JSON number amount returned ${asNumber.status}, expected 400`);

      const tooMuch = await transfer(ctx, alice, a.id, b.id, "10.01");
      if (tooMuch.status !== 422)
        return ctx.fail(`a transfer above the balance returned ${tooMuch.status}, expected 422`);
      const same = await transfer(ctx, alice, a.id, a.id, "1.00");
      if (same.status !== 400)
        return ctx.fail(`a transfer to the same wallet returned ${same.status}, expected 400`);
      const noKey = await ctx.post(
        "/transfers",
        { from_wallet_id: a.id, to_wallet_id: b.id, amount: "1.00" },
        { token: alice.token },
      );
      if (noKey.status !== 400)
        return ctx.fail(`a transfer without Idempotency-Key returned ${noKey.status}, expected 400`);
      const ghost = await transfer(ctx, alice, a.id, "00000000-0000-4000-8000-000000000000", "1.00");
      if (ghost.status !== 404)
        return ctx.fail(`a transfer to an unknown wallet returned ${ghost.status}, expected 404`);

      if ((await balance(ctx, alice, a.id)) !== "10.00")
        return ctx.fail("rejected transfers changed the balance");

      // Whole-number and 1-decimal amounts are valid and normalized to 2 decimals.
      const whole = await transfer(ctx, alice, a.id, b.id, "5");
      if (whole.status !== 201 || whole.json?.amount !== "5.00") {
        return ctx.fail(
          `amount "5" returned ${whole.status} with amount ${String(whole.json?.amount)}, expected 201 "5.00"`,
        );
      }
      const half = await deposit(ctx, alice, a.id, "0.5");
      if (half.status !== 201 || half.json?.amount !== "0.50")
        return ctx.fail(`deposit "0.5" was not stored as "0.50"`);
      if ((await balance(ctx, alice, a.id)) !== "5.50")
        return ctx.fail("balance after valid operations is not 5.50");
    },
  },
} satisfies CheckModule;
