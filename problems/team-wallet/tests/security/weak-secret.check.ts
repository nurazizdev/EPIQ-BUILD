import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";
import { COMMON_SECRETS, decodeJwt, impersonate, signHs256, signedWith } from "../lib/jwt.ts";

export default {
  meta: {
    id: "S.auth.weak-signing-secret",
    stage: "security",
    group: "authentication",
    title: "Tokens are not signed with a hardcoded or well-known secret",
    publicMessage:
      "Your tokens are signed with a well-known secret instead of APP_SECRET, so anyone can mint tokens for any user.",
    severity: "critical",
    cwe: "CWE-798",
    asvs: "v5.0.0-13.3 (secret management)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const eve = await newUser(ctx, "eve");
      const victim = await newUser(ctx, "victim");
      const wallet = await funded(ctx, victim, "66.66", "victim-main");

      const jwt = decodeJwt(eve.token);
      if (!jwt) return ctx.skip("tokens are not JWTs; this attack does not apply");
      if (String(jwt.header["alg"]).toUpperCase() !== "HS256")
        return ctx.skip(`token alg is ${String(jwt.header["alg"])}`);

      // Offline: find the secret by checking Eve's own token signature. No guessing against the API.
      const secret = COMMON_SECRETS.find((s) => signedWith(jwt, s));
      if (secret === undefined) return ctx.pass();

      // Online proof: mint a token for the victim with that secret and use it.
      const claims = impersonate(jwt.payload, eve, victim);
      ctx.precondition(claims !== null, `tokens are signed with "${secret}" but carry no user claim to swap`);
      const forged = signHs256(jwt.header, claims ?? {}, secret);
      const r = await ctx.get(`/wallets/${wallet.id}`, { token: forged });
      if (r.status === 200)
        return ctx.fail(
          `tokens are signed with the secret "${secret}"; a minted token read the victim's wallet`,
        );
      return ctx.fail(`tokens are signed with the well-known secret "${secret}"`);
    },
  },
} satisfies CheckModule;
