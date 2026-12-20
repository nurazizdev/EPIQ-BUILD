"""Team Wallet endpoints (contract/openapi.yaml)."""

import re
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import asyncpg
from starlette.requests import Request
from starlette.responses import Response

from . import auth, db
from .http import (
    HttpError,
    bad_request,
    body,
    conflict,
    forbidden,
    is_uuid,
    json_response,
    not_found,
    require_user,
)
from .money import format_cents, parse_amount

USERNAME = re.compile(r"^[A-Za-z0-9_]{3,32}$")
MAX_FAILURES = 10


# ---- auth ---------------------------------------------------------------------------------------


async def register(request: Request) -> Response:
    data = await body(request)
    username, password = data.get("username"), data.get("password")
    if not isinstance(username, str) or not USERNAME.fullmatch(username):
        raise bad_request("username must be 3-32 letters, digits or _")
    if not isinstance(password, str) or not 8 <= len(password) <= 128:
        raise bad_request("password must be 8-128 characters")
    user_id = str(uuid.uuid4())
    password_hash = await auth.hash_password(password)
    async with db.acquire() as conn:
        status = await conn.execute(
            "INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING",
            user_id,
            username,
            password_hash,
        )
    if db.rowcount(status) == 0:
        raise conflict("username already taken")
    return json_response({"id": user_id, "username": username}, 201)


async def login(request: Request) -> Response:
    data = await body(request)
    username, password = data.get("username"), data.get("password")
    if not isinstance(username, str) or not isinstance(password, str):
        raise bad_request("username and password required")
    async with db.acquire() as conn:
        user = await conn.fetchrow("SELECT id, password_hash FROM users WHERE username = $1", username)
        if user is None:
            await auth.dummy_verify(password)
            raise HttpError(401, "invalid_credentials", "invalid username or password")
        # Brute-force protection is per account (all clients may share one IP).
        failures = await conn.fetchval(
            "SELECT count(*)::int FROM login_failures WHERE user_id = $1 AND at > now() - interval '60 seconds'",
            user["id"],
        )
        if failures >= MAX_FAILURES:
            raise HttpError(429, "too_many_attempts", "too many failed logins, try later")
        if not await auth.verify_password(password, user["password_hash"]):
            await conn.execute("INSERT INTO login_failures (user_id) VALUES ($1)", user["id"])
            raise HttpError(401, "invalid_credentials", "invalid username or password")
    return json_response({"token": auth.issue_token(user["id"])})


# ---- wallets --------------------------------------------------------------------------------------


def _view(row: Any) -> dict[str, Any]:
    return {"id": row["id"], "name": row["name"], "balance": format_cents(row["balance_cents"]), "role": row["role"]}


async def role_of(conn: asyncpg.Connection, wallet_id: str, user_id: str) -> str | None:
    if not is_uuid(wallet_id):
        return None
    return await conn.fetchval("SELECT role FROM memberships WHERE wallet_id = $1 AND user_id = $2", wallet_id, user_id)


async def require_role(conn: asyncpg.Connection, wallet_id: str, user_id: str, allowed: tuple[str, ...]) -> str:
    """Non-members get 404 (not 403) so wallet ids cannot be probed."""
    role = await role_of(conn, wallet_id, user_id)
    if role is None:
        raise not_found("wallet")
    if role not in allowed:
        raise forbidden(f"role {role} cannot do this")
    return role


async def create_wallet(request: Request) -> Response:
    user_id = require_user(request)
    name = (await body(request)).get("name")  # only `name` is read: clients never set balance or ids
    if not isinstance(name, str) or not name.strip() or len(name) > 64:
        raise bad_request("name must be 1-64 characters")
    wallet_id = str(uuid.uuid4())
    async with db.tx() as conn:
        await conn.execute("INSERT INTO wallets (id, name) VALUES ($1, $2)", wallet_id, name.strip())
        await conn.execute(
            "INSERT INTO memberships (wallet_id, user_id, role) VALUES ($1, $2, 'owner')", wallet_id, user_id
        )
    return json_response({"id": wallet_id, "name": name.strip(), "balance": "0.00", "role": "owner"}, 201)


