import type { CheckModule, HttpResponse } from "../../../../packages/checker-sdk/src/index.ts";
import { deposit, funded, newUser } from "../lib/api.ts";
import { timingOracle } from "../lib/timing.ts";

/**
 * Time-based payloads for numeric and quoted contexts. `{s}` is the sleep in seconds. Every payload sleeps
 * in an uncorrelated subquery or its own statement, so PostgreSQL runs the sleep once per query, not per
 * row: the delay stays near the requested seconds, well inside the 15 s request timeout.
 */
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

/**
 * Returns a description of the injection, or null. A payload counts only when its 3 s sleep delays the
 * answer and the same payload with a 0 s sleep is fast, twice in a row (lib/timing.ts), so a load spike or
 * a dropped connection is never mistaken for injection.
 */
async function timeBased(send: (payload: string) => Promise<HttpResponse>, where: string) {
  const hit = await timingOracle(send, VALUE_PAYLOADS);
  if (!hit) return null;
  return `${where}: "${hit.payload}" delayed the response every time (${hit.slowMs.map((ms) => `${ms} ms`).join(", ")}), and the same payload without the sleep was fast`;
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
        await timeBased(hist("cursor"), "cursor"),
        await timeBased(hist("limit"), "limit"),
        await timeBased(
          (payload) =>
            ctx.get(`/wallets/${encodeURIComponent(payload)}/transactions`, {
              token: alice.token,
              timeoutMs: 15_000,
            }),
          "wallet id",
        ),
        await timeBased(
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
        // A token for a wrong password is the proof; a bare 200 without one is not.
        if (r.status >= 200 && r.status < 300 && typeof r.json?.token === "string" && r.json.token.length > 0)
          return ctx.fail(`logged in with username ${JSON.stringify(username)} and a wrong password`);
      }
    },
  },
} satisfies CheckModule;
