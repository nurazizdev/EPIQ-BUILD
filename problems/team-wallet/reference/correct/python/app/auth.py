"""Password hashing (scrypt, per-user salt) and HS256 tokens signed with the per-deployment APP_SECRET."""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import secrets
import time

SECRET = os.environ.get("APP_SECRET", "")
if len(SECRET) < 32:
    raise RuntimeError("APP_SECRET must be set (at least 32 characters)")
_KEY = SECRET.encode()

_N, _R, _P, _LEN = 2**14, 8, 1, 64


def _scrypt(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, dklen=_LEN, maxmem=64 * 1024 * 1024)


async def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = await asyncio.to_thread(_scrypt, password, salt)
    return f"scrypt${base64.b64encode(salt).decode()}${base64.b64encode(digest).decode()}"


async def verify_password(password: str, stored: str) -> bool:
    parts = stored.split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    salt, expected = base64.b64decode(parts[1]), base64.b64decode(parts[2])
    actual = await asyncio.to_thread(_scrypt, password, salt)
    return hmac.compare_digest(actual, expected)


# Equalises timing for unknown usernames (computed lazily on first use).
_dummy_hash: str | None = None


async def dummy_verify(password: str) -> None:
    global _dummy_hash
    if _dummy_hash is None:
        _dummy_hash = await hash_password(secrets.token_hex(16))
    await verify_password(password, _dummy_hash)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sign(signing_input: str) -> bytes:
    return hmac.new(_KEY, signing_input.encode(), hashlib.sha256).digest()


def issue_token(user_id: str) -> str:
    now = int(time.time())
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = _b64url(json.dumps({"sub": user_id, "iat": now, "exp": now + 3600}).encode())
    return f"{header}.{payload}.{_b64url(_sign(f'{header}.{payload}'))}"


def verify_token(token: str) -> str | None:
    """The user id of a valid, unexpired token, otherwise None."""
    parts = token.split(".")
    if len(parts) != 3:
        return None
    header, payload, signature = parts
    try:
        if json.loads(_b64url_decode(header)).get("alg") != "HS256":
            return None  # never accept "none" or algorithm confusion
        if not hmac.compare_digest(_b64url_decode(signature), _sign(f"{header}.{payload}")):
            return None
        claims = json.loads(_b64url_decode(payload))
    except (ValueError, TypeError, AttributeError):
        return None
    sub, exp = claims.get("sub"), claims.get("exp")
    if not isinstance(sub, str) or not isinstance(exp, int) or exp < time.time():
        return None
    return sub