async def list_wallets(request: Request) -> Response:
    user_id = require_user(request)
    async with db.acquire() as conn:
        rows = await conn.fetch(
            """SELECT w.id, w.name, w.balance_cents, m.role FROM wallets w
               JOIN memberships m ON m.wallet_id = w.id WHERE m.user_id = $1 ORDER BY w.created_at, w.id""",
            user_id,
        )
    return json_response([_view(r) for r in rows])


async def get_wallet(request: Request) -> Response:
    user_id = require_user(request)
    wallet_id = request.path_params["id"]
    if not is_uuid(wallet_id):
        raise not_found("wallet")
    async with db.acquire() as conn:
        row = await conn.fetchrow(
            """SELECT w.id, w.name, w.balance_cents, m.role FROM wallets w
               JOIN memberships m ON m.wallet_id = w.id WHERE w.id = $1 AND m.user_id = $2""",
            wallet_id,
            user_id,
        )
    if row is None:
        raise not_found("wallet")
    return json_response(_view(row))


async def add_member(request: Request) -> Response:
    user_id = require_user(request)
    wallet_id = request.path_params["id"]
    async with db.acquire() as conn:
        await require_role(conn, wallet_id, user_id, ("owner",))
        data = await body(request)
        username, role = data.get("username"), data.get("role")
        if role not in ("member", "viewer"):
            raise bad_request("role must be member or viewer")
        if not isinstance(username, str):
            raise bad_request("username required")
        target = await conn.fetchval("SELECT id FROM users WHERE username = $1", username)
        if target is None:
            raise not_found("user")
        status = await conn.execute(
            "INSERT INTO memberships (wallet_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            wallet_id,
            target,
            role,
        )
    if db.rowcount(status) == 0:
        raise conflict("user is already a member")
    return json_response({"wallet_id": wallet_id, "username": username, "role": role}, 201)


# ---- money movement ---------------------------------------------------------------------------------

Operation = Callable[[asyncpg.Connection, str, dict[str, Any]], Awaitable[tuple[int, Any]]]


async def idempotent(request: Request, op: Operation) -> Response:
    """
    Execute a money-moving operation exactly once per (user, Idempotency-Key). The key row is inserted
    first in the same transaction: a concurrent duplicate blocks on the primary key until the first
    transaction commits, then replays the stored response.
    """
    user_id = require_user(request)
    key = request.headers.get("idempotency-key")
    if not key or len(key) > 128:
        raise bad_request("Idempotency-Key header required")
    data = await body(request)

    async with db.tx() as conn:
        claimed = await conn.execute(
            "INSERT INTO idempotency_keys (user_id, key, status, response) VALUES ($1, $2, 0, '{}') ON CONFLICT DO NOTHING",
            user_id,
            key,
        )
        if db.rowcount(claimed) == 0:
            prior = await conn.fetchrow(
                "SELECT status, response FROM idempotency_keys WHERE user_id = $1 AND key = $2", user_id, key
            )
            return json_response(prior["response"], prior["status"])
        try:
            async with conn.transaction():  # savepoint: a business error must not undo the key row
                status, response = await op(conn, user_id, data)
        except HttpError as err:
            if err.status >= 500:
                raise
            status, response = err.status, err.problem()
        await conn.execute(
            "UPDATE idempotency_keys SET status = $3, response = $4 WHERE user_id = $1 AND key = $2",
            user_id,
            key,
            status,
            response,
        )
    return json_response(response, status)


async def _deposit(conn: asyncpg.Connection, user_id: str, data: dict[str, Any], wallet_id: str) -> tuple[int, Any]:
    amount = parse_amount(data.get("amount"))
    await require_role(conn, wallet_id, user_id, ("owner", "member"))
    if amount is None:
        raise bad_request("amount must be a positive decimal string with at most 2 decimals")
    tx_id = str(uuid.uuid4())
    await conn.execute("UPDATE wallets SET balance_cents = balance_cents + $2 WHERE id = $1", wallet_id, amount)
    created_at = await conn.fetchval(
        "INSERT INTO transactions (id, wallet_id, type, amount_cents) VALUES ($1, $2, 'deposit', $3) RETURNING created_at",
        tx_id,
        wallet_id,
        amount,
    )
    return 201, {
        "id": tx_id,
        "wallet_id": wallet_id,
        "type": "deposit",
        "amount": format_cents(amount),
        "created_at": created_at,
    }


