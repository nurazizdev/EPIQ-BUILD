"""HTTP helpers: problem+json errors, JSON bodies, bearer auth."""

import json
import re
from datetime import datetime
from typing import Any

from starlette.requests import Request
from starlette.responses import Response

from . import auth

MAX_BODY = 64 * 1024
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)


class HttpError(Exception):
    def __init__(self, status: int, type_: str, message: str):
        super().__init__(message)
        self.status = status
        self.type = type_
        self.message = message

    def problem(self) -> dict[str, Any]:
        return {"type": self.type, "title": self.message, "status": self.status}


def bad_request(message: str) -> HttpError:
    return HttpError(400, "invalid_request", message)


def not_found(what: str) -> HttpError:
    return HttpError(404, "not_found", f"{what} not found")


def forbidden(message: str) -> HttpError:
    return HttpError(403, "forbidden", message)


def conflict(message: str) -> HttpError:
    return HttpError(409, "conflict", message)


def _default(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat().replace("+00:00", "Z")
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def dumps(data: Any) -> str:
    return json.dumps(data, default=_default, separators=(",", ":"))


def json_response(data: Any, status: int = 200) -> Response:
    media = "application/problem+json" if status >= 400 else "application/json"
    return Response(dumps(data), status_code=status, media_type=media)


def problem_response(err: HttpError) -> Response:
    return json_response(err.problem(), err.status)


async def body(request: Request) -> dict[str, Any]:
    """The request's JSON object body. Size, media type, syntax and shape are all checked."""
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > MAX_BODY:
        raise HttpError(413, "payload_too_large", "request body too large")
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BODY:
            raise HttpError(413, "payload_too_large", "request body too large")
    if not request.headers.get("content-type", "").split(";")[0].strip().lower().endswith("json"):
        raise HttpError(415, "unsupported_media_type", "Content-Type must be application/json")
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise bad_request("malformed JSON") from None
    if not isinstance(data, dict):
        raise bad_request("JSON object body required")
    return data


def require_user(request: Request) -> str:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    user_id = auth.verify_token(token.strip()) if scheme.lower() == "bearer" else None
    if user_id is None:
        raise HttpError(401, "unauthorized", "valid bearer token required")
    return user_id


def is_uuid(value: Any) -> bool:
    return isinstance(value, str) and UUID.match(value) is not None
