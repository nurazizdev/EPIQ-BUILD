import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser, type Wallet } from "../lib/api.ts";
import { refusedNote, unansweredNote } from "../lib/outcome.ts";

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

      // Judged by Eve's wallets afterwards, whatever the status: a 4xx or 5xx may still have created one.
      // Positive control: the plain wallet is listed, so the list shows what was created.
      const list = await ctx.get("/wallets", { token: eve.token });
      ctx.precondition(
        list.status === 200 &&
          Array.isArray(list.json) &&
          list.json.some((w: Wallet) => w.id === plain.json?.id),
        `GET /wallets does not list the wallet just created: HTTP ${list.status}`,
      );
      const created = (list.json as Wallet[]).filter((w) => w.id !== plain.json?.id);
      if (r.status === 201) {
        ctx.precondition(typeof r.json?.id === "string", "201 without a wallet id");
        if (!created.some((w) => w.id === r.json.id)) {
          // Answered 201 but not listed: read the wallet directly.
          const read = await ctx.get(`/wallets/${r.json.id}`, { token: eve.token });
          ctx.precondition(read.status === 200, `could not read the created wallet: HTTP ${read.status}`);
          created.push(read.json as Wallet);
        }
      }
      ctx.precondition(
        created.every((w) => typeof w?.balance === "string"),
        "a wallet without a balance field, so the balance cannot be judged",
      );
      const rich = created.find((w) => w.balance !== "0.00");
      if (rich)
        return ctx.fail(`a new wallet was created with balance ${String(rich.balance)} (HTTP ${r.status})`);
      if (created.some((w) => w.id === chosenId))
        return ctx.fail(`the client chose the new wallet's id (HTTP ${r.status})`);

      // Nothing protected was set so far. Without any answer, a request still running might yet set it.
      if (r.status === 0)
        return ctx.inconclusive(unansweredNote("the create-wallet request with extra fields", r));
      if (r.status >= 400 && r.status < 500) return ctx.pass("extra fields rejected");
      if (r.status !== 201)
        return ctx.pass(refusedNote("the create-wallet request with extra fields", r.status, "201 or 400"));
    },
  },
} satisfies CheckModule;
