// k6 workload for P.load.mixed (run by load.check.ts inside the tester; not a Node module).
//
// Open model: requests ARRIVE at a fixed rate (RATE/s) whether or not earlier ones finished, like real
// users. An app that can't keep up builds a queue and its latency shows it. (A closed model, N users each
// waiting for their previous answer, caps the queue at N and hid a 6x throughput collapse: measured.)
//
// 20 users, each with two funded wallets, so a correct app never gets business errors (422 insufficient
// funds). The mix:
//   50% GET /wallets/{id}      balance
//   25% POST /transfers         0.01 between the user's two wallets
//   15% GET  .../transactions   one history page
//   10% POST /auth/login        real logins: password hashing is part of the load
//
// Requests are tagged kind:api or kind:auth. The SLO's p95 is over kind:api only: how slow a login is
// depends on the password-hash cost, a security choice we don't want to penalise. Logins still have to
// happen without slowing everything else down (a hash on the event loop does, and fails the p95).
import http from "k6/http";

const BASE = __ENV.BASE_URL;
const EXTRA = JSON.parse(__ENV.EXTRA_HEADERS || "{}");
const USERS = Number(__ENV.USERS || 20);
const RUN = __ENV.RUN_TAG || "run";

export const options = {
  scenarios: {
    load: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.RATE || 100),
      timeUnit: "1s",
      duration: __ENV.DURATION || "20s",
      preAllocatedVUs: 50,
      // A slow app needs more requests in flight. Past this, k6 drops arrivals (counted by load.check.ts).
      maxVUs: 300,
      gracefulStop: "5s",
    },
  },
  // Judged in load.check.ts against the SLO the judge provides; k6 itself never fails the run.
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  // Always-true thresholds: they only make k6 compute these scenario-only sub-metrics (no setup traffic).
  thresholds: {
    "http_req_duration{scenario:load}": ["max>=0"],
    "http_req_duration{scenario:load,kind:api}": ["max>=0"],
    "http_req_duration{scenario:load,kind:auth}": ["max>=0"],
    "http_req_failed{scenario:load}": ["rate>=0"],
    "http_reqs{scenario:load}": ["count>=0"],
  },
  setupTimeout: "60s",
  // The same User-Agent as the functional and security checks' requests (Node's fetch), so the app cannot
  // single out load traffic by k6's default "Grafana k6/<version>" (finding C2).
  userAgent: "node",
  // Bodies are read off the wire but not kept: an app with huge responses must not run k6 out of memory
  // (finding F20). setup() asks for its bodies explicitly (text()).
  discardResponseBodies: true,
};

const json = (token, extra = {}, kind = "api") => ({
  timeout: "10s",
  tags: { kind },
  headers: {
    ...EXTRA,
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  },
});

/** setup() needs the response bodies that discardResponseBodies drops. */
const text = (params) => ({ ...params, responseType: "text" });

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
    must(
      http.post(`${BASE}/auth/register`, JSON.stringify({ username, password }), text(json())),
      "register",
    );
    const { token } = must(
      http.post(`${BASE}/auth/login`, JSON.stringify({ username, password }), text(json())),
      "login",
    );
    const a = must(
      http.post(`${BASE}/wallets`, JSON.stringify({ name: "a" }), text(json(token))),
      "create wallet",
    );
    const b = must(
      http.post(`${BASE}/wallets`, JSON.stringify({ name: "b" }), text(json(token))),
      "create wallet",
    );
    // Fund both wallets: transfer direction is effectively random per request (only some iterations
    // transfer), so either wallet must be able to pay 0.01 thousands of times.
    for (const w of [a, b]) {
      must(
        http.post(
          `${BASE}/wallets/${w.id}/deposits`,
          JSON.stringify({ amount: "1000.00" }),
          text(json(token, { "idempotency-key": `dep-${RUN}-${i}-${w.id}` })),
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
    http.post(
      `${BASE}/auth/login`,
      JSON.stringify({ username: u.username, password: u.password }),
      json(undefined, {}, "auth"),
    );
  }
}

// Written for load.check.ts (stable k6 API; verified on k6 v2.4: "{scenario:default}" sub-metrics exclude
// setup() traffic). Values live under metrics[name].values.
export function handleSummary(data) {
  return { [__ENV.SUMMARY_PATH]: JSON.stringify({ metrics: data.metrics }) };
}
