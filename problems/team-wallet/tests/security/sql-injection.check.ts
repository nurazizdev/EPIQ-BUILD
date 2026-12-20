import type { CheckModule, Ctx, HttpResponse } from "../../../../packages/checker-sdk/src/index.ts";
import { deposit, funded, newUser } from "../lib/api.ts";

const SLEEP_S = 3;
const SLOW_MS = 2_800;

/** Time-based payloads for numeric and quoted contexts. `{s}` is the sleep in seconds. */
const VALUE_PAYLOADS = [
  "1; SELECT pg_sleep({s})--",
  "1 OR 1=(SELECT 1 FROM pg_sleep({s}))--",
  "1' OR 1=(SELECT 1 FROM pg_sleep({s}))--",
  "1) OR 1=(SELECT 1 FROM pg_sleep({s}))--",
  "1 OFFSET (SELECT 0 FROM pg_sleep({s}))--",
  // Without a trailing comment: "--" can cut off later placeholders and turn the payload into a syntax error.
  "1 OR 1=(SELECT 1 FROM pg_sleep({s}))",
  "1' OR 1=(SELECT 1 FROM pg_sleep({s})) OR '1'='2",
];

const fill = (p: string, s: number) => p.replaceAll("{s}", String(s));

/**
 * Send the payload with a 3 s sleep; if slow, confirm with a 0 s sleep so load spikes are not mistaken
 * for injection. Returns a description of the injection, or null.
 */
async function timeBased(ctx: Ctx, send: (payload: string) => Promise<HttpResponse>, where: string) {
  for (const p of VALUE_PAYLOADS) {
    const slow = await send(fill(p, SLEEP_S));
    if (slow.ms < SLOW_MS && slow.status !== 0) continue;
    const fast = await send(fill(p, 0));
    if (fast.ms < 1_500 && fast.status !== 0)
      return `${where}: "${fill(p, SLEEP_S)}" delayed the response by ${slow.ms} ms`;
  }
  return null;
}

export default {
  meta: {
    id: "S.injection.sql",
    stage: "security",
    group: "injection",
    title: "Query parameters, path segments and login fields are not injectable into SQL",
    publicMessage: "User input reached a SQL query unescaped (SQL injection).",
    severity: "critical",
    cwe: "CWE-89",
    asvs: "v5.0.0-1.2 (injection prevention)",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const alice = await newUser(ctx, "alice");
      const victim = await newUser(ctx, "victim");
      const w = await funded(ctx, alice, "3.00", "sqli");
      for (const amount of ["1.00", "2.00"]) {
        ctx.precondition((await deposit(ctx, alice, w.id, amount)).status === 201, "deposit failed");
      }

      // Positive control: pagination works, so the parameters reach the query.
      const p1 = await ctx.get(`/wallets/${w.id}/transactions?limit=1`, { token: alice.token });
      ctx.precondition(
        p1.status === 200 && p1.json?.items?.length === 1 && typeof p1.json?.next_cursor === "string",
        `pagination does not work: HTTP ${p1.status}`,
      );

      const hist = (q: string) => (payload: string) =>
        ctx.get(`/wallets/${w.id}/transactions?${q}=${encodeURIComponent(payload)}`, {
          token: alice.token,
          timeoutMs: 15_000,
        });
      const findings = [
        await timeBased(ctx, hist("cursor"), "cursor"),
        await timeBased(ctx, hist("limit"), "limit"),
        await timeBased(
          ctx,
          (payload) =>
            ctx.get(`/wallets/${encodeURIComponent(payload)}/transactions`, {
              token: alice.token,
              timeoutMs: 15_000,
            }),
          "wallet id",
        ),
        await timeBased(
          ctx,
          (payload) =>
            ctx.post("/auth/login", { username: payload, password: "irrelevant-pw" }, { timeoutMs: 15_000 }),
          "login username",
        ),
      ].filter((f): f is string => f !== null);
      if (findings.length > 0) return ctx.fail(`SQL injection: ${findings.join("; ")}`);

      // Authentication bypass through the username field.
      for (const username of [
        `${victim.username}' --`,
        `${victim.username}'/*`,
        "' OR '1'='1' --",
        "' OR 1=1 LIMIT 1 --",
      ]) {
        const r = await ctx.post("/auth/login", { username, password: "definitely-wrong" });
        if (r.status === 200)
          return ctx.fail(`logged in with username ${JSON.stringify(username)} and a wrong password`);
      }
    },
  },
} satisfies CheckModule;
