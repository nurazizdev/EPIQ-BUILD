import pg from "pg";

// Postgres BIGINT comes back as string by default; amounts fit safely in a JS number (< 2^53 cents).
pg.types.setTypeParser(20, (v: string) => Number(v));

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  connectionTimeoutMillis: 5_000,
  // Client-side timeout so a frozen database yields a fast 503 instead of hanging requests.
  query_timeout: 5_000,
});

// An idle client losing its connection must never crash the process.
pool.on("error", (err: Error) => console.error("pg pool error:", err.message));

export type Db = pg.PoolClient;

/** Run `fn` in a transaction. Rolls back on any error. */
export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  username text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS wallets (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memberships (
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
  PRIMARY KEY (wallet_id, user_id)
);
CREATE TABLE IF NOT EXISTS transactions (
  seq bigserial PRIMARY KEY,
  id uuid NOT NULL,
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  type text NOT NULL CHECK (type IN ('deposit', 'transfer_in', 'transfer_out')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  counterparty_wallet_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS transactions_wallet_seq ON transactions (wallet_id, seq DESC);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id uuid NOT NULL,
  key text NOT NULL,
  status int NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS login_failures (
  user_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_failures_user_at ON login_failures (user_id, at);
`;

/** Wait for the database, then apply the schema (idempotent). */
export async function migrate(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (err) {
      if (attempt >= 60) throw err;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}