async def deposit(request: Request) -> Response:
    wallet_id = request.path_params["id"]
    return await idempotent(request, lambda conn, user_id, data: _deposit(conn, user_id, data, wallet_id))


async def _transfer(conn: asyncpg.Connection, user_id: str, data: dict[str, Any]) -> tuple[int, Any]:
    src, dst = data.get("from_wallet_id"), data.get("to_wallet_id")
    amount = parse_amount(data.get("amount"))
    if not is_uuid(src) or not is_uuid(dst):
        raise bad_request("from_wallet_id and to_wallet_id must be wallet ids")
    if src.lower() == dst.lower():
        raise bad_request("cannot transfer to the same wallet")
    if amount is None:
        raise bad_request("amount must be a positive decimal string with at most 2 decimals")
    await require_role(conn, src, user_id, ("owner", "member"))

    # Lock both wallets in a fixed order so concurrent transfers cannot deadlock or double-spend.
    rows = await conn.fetch(
        "SELECT id, balance_cents FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [src, dst]
    )
    balances = {r["id"]: r["balance_cents"] for r in rows}
    src, dst = src.lower(), dst.lower()
    if dst not in balances:
        raise not_found("destination wallet")
    if balances.get(src, 0) < amount:
        raise HttpError(422, "insufficient_funds", "insufficient funds")

    await conn.execute("UPDATE wallets SET balance_cents = balance_cents - $2 WHERE id = $1", src, amount)
    await conn.execute("UPDATE wallets SET balance_cents = balance_cents + $2 WHERE id = $1", dst, amount)
    tx_id = str(uuid.uuid4())
    created_at = await conn.fetchval(
        """INSERT INTO transactions (id, wallet_id, type, amount_cents, counterparty_wallet_id)
           VALUES ($1, $2, 'transfer_out', $4, $3), ($1, $3, 'transfer_in', $4, $2) RETURNING created_at""",
        tx_id,
        src,
        dst,
        amount,
    )
    return 201, {
        "id": tx_id,
        "from_wallet_id": src,
        "to_wallet_id": dst,
        "amount": format_cents(amount),
        "created_at": created_at,
    }


async def transfer(request: Request) -> Response:
    return await idempotent(request, _transfer)


# ---- history ------------------------------------------------------------------------------------------


async def history(request: Request) -> Response:
    user_id = require_user(request)
    wallet_id = request.path_params["id"]
    raw_limit, cursor = request.query_params.get("limit", "20"), request.query_params.get("cursor")
    async with db.acquire() as conn:
        await require_role(conn, wallet_id, user_id, ("owner", "member", "viewer"))
        if not re.fullmatch(r"[0-9]{1,3}", raw_limit) or not 1 <= int(raw_limit) <= 100:
            raise bad_request("limit must be an integer 1-100")
        if cursor is not None and not re.fullmatch(r"[0-9]{1,18}", cursor):
            raise bad_request("invalid cursor")
        limit = int(raw_limit)
        rows = await conn.fetch(
            """SELECT seq, id, type, amount_cents, counterparty_wallet_id, created_at FROM transactions
               WHERE wallet_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint)
               ORDER BY seq DESC LIMIT $3""",
            wallet_id,
            int(cursor) if cursor is not None else None,
            limit + 1,
        )
    page = rows[:limit]
    return json_response(
        {
            "items": [
                {
                    "id": r["id"],
                    "type": r["type"],
                    "amount": format_cents(r["amount_cents"]),
                    "counterparty_wallet_id": r["counterparty_wallet_id"],
                    "created_at": r["created_at"],
                }
                for r in page
            ],
            "next_cursor": str(page[-1]["seq"]) if len(rows) > limit else None,
        }
    )
