"""PostgreSQL access (asyncpg). Integer cents end to end; every statement has a 5 s timeout."""

import asyncio
import json
import os
from contextlib import asynccontextmanager

import asyncpg

from .http import dumps

SCHEMA = """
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
"""

TIMEOUT_S = 5

_pool: asyncpg.Pool | None = None


async def _init_connection(conn: asyncpg.Connection) -> None:
    # Same serializer as the HTTP layer, so replayed idempotent responses are byte-identical in shape.
    await conn.set_type_codec("jsonb", encoder=dumps, decoder=json.loads, schema="pg_catalog")
    # uuid columns come back as str, like in the JSON API.
    await conn.set_type_codec("uuid", encoder=str, decoder=str, schema="pg_catalog", format="text")


async def connect() -> None:
    """Wait for the database (up to 60 s), then apply the schema (idempotent)."""
    global _pool
    for attempt in range(60):
        try:
            _pool = await asyncpg.create_pool(
                os.environ["DATABASE_URL"],
                min_size=1,
                max_size=20,
                timeout=TIMEOUT_S,
                command_timeout=TIMEOUT_S,
                init=_init_connection,
            )
            async with _pool.acquire() as conn:
                await conn.execute(SCHEMA)
            return
        except (OSError, asyncpg.PostgresError, asyncio.TimeoutError):
            if _pool is not None:
                _pool.terminate()
                _pool = None
            if attempt == 59:
                raise
            await asyncio.sleep(1)


async def close() -> None:
    if _pool is not None:
        await _pool.close()


def pool() -> asyncpg.Pool:
    assert _pool is not None, "database not connected"
    return _pool


@asynccontextmanager
async def acquire():
    async with pool().acquire(timeout=TIMEOUT_S) as conn:
        yield conn


@asynccontextmanager
async def tx():
    """A connection inside a transaction; rolls back on any error."""
    async with pool().acquire(timeout=TIMEOUT_S) as conn:
        async with conn.transaction():
            yield conn


def rowcount(status: str) -> int:
    """asyncpg returns command tags like 'INSERT 0 1'."""
    try:
        return int(status.rsplit(" ", 1)[-1])
    except ValueError:
        return 0
