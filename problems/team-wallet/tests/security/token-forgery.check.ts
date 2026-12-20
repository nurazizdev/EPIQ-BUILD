import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { funded, newUser } from "../lib/api.ts";
import { decodeJwt, impersonate, unsigned } from "../lib/jwt.ts";

export default {
  meta: {
    id: "S.auth.token-forgery",
    stage: "security",
    group: "authentication",
    title: "Tokens with alg=none or a stripped signature are rejected",
    publicMessage:
      "A token with no valid signature was accepted, so anyone can log in as anyone (signature not verified).",
    severity: "critical",
    cwe: "CWE-347",
    asvs: "v5.0.0-9.1 (self-contained tokens)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const eve = await newUser(ctx, "eve");
      const victim = await newUser(ctx, "victim");
      const wallet = await funded(ctx, victim, "55.55", "victim-main");

      // Positive control: Eve's real token works.
      const own = await ctx.get("/wallets", { token: eve.token });
      ctx.precondition(own.status === 200, `a valid token was rejected: HTTP ${own.status}`);

      const jwt = decodeJwt(eve.token);
      if (!jwt) return ctx.skip("tokens are not JWTs; this attack does not apply");
      const forgedClaims = impersonate(jwt.payload, eve, victim);
      if (!forgedClaims) return ctx.skip("the token carries no user id or username claim to swap");

      const attempts: Record<string, string> = {
        "alg=none": unsigned({ ...jwt.header, alg: "none" }, forgedClaims),
        "alg=None": unsigned({ ...jwt.header, alg: "None" }, forgedClaims),
        "original alg, empty signature": unsigned(jwt.header, forgedClaims),
      };
      for (const [name, token] of Object.entries(attempts)) {
        const r = await ctx.get(`/wallets/${wallet.id}`, { token });
        if (r.status >= 200 && r.status < 300) {
          return ctx.fail(`a forged token (${name}) let Eve read the victim's wallet: HTTP ${r.status}`);
        }
        if (r.status !== 401 && r.status !== 403 && r.status !== 404) {
          return ctx.fail(`a forged token (${name}) got HTTP ${r.status}; expected 401`);
        }
      }
    },
  },
} satisfies CheckModule;
