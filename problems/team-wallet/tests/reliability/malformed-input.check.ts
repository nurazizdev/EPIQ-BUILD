import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";
import { newUser, newWallet } from "../lib/api.ts";

export default {
  meta: {
    id: "R.input.malformed",
    stage: "reliability",
    group: "input-handling",
    title: "Malformed, oversized or mistyped requests get 4xx, never 5xx or a crash",
    publicMessage: "A malformed request caused a server error or crashed the app.",
    severity: "medium",
    cwe: "CWE-20",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const w = await newWallet(ctx, alice, "fuzz");
      const json = { "content-type": "application/json" };
      const key = () => ({ ...json, "idempotency-key": ctx.rand("k") });
      const auth = alice.token;

      const cases: {
        name: string;
        method: string;
        path: string;
        body: string;
        headers: Record<string, string>;
        token?: string;
        /** Larger than any sensible body limit. */
        oversized?: boolean;
      }[] = [
        {
          name: "truncated JSON on login",
          method: "POST",
          path: "/auth/login",
          body: '{"username": "a',
          headers: json,
        },
        {
          name: "JSON null on register",
          method: "POST",
          path: "/auth/register",
          body: "null",
          headers: json,
        },
        {
          name: "JSON array on wallet create",
          method: "POST",
          path: "/wallets",
          body: "[]",
          headers: json,
          token: auth,
        },
        {
          name: "JSON string on transfer",
          method: "POST",
          path: "/transfers",
          body: '"x"',
          headers: key(),
          token: auth,
        },
        {
          name: "number amount",
          method: "POST",
          path: `/wallets/${w.id}/deposits`,
          body: '{"amount": 5}',
          headers: key(),
          token: auth,
        },
        {
          name: "object amount",
          method: "POST",
          path: `/wallets/${w.id}/deposits`,
          body: '{"amount": {"$gt": 0}}',
          headers: key(),
          token: auth,
        },
        {
          name: "huge amount",
          method: "POST",
          path: `/wallets/${w.id}/deposits`,
          body: `{"amount": "${"9".repeat(400)}"}`,
          headers: key(),
          token: auth,
        },
        {
          name: "array username",
          method: "POST",
          path: "/auth/login",
          body: '{"username": ["a"], "password": "x"}',
          headers: json,
        },
        {
          name: "text/plain body",
          method: "POST",
          path: "/wallets",
          body: "name=x",
          headers: { "content-type": "text/plain" },
          token: auth,
        },
        {
          name: "2 MB body",
          method: "POST",
          path: "/wallets",
          body: `{"name": "${"a".repeat(2 * 1024 * 1024)}"}`,
          headers: json,
          token: auth,
          oversized: true,
        },
        {
          name: "non-UUID wallet id",
          method: "GET",
          path: "/wallets/not-a-uuid",
          body: "",
          headers: {},
          token: auth,
        },
        {
          name: "garbage bearer token",
          method: "GET",
          path: "/wallets",
          body: "",
          headers: {},
          token: "a.b.c",
        },
        {
          name: "negative limit",
          method: "GET",
          path: `/wallets/${w.id}/transactions?limit=-5`,
          body: "",
          headers: {},
          token: auth,
        },
        {
          name: "huge cursor",
          method: "GET",
          path: `/wallets/${w.id}/transactions?cursor=${"9".repeat(80)}`,
          body: "",
          headers: {},
          token: auth,
        },
      ];

      for (const c of cases) {
        const r = await ctx.request(c.method, c.path, {
          headers: c.headers,
          ...(c.body ? { body: c.body } : {}),
          ...(c.token ? { token: c.token } : {}),
        });
        if (r.status === 0) {
          // A server may answer 413 and close the socket before an oversized upload finishes (RFC 9110
          // allows it); the client then sees a reset instead of the status. That is a rejection, not a
          // crash, as long as it was quick and the app answers right after.
          const rejectedEarly =
            c.oversized && !/timeout/i.test(r.text) && (await ctx.get("/health")).status === 200;
          if (rejectedEarly) continue;
          return ctx.fail(`${c.name}: the connection failed (${r.text.slice(0, 120)})`);
        }
        if (r.status >= 500) return ctx.fail(`${c.name}: HTTP ${r.status}; malformed input must get a 4xx`);
      }

      const health = await ctx.get("/health");
      if (health.status !== 200)
        return ctx.fail(`after malformed requests GET /health returned ${health.status}`);
    },
  },
} satisfies CheckModule;
