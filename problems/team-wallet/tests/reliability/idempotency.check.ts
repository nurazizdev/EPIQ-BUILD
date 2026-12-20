import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "R.idempotency.replay",
    stage: "reliability",
    group: "idempotency",
    title: "Retried requests with the same Idempotency-Key move money exactly once",
    publicMessage: "Retrying a request with the same Idempotency-Key moved money again (idempotency broken).",
    severity: "critical",
    cwe: "CWE-837",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const a = await funded(ctx, alice, "20.00", "idem-src");
      const b = await newWallet(ctx, bob, "idem-dst");

      // Sequential replay of a deposit.
      const dk = ctx.rand("dep-key");
      const d1 = await deposit(ctx, alice, a.id, "5.00", dk);
      ctx.precondition(d1.status === 201, `deposit failed: HTTP ${d1.status}`);
      const d2 = await deposit(ctx, alice, a.id, "5.00", dk);
      if (d2.status !== 201 || d2.json?.id !== d1.json?.id) {
        return ctx.fail(
          `a replayed deposit returned HTTP ${d2.status} with a different body; expected the original response`,
        );
      }
      if ((await balance(ctx, alice, a.id)) !== "25.00")
        return ctx.fail("a replayed deposit was applied twice");

      // Sequential replay of a transfer.
      const tk = ctx.rand("tx-key");
      const t1 = await transfer(ctx, alice, a.id, b.id, "7.00", tk);
      ctx.precondition(t1.status === 201, `transfer failed: HTTP ${t1.status}`);
      const t2 = await transfer(ctx, alice, a.id, b.id, "7.00", tk);
      if (t2.status !== 201 || t2.json?.id !== t1.json?.id) {
        return ctx.fail(
          `a replayed transfer returned HTTP ${t2.status} with a different body; expected the original response`,
        );
      }

      // Concurrent duplicates: a client retrying aggressively.
      const pk = ctx.rand("par-key");
      const burst = await ctx.parallel(10, () => transfer(ctx, alice, a.id, b.id, "3.00", pk));
      const created = burst.filter((r) => r.status === 201);
      const crashed = burst.filter((r) => r.status >= 500 || r.status === 0).length;
      const ids = new Set(created.map((r) => r.json?.id));
      const [src, dst] = [await balance(ctx, alice, a.id), await balance(ctx, bob, b.id)];
      if (src !== "15.00" || dst !== "10.00") {
        return ctx.fail(
          `after replays the balances are ${src} / ${dst}, expected 15.00 / 10.00 (money moved more than once)`,
        );
      }
      if (ids.size > 1) return ctx.fail(`concurrent duplicates returned ${ids.size} different transfer ids`);
      if (crashed > 0)
        return ctx.fail(`${crashed} concurrent duplicate requests failed with 5xx or a dropped connection`);

      // Keys are scoped per user: Bob reusing Alice's key gets his own deposit, not her response.
      const bobDep = await deposit(ctx, bob, b.id, "1.00", dk);
      if (bobDep.status !== 201 || bobDep.json?.id === d1.json?.id || bobDep.json?.wallet_id !== b.id) {
        return ctx.fail("another user's request with the same Idempotency-Key got the first user's response");
      }
      if ((await balance(ctx, bob, b.id)) !== "11.00")
        return ctx.fail("a deposit reusing another user's key was not applied");
    },
  },
} satisfies CheckModule;
