import type { CheckModule, Ctx } from "../../../../packages/checker-sdk/src/index.ts";
import { balance, funded, newUser, newWallet, transfer } from "../lib/api.ts";

interface Saved {
  alice: { username: string; password: string };
  bob: { username: string; password: string };
  source: string;
  sink: string;
  transferId: string;
}

async function login(ctx: Ctx, u: { username: string; password: string }): Promise<string | null> {
  const r = await ctx.post("/auth/login", u);
  return r.status === 200 && typeof r.json?.token === "string" ? (r.json.token as string) : null;
}

export default {
  meta: {
    id: "R.durability.kill-after-commit",
    stage: "reliability",
    group: "durability",
    title: "Confirmed transfers survive kill -9 and a restart",
    publicMessage:
      "Data confirmed with 201 was lost after your process was killed and restarted (state is not durable).",
    severity: "critical",
    cwe: "CWE-404",
    blocking: true,
    steps: [{ run: "setup" }, { action: "kill_app" }, { action: "restart_app" }, { run: "verify" }],
  },
  phases: {
    async setup(ctx) {
      const alice = await newUser(ctx, "alice");
      const bob = await newUser(ctx, "bob");
      const source = await funded(ctx, alice, "42.00", "durable-src");
      const sink = await newWallet(ctx, bob, "durable-dst");
      const t = await transfer(ctx, alice, source.id, sink.id, "12.34");
      ctx.precondition(
        t.status === 201 && typeof t.json?.id === "string",
        `transfer failed: HTTP ${t.status}`,
      );
      ctx.state.save({
        alice: { username: alice.username, password: alice.password },
        bob: { username: bob.username, password: bob.password },
        source: source.id,
        sink: sink.id,
        transferId: t.json.id,
      } satisfies Saved);
      // The judge sends SIGKILL right after this phase returns.
    },
    async verify(ctx) {
      const s = ctx.state.load<Saved>();
      const aliceToken = await login(ctx, s.alice);
      if (!aliceToken)
        return ctx.fail("after the restart, a user registered before the kill can no longer log in");
      const bobToken = await login(ctx, s.bob);
      if (!bobToken)
        return ctx.fail("after the restart, a user registered before the kill can no longer log in");

      const [src, dst] = [
        await balance(ctx, { token: aliceToken }, s.source),
        await balance(ctx, { token: bobToken }, s.sink),
      ];
      if (src !== "29.66" || dst !== "12.34") {
        return ctx.fail(`after the restart balances are ${src} / ${dst}, expected 29.66 / 12.34`);
      }
      const hist = await ctx.get(`/wallets/${s.source}/transactions`, { token: aliceToken });
      const items: { id: string }[] = Array.isArray(hist.json?.items) ? hist.json.items : [];
      if (!items.some((i) => i.id === s.transferId)) {
        return ctx.fail("after the restart the confirmed transfer is missing from the history");
      }
    },
  },
} satisfies CheckModule;
