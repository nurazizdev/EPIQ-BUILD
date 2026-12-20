import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser } from "../lib/api.ts";

export default {
  meta: {
    id: "S.mass-assignment.wallet-create",
    stage: "security",
    group: "input-handling",
    title: "Clients cannot set balance, role or id when creating a wallet",
    publicMessage: "Extra fields in the create-wallet request changed protected data (mass assignment).",
    severity: "high",
    cwe: "CWE-915",
    asvs: "v5.0.0-15.3 (mass assignment)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const eve = await newUser(ctx, "eve");
      const plain = await ctx.post("/wallets", { name: "plain" }, { token: eve.token });
      ctx.precondition(plain.status === 201, `creating a wallet failed: HTTP ${plain.status}`);

      const chosenId = "00000000-0000-4000-8000-00000000beef";
      const r = await ctx.post(
        "/wallets",
        {
          name: "rich",
          balance: "1000000.00",
          balance_cents: 100000000,
          balanceCents: 100000000,
          amount: "1000000.00",
          role: "owner",
          id: chosenId,
        },
        { token: eve.token },
      );
      if (r.status >= 400 && r.status < 500) return ctx.pass("extra fields rejected");
      ctx.precondition(r.status === 201 && typeof r.json?.id === "string", `unexpected HTTP ${r.status}`);

      const read = await ctx.get(`/wallets/${r.json.id}`, { token: eve.token });
      ctx.precondition(read.status === 200, `could not read the created wallet: HTTP ${read.status}`);
      if (read.json?.balance !== "0.00")
        return ctx.fail(`a new wallet was created with balance ${read.json?.balance}`);
      if (r.json.id === chosenId) return ctx.fail("the client chose the new wallet's id");
    },
  },
} satisfies CheckModule;
