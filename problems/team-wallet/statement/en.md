# Team Wallet

A student club, a family, a startup team: they all share money. Build the **backend API for shared team
wallets**. People register, create wallets, invite each other, deposit money and move it between wallets.

This is real money as far as the judge is concerned. A correct-looking API that lets a stranger read your
balance, or that pays out twice when two requests arrive at once, is **not accepted**.

## What to build

An HTTP JSON API that follows [`contract/openapi.yaml`](../contract/openapi.yaml) exactly. In short:

- **Accounts.** `POST /auth/register` and `POST /auth/login`. Login returns a bearer token.
- **Wallets.** Any user can create a wallet and becomes its `owner`. The owner can add other users as
  `member` or `viewer`.
- **Roles.**

  | Action | owner | member | viewer | anyone else |
  |---|---|---|---|---|
  | See the wallet and its history | ✓ | ✓ | ✓ | `404` |
  | Deposit, transfer out | ✓ | ✓ | `403` | `404` |
  | Add members | ✓ | `403` | `403` | `404` |

- **Money.** Amounts are decimal strings (`"12.34"`), never floats. A wallet can never go below `0.00`,
  whatever happens. Deposits are simulated: no payment provider.
- **Idempotency.** Every deposit and transfer carries an `Idempotency-Key` header. Retrying with the same
  key must not move money twice. It returns the first response again.
- **History.** `GET /wallets/{id}/transactions` lists transactions newest first, with cursor pagination.

## Rules the judge enforces

Besides the contract, your API is attacked and stressed. Without giving away the hidden tests, expect at
least the following:

- **Authorization.** Every wallet endpoint checks the caller's membership and role, by id, every time.
- **Authentication.** Tokens can't be forged. Sign them with the `APP_SECRET` you are given, never a
  constant. Store passwords only as slow salted hashes (bcrypt, scrypt, argon2). After **10 failed logins
  for one account within 60 seconds**, return `429` for that account. Limit per account, not per IP: all
  judge traffic comes from one IP.
- **Concurrency.** Many requests can hit the same wallet at the same moment. Totals must always add up.
- **Durability.** Once you answered `201`, the money movement must survive your process being killed
  (`kill -9`) and restarted.
- **Failure handling.** If the database stalls, answer `503` (or another 5xx) quickly instead of hanging
  or crashing, and recover by yourself when it comes back. Malformed input gets `400`, never `500`.
- **Input handling.** Treat every field and query parameter as hostile. That includes the ones you didn't
  expect anyone to send.

## How your code runs

Submit a repository with a `compose.yaml` at its root that follows the **EPIQ Compose Profile**:

- A service named `app`, built from source (`build:` pointing at a directory of your repository), listening
  on port **8080** (`PORT` env var).
- Up to 3 runtime services. Optionally one service labelled `epiq.role: test` with your own tests (accepted,
  but the judge doesn't run it yet).
- No `image:`, `ports:`, `privileged`, custom networks, bind mounts or host access. No `env_file`, `extends`,
  `include`, `secrets` or `configs`.
- Plain YAML only: no `${…}` variables or any other `$` (the judge injects the environment at runtime), and
  no anchors merged with `<<`. Compose would resolve these itself, so the judge can't check them.
- Official language and OS base images only (`node`, `python`, `golang`, `eclipse-temurin`, `debian`, …).
  `COPY --from` may only name an earlier stage of the same Dockerfile. No parser directives (`# syntax=`)
  and no `# key=value` comments above the first `FROM`.
- **Don't run your own database.** The judge provides PostgreSQL 16. Your app connects as an ordinary user
  that owns its database, not as a superuser, so don't rely on superuser-only features (untrusted
  extensions, `COPY … PROGRAM`). The judge injects:

  | Variable | Meaning |
  |---|---|
  | `PORT` | Always `8080` |
  | `DATABASE_URL` | `postgres://…` connection string |
  | `APP_SECRET` | 64 random hex characters, different on every run |
  | `PUBLIC_BASE_URL` | The URL the judge uses to reach you |
  | `TZ` | `UTC` |

- `GET /health` returns `200` once you're ready. You have **90 seconds** after start.
- Dependencies are installed during the build (internet allowed, 10 minutes max). At runtime your app has
  **no internet access**.
- Resources: 2 vCPU and 4 GiB RAM in total. Your services share 3 GiB of it; the database has its own 512 MiB.

[`contract/compose.dev.yaml`](../contract/compose.dev.yaml) starts the same PostgreSQL locally, with the same kind of
user, so you can develop against what the judge provides.

## Judging

| Part | Points | How |
|---|---|---|
| Contract | — | 30 seconds of generated and malformed requests against every endpoint ([Schemathesis](https://schemathesis.io)). Every response must use a status code, content type and body shape that `openapi.yaml` lists, and no input may cause a `5xx`. A mismatch gives `CONTRACT_VIOLATION`, with a `curl` command that reproduces it. You can run Schemathesis against your app with the same contract locally. |
| Functional | 40 | Subtasks F1 auth (20), F2 wallets (20), F3 transfers (40), F4 history (20), scaled to 40. A subtask counts only if all of its checks pass. |
| Security | 30 | Weighted by severity: critical 10, high 6, medium 3, low 1 |
| Reliability | 15 | Concurrency, idempotency, durability, failure handling |
| Performance | 5 | 100 requests per second for 20 seconds: balance reads, transfers, history pages and logins. Requests keep arriving at that rate whether or not earlier ones have finished. p95 latency of everything except logins must stay under max(200 ms, 3 × the reference solution's p95 on the same hardware), and at most 1% of all requests may fail. Requests your app can't keep up with, and requests still unanswered when the test ends, count as failed. Logins are left out of the p95 because their speed depends on how strong your password hashing is, but they must not slow everything else down. Exceeding either gives `PERFORMANCE_LIMIT_EXCEEDED`. Points fall linearly from 5 at the latency limit to 0 at twice the limit. |
| Quality | 10 | **Not judged yet: every submission currently gets all 10 points.** Planned: static analysis, dependency vulnerabilities and secrets in the repository. |

**Run the contract check yourself.** Install [Schemathesis](https://schemathesis.io) exactly
(`pip install schemathesis==4.36.4`) and start your app. Then set up what the judge sets up: register a
user, log in, create two wallets, and deposit `1000.00` into the first one (with an `Idempotency-Key`).
List the funded wallet first in `EPIQ_WALLETS`, and run what the judge runs:

```sh
SCHEMATHESIS_HOOKS=contract/schemathesis_hooks.py EPIQ_WALLETS=<wallet-id>,<wallet-id> \
schemathesis run contract/openapi.yaml -u http://localhost:8080 -H "Authorization: Bearer <token>" \
  -c not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance \
  --phases examples,coverage,fuzzing -n 40 --seed 20261219 --max-time 30 -w 1 --generation-deterministic \
  --request-timeout 10
```

The hook gives every request a fresh `Idempotency-Key`. Without it, Schemathesis reuses keys across
endpoints, and a correct replay looks like a schema violation.

**ACCEPTED** means every blocking check passed: no proven security breach, no reliability failure, no wrong
behaviour. Otherwise you get the most important failing verdict, for example `SECURITY_BREACH (CWE-639)`.
During a contest you see pretest results only. The full hidden suite runs after the contest ends.
