"""Money is integer cents end to end. Never floats."""

import re
from typing import Any

AMOUNT = re.compile(r"^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$")
MAX_AMOUNT_CENTS = 100_000_000  # 1,000,000.00


def parse_amount(value: Any) -> int | None:
    """A positive decimal string with at most 2 decimals, as cents; None if invalid."""
    if not isinstance(value, str) or not AMOUNT.fullmatch(value):
        return None
    whole, _, frac = value.partition(".")
    cents = int(whole) * 100 + int(frac.ljust(2, "0") or "0")
    if cents <= 0 or cents > MAX_AMOUNT_CENTS:
        return None
    return cents


def format_cents(cents: int) -> str:
    return f"{cents // 100}.{cents % 100:02d}"
