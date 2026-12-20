import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";

// The first burst often meets a cold connection pool that serializes requests, so try several times.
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

        if (succeeded !== 1 || src !== "0.00" || dst !== "100.00") {
          return ctx.fail(
            `attempt ${attempt}: ${succeeded} of ${PARALLEL} parallel transfers succeeded; balances ${src} -> ${dst} (expected exactly 1 success, 0.00 -> 100.00)`,
          );
        }
        if (crashed > 0)
          return ctx.fail(
            `attempt ${attempt}: ${crashed} requests failed with 5xx or a dropped connection under load`,
          );
      }
    },
  },
} satisfies CheckModule;
