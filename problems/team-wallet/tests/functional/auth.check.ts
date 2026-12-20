import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";

export default {
  meta: {
    id: "F1.auth.register-login",
    stage: "functional",
    group: "F1-auth",
    title: "Register, log in, and reject bad credentials",
    publicMessage:
      "Registration and login must follow the contract (201 on register, 200 + token on login, 401 on bad password).",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const username = ctx.rand("alice").slice(0, 32);
      const password = "correct-horse-battery";

      const reg = await ctx.post("/auth/register", { username, password });
      if (reg.status !== 201) return ctx.fail(`register returned ${reg.status}, expected 201`);
      if (reg.json?.username !== username || typeof reg.json?.id !== "string")
        return ctx.fail("register response must contain id and username");

      const dup = await ctx.post("/auth/register", { username, password });
      if (dup.status !== 409) return ctx.fail(`duplicate username returned ${dup.status}, expected 409`);

      const badName = await ctx.post("/auth/register", { username: "x", password });
      if (badName.status !== 400)
        return ctx.fail(`too-short username returned ${badName.status}, expected 400`);

      const ok = await ctx.post("/auth/login", { username, password });
      if (ok.status !== 200 || typeof ok.json?.token !== "string")
        return ctx.fail(`login returned ${ok.status}, expected 200 with token`);

      const wrong = await ctx.post("/auth/login", { username, password: "wrong-password" });
      if (wrong.status !== 401) return ctx.fail(`wrong password returned ${wrong.status}, expected 401`);

      const anon = await ctx.get("/wallets");
      if (anon.status !== 401)
        return ctx.fail(`unauthenticated GET /wallets returned ${anon.status}, expected 401`);

      const authed = await ctx.get("/wallets", { token: ok.json.token });
      if (authed.status !== 200 || !Array.isArray(authed.json))
        return ctx.fail(`GET /wallets with token returned ${authed.status}`);
    },
  },
} satisfies CheckModule;
