import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { addMember, funded, newUser } from "../lib/api.ts";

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
      // Positive control: the owner can add a member.
      await addMember(ctx, owner, w.id, member, "member");

      const byMember = await ctx.post(
        `/wallets/${w.id}/members`,
        { username: eve.username, role: "member" },
        { token: member.token },
      );
      if (byMember.status >= 200 && byMember.status < 300) {
        return ctx.fail(`a member (not the owner) added a new member: HTTP ${byMember.status}`);
      }
      const selfInvite = await ctx.post(
        `/wallets/${w.id}/members`,
        { username: eve.username, role: "member" },
        { token: eve.token },
      );
      if (selfInvite.status >= 200 && selfInvite.status < 300) {
        return ctx.fail(`a stranger added themselves to someone else's wallet: HTTP ${selfInvite.status}`);
      }
      // Membership is judged by the stranger's own wallet list, not GET /wallets/{id}: that endpoint has
      // its own check (S.authz.read-foreign-wallet) and must not be double-counted here.
      const eveList = await ctx.get("/wallets", { token: eve.token });
      ctx.precondition(
        eveList.status === 200 && Array.isArray(eveList.json),
        "GET /wallets failed for the stranger",
      );
      if (eveList.json.some((x: { id?: string }) => x.id === w.id)) {
        return ctx.fail("after rejected invitations the stranger is a member of the wallet");
      }
      if (byMember.status !== 403)
        return ctx.fail(`expected 403 when a member adds members, got ${byMember.status}`);
    },
  },
} satisfies CheckModule;
