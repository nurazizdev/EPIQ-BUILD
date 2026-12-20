import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser, newWallet } from "../lib/api.ts";

export default {
  meta: {
    id: "F2.wallets.lifecycle",
    stage: "functional",
    group: "F2-wallets",
    title: "Create, list, read wallets and share them with members",
    publicMessage: "Wallet creation, listing, reading and membership must follow the contract.",
    blocking: true,
    pretest: true,
  },
  phases: {
    async run(ctx) {
      const owner = await newUser(ctx, "owner");
      const friend = await newUser(ctx, "friend");

      const created = await ctx.post("/wallets", { name: "Trip to Samarkand" }, { token: owner.token });
      if (created.status !== 201) return ctx.fail(`POST /wallets returned ${created.status}, expected 201`);
      const w = created.json;
      if (
        w?.name !== "Trip to Samarkand" ||
        w?.balance !== "0.00" ||
        w?.role !== "owner" ||
        typeof w?.id !== "string"
      ) {
        return ctx.fail(
          `POST /wallets response must be {id, name, balance: "0.00", role: "owner"}, got ${created.text.slice(0, 200)}`,
        );
      }

      const empty = await ctx.post("/wallets", { name: "" }, { token: owner.token });
      if (empty.status !== 400) return ctx.fail(`empty wallet name returned ${empty.status}, expected 400`);

      const read = await ctx.get(`/wallets/${w.id}`, { token: owner.token });
      if (read.status !== 200 || read.json?.id !== w.id)
        return ctx.fail(`GET /wallets/{id} returned ${read.status}`);

      const missing = await ctx.get(`/wallets/00000000-0000-4000-8000-000000000000`, { token: owner.token });
      if (missing.status !== 404)
        return ctx.fail(`unknown wallet id returned ${missing.status}, expected 404`);

      const second = await newWallet(ctx, owner, "second");
      const list = await ctx.get("/wallets", { token: owner.token });
      const ids = Array.isArray(list.json) ? list.json.map((x: { id: string }) => x.id) : [];
      if (!ids.includes(w.id) || !ids.includes(second.id))
        return ctx.fail("GET /wallets does not list all of the user's wallets");

      const add = await ctx.post(
        `/wallets/${w.id}/members`,
        { username: friend.username, role: "member" },
        { token: owner.token },
      );
      if (add.status !== 201) return ctx.fail(`adding a member returned ${add.status}, expected 201`);
      const again = await ctx.post(
        `/wallets/${w.id}/members`,
        { username: friend.username, role: "viewer" },
        { token: owner.token },
      );
      if (again.status !== 409)
        return ctx.fail(`adding an existing member returned ${again.status}, expected 409`);
      const ghost = await ctx.post(
        `/wallets/${w.id}/members`,
        { username: ctx.rand("ghost"), role: "member" },
        { token: owner.token },
      );
      if (ghost.status !== 404)
        return ctx.fail(`adding an unknown username returned ${ghost.status}, expected 404`);

      const friendList = await ctx.get("/wallets", { token: friend.token });
      const shared = Array.isArray(friendList.json)
        ? friendList.json.find((x: { id: string }) => x.id === w.id)
        : undefined;
      if (!shared) return ctx.fail("a member does not see the shared wallet in GET /wallets");
      if (shared.role !== "member")
        return ctx.fail(`member's role is ${String(shared.role)}, expected "member"`);
    },
  },
} satisfies CheckModule;
