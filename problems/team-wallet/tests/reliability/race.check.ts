import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";

const ATTEMPTS = 5;
const PARALLEL = 20;

export default {
  meta: {
    id: "R.race.double-spend",
    stage: "reliability",
    group: "concurrency",
    title: "Parallel transfers cannot spend the same money twice",
    publicMessage:
      "Under concurrent transfers your API spent more money than the wallet held (race condition).",
    severity: "critical",
    cwe: "CWE-362",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");

      // Positive control: a plain sequential transfer works. If not, this is a functional bug
      // (reported by F3), not a race condition.
      const ctlSrc = await funded(ctx, alice, "10.00", "race-control");
      const ctlDst = await newWallet(ctx, bob, "race-control-dst");
      const ctl = await transfer(ctx, alice, ctlSrc.id, ctlDst.id, "10.00");
      ctx.precondition(ctl.status === 201, `a sequential transfer failed: HTTP ${ctl.status}`);
      ctx.precondition(
        (await balance(ctx, alice, ctlSrc.id)) === "0.00" && (await balance(ctx, bob, ctlDst.id)) === "10.00",
        "a sequential transfer did not move the money",
      );

      // Warm-up burst so the app's connection pool and our sockets are hot before the real bursts.
      await ctx.parallel(PARALLEL, () => ctx.get("/wallets", { token: alice.token }));

      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const source = await funded(ctx, alice, "100.00", `race-src-${attempt}`);
        const sink = await newWallet(ctx, bob, `race-dst-${attempt}`);

        // 20 transfers of the full balance, each with its own idempotency key, fired together.
        const results = await ctx.parallel(PARALLEL, () =>
          transfer(ctx, alice, source.id, sink.id, "100.00"),
        );
        const succeeded = results.filter((r) => r.status === 201).length;
        const crashed = results.filter((r) => r.status >= 500 || r.status === 0).length;

        const [src, dst] = [await balance(ctx, alice, source.id), await balance(ctx, bob, sink.id)];
        ctx.precondition(src !== null && dst !== null, "could not read balances after the race");

        if (succeeded > 1 || src !== "0.00" || dst !== "100.00") {
          return ctx.fail(
            `attempt ${attempt}: ${succeeded} of ${PARALLEL} parallel transfers succeeded; balances ${src} -> ${dst} (expected exactly 1 success, 0.00 -> 100.00)`,
          );
        }
        if (crashed > 0) {
          return ctx.fail(
            `attempt ${attempt}: ${crashed} of ${PARALLEL} concurrent transfers failed with 5xx or a dropped connection`,
          );
        }
      }
    },
  },
} satisfies CheckModule;
