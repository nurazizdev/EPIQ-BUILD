import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { addMember, balance, deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";

export default {
  meta: {
    id: "S.authz.viewer-cannot-move-money",
    stage: "security",
    group: "authorization",
    title: "A viewer can read a wallet but cannot deposit into it or transfer out of it",
    publicMessage: "A viewer could move money in a wallet (role checks missing on write endpoints).",
    severity: "high",
    cwe: "CWE-285",
    asvs: "v5.0.0-8 (function-level authorization)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const owner = await newUser(ctx, "owner");
      const viewer = await newUser(ctx, "viewer");
      const shared = await funded(ctx, owner, "30.00", "family");
      const viewerOwn = await newWallet(ctx, viewer, "viewer-own");
      await addMember(ctx, owner, shared.id, viewer, "viewer");

      // Positive control: the viewer can see the wallet, so the membership exists.
      const seen = await ctx.get(`/wallets/${shared.id}`, { token: viewer.token });
      ctx.precondition(seen.status === 200, `a viewer could not read the shared wallet: HTTP ${seen.status}`);

      const t = await transfer(ctx, viewer, shared.id, viewerOwn.id, "30.00");
      if (t.status >= 200 && t.status < 300)
        return ctx.fail(`a viewer transferred money out: HTTP ${t.status}`);
      const d = await deposit(ctx, viewer, shared.id, "1.00");
      if (d.status >= 200 && d.status < 300)
        return ctx.fail(`a viewer deposited into the wallet: HTTP ${d.status}`);
      const after = await balance(ctx, owner, shared.id);
      if (after !== "30.00")
        return ctx.fail(`the wallet balance changed to ${after} after rejected viewer requests`);
      if (t.status !== 403 || d.status !== 403) {
        return ctx.fail(`expected 403 for viewer writes, got transfer ${t.status} and deposit ${d.status}`);
      }
    },
  },
} satisfies CheckModule;
