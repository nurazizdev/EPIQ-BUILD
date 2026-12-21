import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";
import { unansweredNote } from "../lib/outcome.ts";

export default {
  meta: {
    id: "R.idempotency.replay",
    stage: "reliability",
    group: "idempotency",
    title: "Retried requests with the same Idempotency-Key move money exactly once",
    publicMessage:
      "Retrying a request with the same Idempotency-Key moved money again or did not return the original response (idempotency broken).",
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

      // Money is judged by the balances. The response to a replay is judged too: the contract says a
      // replay "returns the original status and body", so a client whose answer got lost can learn the
      // outcome. A replay that never got an answer (status 0) shows nothing about that.
      const balances = async () => {
        const [src, dst] = [await balance(ctx, alice, a.id), await balance(ctx, bob, b.id)];
        ctx.precondition(src !== null && dst !== null, "could not read the balances");
        return [src, dst] as const;
      };

      // Sequential replay of a deposit.
      const dk = ctx.rand("dep-key");
      const d1 = await deposit(ctx, alice, a.id, "5.00", dk);
      ctx.precondition(d1.status === 201, `deposit failed: HTTP ${d1.status}`);
      const d2 = await deposit(ctx, alice, a.id, "5.00", dk);
      const [afterDeposit] = await balances();
      if (afterDeposit !== "25.00")
        return ctx.fail(`a replayed deposit was applied twice (balance ${afterDeposit}, expected 25.00)`);
      if (d2.status === 0) return ctx.inconclusive(unansweredNote("a replayed deposit", d2));
      if (d2.status !== 201 || d2.json?.id !== d1.json?.id) {
        return ctx.fail(
          `a replayed deposit returned HTTP ${d2.status} with a different body; expected the original response`,
        );
      }

      // Sequential replay of a transfer.
      const tk = ctx.rand("tx-key");
      const t1 = await transfer(ctx, alice, a.id, b.id, "7.00", tk);
      ctx.precondition(t1.status === 201, `transfer failed: HTTP ${t1.status}`);
      const t2 = await transfer(ctx, alice, a.id, b.id, "7.00", tk);
      const [srcT, dstT] = await balances();
      if (srcT !== "18.00" || dstT !== "7.00")
        return ctx.fail(
          `a replayed transfer moved money again (balances ${srcT} / ${dstT}, expected 18.00 / 7.00)`,
        );
      if (t2.status === 0) return ctx.inconclusive(unansweredNote("a replayed transfer", t2));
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
      const [src, dst] = await balances();
      if (src !== "15.00" || dst !== "10.00") {
        return ctx.fail(
          `after replays the balances are ${src} / ${dst}, expected 15.00 / 10.00 (money moved more than once)`,
        );
      }
      // Two ids for one key: two transfers were confirmed, and one of them never happened.
      if (ids.size > 1) return ctx.fail(`concurrent duplicates returned ${ids.size} different transfer ids`);
      // Money moved exactly once. A 5xx or a dropped connection for an in-flight duplicate is not double
      // spending: it is reported here, not judged.
      const notes =
        crashed > 0
          ? [`${crashed} of 10 concurrent duplicates got a 5xx or no answer (money still moved once)`]
          : [];

      // Keys are scoped per user: Bob reusing Alice's key gets his own deposit, not her response.
      // Positive control first: Bob can deposit with a key of his own.
      const bobOwn = await deposit(ctx, bob, b.id, "1.00");
      ctx.precondition(bobOwn.status === 201, `Bob's own deposit failed: HTTP ${bobOwn.status}`);
      const bobDep = await deposit(ctx, bob, b.id, "1.00", dk);
      if (bobDep.json?.id === d1.json?.id || bobDep.json?.wallet_id === a.id) {
        return ctx.fail(
          `another user's request with the same Idempotency-Key got the first user's response (HTTP ${bobDep.status})`,
        );
      }
      const bobAfter = await balance(ctx, bob, b.id);
      ctx.precondition(bobAfter !== null, "could not read Bob's balance");
      if (bobAfter !== "12.00") {
        if (bobDep.status === 0)
          return ctx.inconclusive(unansweredNote("a deposit reusing another user's key", bobDep));
        return ctx.fail(
          `a deposit reusing another user's key was not applied (HTTP ${bobDep.status}, balance ${bobAfter}, expected 12.00): keys must be scoped to the user`,
        );
      }
      if (notes.length > 0) return ctx.pass(notes.join("; "));
    },
  },
} satisfies CheckModule;
