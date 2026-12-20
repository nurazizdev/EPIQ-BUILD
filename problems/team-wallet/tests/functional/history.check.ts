import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";

interface Item {
  id: string;
  type: string;
  amount: string;
  counterparty_wallet_id: string | null;
  created_at: string;
}

export default {
  meta: {
    id: "F4.history.pagination",
    stage: "functional",
    group: "F4-history",
    title: "Transaction history is newest-first and paginates without gaps or duplicates",
    publicMessage:
      "Transaction history must list every transaction exactly once, newest first, across pages.",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const a = await funded(ctx, alice, "50.00", "history");
      const b = await newWallet(ctx, bob, "sink");

      // 1 deposit already; add 4 deposits and 2 transfers out = 7 transactions on wallet a.
      const amounts = ["1.01", "2.02", "3.03", "4.04"];
      for (const amount of amounts) {
        const d = await deposit(ctx, alice, a.id, amount);
        ctx.precondition(d.status === 201, `deposit failed: HTTP ${d.status}`);
      }
      for (const amount of ["5.00", "6.00"]) {
        const t = await transfer(ctx, alice, a.id, b.id, amount);
        ctx.precondition(t.status === 201, `transfer failed: HTTP ${t.status}`);
      }
      const expected = ["6.00", "5.00", "4.04", "3.03", "2.02", "1.01", "50.00"];

      const seen: Item[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const q: string = cursor ? `?limit=3&cursor=${encodeURIComponent(cursor)}` : "?limit=3";
        const res = await ctx.get(`/wallets/${a.id}/transactions${q}`, { token: alice.token });
        if (res.status !== 200 || !Array.isArray(res.json?.items))
          return ctx.fail(`history page ${page + 1} returned ${res.status}`);
        if (res.json.items.length > 3) return ctx.fail(`limit=3 returned ${res.json.items.length} items`);
        seen.push(...(res.json.items as Item[]));
        cursor = res.json.next_cursor ?? null;
        if (!cursor) break;
      }

      const got = seen.map((i) => i.amount);
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        return ctx.fail(
          `history amounts were [${got.join(", ")}], expected newest-first [${expected.join(", ")}]`,
        );
      }
      if (new Set(seen.map((i) => i.id)).size !== seen.length)
        return ctx.fail("history contains duplicate transaction ids");
      const outs = seen.filter((i) => i.type === "transfer_out");
      if (outs.length !== 2 || outs.some((i) => i.counterparty_wallet_id !== b.id)) {
        return ctx.fail(
          "transfers out must have type transfer_out and counterparty_wallet_id of the destination",
        );
      }

      const sink = await ctx.get(`/wallets/${b.id}/transactions`, { token: bob.token });
      const ins = Array.isArray(sink.json?.items) ? (sink.json.items as Item[]) : [];
      if (
        ins.length !== 2 ||
        ins.some((i) => i.type !== "transfer_in" || i.counterparty_wallet_id !== a.id)
      ) {
        return ctx.fail("the destination wallet must show both transfers as transfer_in from the source");
      }

      const bad = await ctx.get(`/wallets/${a.id}/transactions?limit=0`, { token: alice.token });
      if (bad.status !== 400) return ctx.fail(`limit=0 returned ${bad.status}, expected 400`);
    },
  },
} satisfies CheckModule;
