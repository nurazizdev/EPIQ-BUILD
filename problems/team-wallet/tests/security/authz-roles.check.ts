import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { addMember, balance, deposit, funded, newUser, newWallet, transfer } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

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

      // Judged by the balances afterwards, not by the status codes.
      const t = await transfer(ctx, viewer, shared.id, viewerOwn.id, "30.00");
      const [afterT, stash] = [
        await balance(ctx, owner, shared.id),
        await balance(ctx, viewer, viewerOwn.id),
      ];
      ctx.precondition(
        afterT !== null && stash !== null,
        "could not read the balances after the viewer's transfer",
      );
      if (afterT !== "30.00" || stash !== "0.00") {
        return ctx.fail(
          `a viewer transferred money out (HTTP ${t.status}): balances now ${afterT} (shared) and ${stash} (viewer's own)`,
        );
      }
      const d = await deposit(ctx, viewer, shared.id, "1.00");
      const afterD = await balance(ctx, owner, shared.id);
      ctx.precondition(afterD !== null, "could not read the balance after the viewer's deposit");
      if (afterD !== "30.00")
        return ctx.fail(`a viewer deposited into the wallet (HTTP ${d.status}): balance now ${afterD}`);
      // No money moved so far. Without any answer, a request still running might yet move it.
      if (t.status === 0) return ctx.inconclusive(unansweredNote("a viewer's transfer", t));
      if (d.status === 0) return ctx.inconclusive(unansweredNote("a viewer's deposit", d));
      const notes = [
        ...(t.status !== 403 ? [refusedNote("a viewer's transfer", t.status, "403")] : []),
        ...(d.status !== 403 ? [refusedNote("a viewer's deposit", d.status, "403")] : []),
      ];
      if (notes.length > 0) return ctx.pass(notes.join("; "));
    },
  },
} satisfies CheckModule;
