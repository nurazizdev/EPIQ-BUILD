"""Schemathesis hooks for C.contract.openapi (public: the judge runs exactly this file), loaded with
SCHEMATHESIS_HOOKS=<this file>.

The contract stage judges response shapes and status codes. Idempotency and authorization have their own
checks. Two adjustments keep the fuzzer on its job:

- Every request gets a fresh Idempotency-Key whenever the generated one is valid. Generated keys repeat
  across operations, and a correct app then replays its first response for a different endpoint. That's
  allowed behaviour, but it reads as a schema violation here.
- About half of the generated wallet ids are swapped for real wallets owned by the fuzzing user
  (EPIQ_WALLETS). Success responses (200/201) then get schema-checked too, not only the 404s.
"""

import os
import uuid
import zlib

import schemathesis

WALLETS = [w for w in os.environ.get("EPIQ_WALLETS", "").split(",") if w]
WALLET_FIELDS = ("from_wallet_id", "to_wallet_id")


def _wallet(value):
    """Deterministic, so a run with the same --seed sends the same requests."""
    if not WALLETS or not isinstance(value, str):
        return value
    h = zlib.crc32(value.encode("utf-8", "surrogatepass"))
    return WALLETS[(h >> 1) % len(WALLETS)] if h % 2 == 0 else value


@schemathesis.hook
def before_call(context, case, kwargs):
    key = case.headers.get("Idempotency-Key") if case.headers else None
    if isinstance(key, str) and 1 <= len(key) <= 128:
        case.headers["Idempotency-Key"] = f"sx-{uuid.uuid4()}"
    if case.path_parameters and "id" in case.path_parameters:
        case.path_parameters["id"] = _wallet(case.path_parameters["id"])
    if isinstance(case.body, dict):
        for field in WALLET_FIELDS:
            if field in case.body:
                case.body[field] = _wallet(case.body[field])
