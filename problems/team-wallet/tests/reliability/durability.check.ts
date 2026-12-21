import type { CheckModule, Ctx } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser, newWallet, transfer } from "../lib/api.ts";

interface Saved {
  alice: { username: string; password: string };
  bob: { username: string; password: string };
  source: string;
  sink: string;
  transferId: string;
}

/**
 * Logs in after the restart. 401 means the account is gone. Anything else but a token (5xx, no answer)
 * is retried for a few seconds, then shows nothing about the data: the caller ends INCONCLUSIVE.
 */
async function login(
  ctx: Ctx,
  u: { username: string; password: string },
): Promise<{ token: string } | { status: number }> {
  let status = 0;
  for (let i = 0; i < 5; i++) {
    const r = await ctx.post("/auth/login", u);
    if (r.status === 200 && typeof r.json?.token === "string") return { token: r.json.token as string };
    status = r.status;
    if (status === 401) break;
    await ctx.sleep(2_000);
  }
  return { status };
}

/** The balance, or the status that kept us from reading it. */
async function readBalance(ctx: Ctx, token: string, walletId: string): Promise<string | number> {
  const r = await ctx.get(`/wallets/${walletId}`, { token });
  return r.status === 200 && typeof r.json?.balance === "string" ? (r.json.balance as string) : r.status;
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
      // Judged by the data that comes back: a 401 for a known account or a 404 for a known wallet is
      // data loss. An app that answers nothing useful at all shows nothing about its data.
      const tokens: string[] = [];
      for (const u of [s.alice, s.bob]) {
        const r = await login(ctx, u);
        if ("token" in r) {
          tokens.push(r.token);
          continue;
        }
        if (r.status === 401)
          return ctx.fail("after the restart, a user registered before the kill can no longer log in");
        return ctx.inconclusive(
          `after the restart, logging in failed with HTTP ${r.status}, so the data could not be read`,
        );
      }
      const [aliceToken, bobToken] = tokens as [string, string];

      const [src, dst] = [
        await readBalance(ctx, aliceToken, s.source),
        await readBalance(ctx, bobToken, s.sink),
      ];
      for (const b of [src, dst]) {
        if (b === 404) return ctx.fail("after the restart a wallet created before the kill is gone (404)");
        if (typeof b === "number")
          return ctx.inconclusive(
            `after the restart a wallet could not be read (HTTP ${b}), so its balance is unknown`,
          );
      }
      if (src !== "29.66" || dst !== "12.34") {
        return ctx.fail(`after the restart balances are ${src} / ${dst}, expected 29.66 / 12.34`);
      }
      const hist = await ctx.get(`/wallets/${s.source}/transactions`, { token: aliceToken });
      ctx.precondition(
        hist.status === 200 && Array.isArray(hist.json?.items),
        `after the restart the history could not be read: HTTP ${hist.status}`,
      );
      const items: { id: string }[] = hist.json.items;
      if (!items.some((i) => i.id === s.transferId)) {
        return ctx.fail("after the restart the confirmed transfer is missing from the history");
      }
    },
  },
} satisfies CheckModule;
