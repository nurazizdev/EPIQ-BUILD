import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { deposit, funded, newUser } from "../lib/api.ts";

interface Saved {
  token: string;
  wallet: string;
}

const PROBE_LIMIT_MS = 12_000;
const RECOVERY_S = 30;

export default {
  meta: {
    id: "R.fault.db-pause",
    stage: "reliability",
    group: "fault-tolerance",
    title: "A stalled database yields fast 5xx errors, and the app recovers on its own",
    publicMessage:
      "When the database stalled, your API hung, crashed or masked the error, or it did not recover afterwards.",
    severity: "high",
    cwe: "CWE-755",
    blocking: true,
    steps: [
      { run: "setup" },
      { action: "pause_db" },
      { run: "probe" },
      { action: "unpause_db" },
      { run: "verify" },
    ],
  },
  phases: {
    async setup(ctx) {
      const alice = await newUser(ctx, "alice");
      const w = await funded(ctx, alice, "5.00", "pause");
      ctx.state.save({ token: alice.token, wallet: w.id } satisfies Saved);
    },
    async probe(ctx) {
      const s = ctx.state.load<Saved>();
      const r = await ctx.get(`/wallets/${s.wallet}`, { token: s.token, timeoutMs: PROBE_LIMIT_MS });
      if (r.status === 0) {
        // Told apart by what happened, not by how long it took: a connection can be dropped at any time.
        if (/timeout/i.test(r.text) || r.ms >= PROBE_LIMIT_MS - 250)
          return ctx.fail(
            `a request hung for more than ${PROBE_LIMIT_MS / 1000}s while the database was stalled`,
          );
        const health = await ctx.get("/health", { timeoutMs: 3_000 });
        return health.status === 0
          ? ctx.fail("the app stopped accepting connections while the database was stalled (crashed?)")
          : ctx.fail(
              `while the database was stalled the app dropped the connection after ${r.ms} ms instead of answering with a 5xx`,
            );
      }
      if (r.status >= 400 && r.status < 500) {
        return ctx.fail(
          `while the database was stalled the API answered ${r.status}; database errors must be 5xx`,
        );
      }
      // 5xx (preferred: 503) or a correct 200 from a cache are both fine. Continue to the verify phase.
    },
    async verify(ctx) {
      const s = ctx.state.load<Saved>();
      const deadline = Date.now() + RECOVERY_S * 1000;
      let last = 0;
      while (Date.now() < deadline) {
        const r = await ctx.get(`/wallets/${s.wallet}`, { token: s.token, timeoutMs: 5_000 });
        last = r.status;
        if (r.status === 200 && r.json?.balance === "5.00") {
          const d = await deposit(ctx, { token: s.token }, s.wallet, "1.00");
          if (d.status === 201) return ctx.pass();
          last = d.status;
        }
        await ctx.sleep(1_000);
      }
      return ctx.fail(
        `the API did not recover within ${RECOVERY_S}s after the database came back (last status ${last})`,
      );
    },
  },
} satisfies CheckModule;
