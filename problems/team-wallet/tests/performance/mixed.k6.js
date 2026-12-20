// k6 workload for P.load.mixed (run by load.check.ts inside the tester; not a Node module).
// 20 virtual users, each with its own user and two funded wallets, so requests never contend on the same
// rows across users and business errors (422 insufficient funds) cannot occur in a correct app:
//   50% GET /wallets/{id}      balance
//   25% POST /transfers         0.01 back and forth between the user's two wallets
//   15% GET  .../transactions   one history page
//   10% POST /auth/login        real logins: password hashing is part of the load
import http from "k6/http";

const BASE = __ENV.BASE_URL;
const EXTRA = JSON.parse(__ENV.EXTRA_HEADERS || "{}");
const USERS = Number(__ENV.USERS || 20);
const RUN = __ENV.RUN_TAG || "run";

export const options = {
  vus: Number(__ENV.VUS || 20),
  duration: __ENV.DURATION || "20s",
  // Judged in load.check.ts against the SLO the judge provides; k6 itself never fails the run.
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  // Always-true thresholds: they only make k6 compute these scenario-only sub-metrics (no setup traffic).
  thresholds: {
    "http_req_duration{scenario:default}": ["max>=0"],
    "http_req_failed{scenario:default}": ["rate>=0"],
    "http_reqs{scenario:default}": ["count>=0"],
  },
  setupTimeout: "60s",
};

const json = (token, extra = {}) => ({
  headers: {
    ...EXTRA,
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  },
});

function must(res, what) {
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`setup: ${what} returned HTTP ${res.status}: ${String(res.body).slice(0, 200)}`);
  }
  return res.json();
}

export function setup() {
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const username = `load_${RUN}_${i}`;
    const password = `pw-${RUN}-${i}-correct-horse`;
    must(http.post(`${BASE}/auth/register`, JSON.stringify({ username, password }), json()), "register");
    const { token } = must(
      http.post(`${BASE}/auth/login`, JSON.stringify({ username, password }), json()),
      "login",
    );
    const a = must(http.post(`${BASE}/wallets`, JSON.stringify({ name: "a" }), json(token)), "create wallet");
    const b = must(http.post(`${BASE}/wallets`, JSON.stringify({ name: "b" }), json(token)), "create wallet");
    // Fund both wallets: transfer direction is effectively random per request (only some iterations
    // transfer), so either wallet must be able to pay 0.01 thousands of times.
    for (const w of [a, b]) {
      must(
        http.post(
          `${BASE}/wallets/${w.id}/deposits`,
          JSON.stringify({ amount: "1000.00" }),
          json(token, { "idempotency-key": `dep-${RUN}-${i}-${w.id}` }),
        ),
        "deposit",
      );
    }
    users.push({ username, password, token, a: a.id, b: b.id });
  }
  return { users };
}

export default function (data) {
  const u = data.users[(__VU - 1) % data.users.length];
  const r = Math.random();
  if (r < 0.5) {
    http.get(`${BASE}/wallets/${u.a}`, json(u.token));
  } else if (r < 0.75) {
    // Either direction: both wallets hold 1000.00, far more than a 20 s run can move at 0.01.
    const [from, to] = __ITER % 2 === 0 ? [u.a, u.b] : [u.b, u.a];
    http.post(
      `${BASE}/transfers`,
      JSON.stringify({ from_wallet_id: from, to_wallet_id: to, amount: "0.01" }),
      json(u.token, { "idempotency-key": `t-${RUN}-${__VU}-${__ITER}` }),
    );
  } else if (r < 0.9) {
    http.get(`${BASE}/wallets/${u.a}/transactions?limit=20`, json(u.token));
  } else {
    http.post(`${BASE}/auth/login`, JSON.stringify({ username: u.username, password: u.password }), json());
  }
}

// Written for load.check.ts (stable k6 API; verified on k6 v2.4: "{scenario:default}" sub-metrics exclude
// setup() traffic). Values live under metrics[name].values.
export function handleSummary(data) {
  return { [__ENV.SUMMARY_PATH]: JSON.stringify({ metrics: data.metrics }) };
}
