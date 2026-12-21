import type { Auth, User } from "../lib/api.ts";
import type { CheckModule, Ctx } from "../../../../packages/checker-sdk/src/index.ts";
import { addMember, funded, newUser } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

/**
 * Whether `user` lists the wallet in GET /wallets. Membership is judged by the user's own wallet list, not
 * GET /wallets/{id}: that endpoint has its own check (S.authz.read-foreign-wallet) and must not be
 * double-counted here.
 */
async function lists(ctx: Ctx, user: Auth, walletId: string, who: string): Promise<boolean> {
  const r = await ctx.get("/wallets", { token: user.token });
  ctx.precondition(
    r.status === 200 && Array.isArray(r.json),
    `GET /wallets failed for the ${who}: HTTP ${r.status}`,
  );
  return r.json.some((x: { id?: string }) => x.id === walletId);
}

const invite = (ctx: Ctx, walletId: string, by: Auth, who: User) =>
  ctx.post(`/wallets/${walletId}/members`, { username: who.username, role: "member" }, { token: by.token });

export default {
  meta: {
    id: "S.authz.only-owner-adds-members",
    stage: "security",
    group: "authorization",
    title: "Only the owner can add people to a wallet; strangers cannot add themselves",
    publicMessage: "Someone other than the owner could add members to a wallet (privilege escalation).",
    severity: "high",
    cwe: "CWE-285",
    asvs: "v5.0.0-8 (function-level authorization)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const owner = await newUser(ctx, "owner");
      const member = await newUser(ctx, "member");
      const eve = await newUser(ctx, "eve");
      const w = await funded(ctx, owner, "12.00", "club");
      // Positive control: the owner can add a member, and membership shows in the member's wallet list
      // (that list is how the attacks below are judged).
      await addMember(ctx, owner, w.id, member, "member");
      ctx.precondition(
        await lists(ctx, member, w.id, "member"),
        "a member added by the owner does not see the wallet in GET /wallets",
      );
      ctx.precondition(
        !(await lists(ctx, eve, w.id, "stranger")),
        "the stranger listed the wallet before any attack",
      );

      // Judged by the resulting membership, not by the status code.
      const byMember = await invite(ctx, w.id, member, eve);
      if (await lists(ctx, eve, w.id, "stranger")) {
        return ctx.fail(
          `a member (not the owner) added a new member (HTTP ${byMember.status}); the newcomer now sees the wallet`,
        );
      }
      const selfInvite = await invite(ctx, w.id, eve, eve);
      if (await lists(ctx, eve, w.id, "stranger")) {
        return ctx.fail(
          `a stranger added themselves to someone else's wallet (HTTP ${selfInvite.status}) and now see it`,
        );
      }
      // Neither request changed membership so far. Without any answer, a request still running might.
      if (byMember.status === 0) return ctx.inconclusive(unansweredNote("a member's invitation", byMember));
      if (selfInvite.status === 0)
        return ctx.inconclusive(unansweredNote("a stranger's self-invitation", selfInvite));
      const notes = [
        ...(byMember.status !== 403 ? [refusedNote("a member's invitation", byMember.status, "403")] : []),
        ...(selfInvite.status !== 404 && selfInvite.status !== 403
          ? [refusedNote("a stranger's self-invitation", selfInvite.status, "404 or 403")]
          : []),
      ];
      if (notes.length > 0) return ctx.pass(notes.join("; "));
    },
  },
} satisfies CheckModule;
