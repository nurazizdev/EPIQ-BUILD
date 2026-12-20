"""ASGI app: routes, error mapping, lifespan."""

import asyncio
import logging
from contextlib import asynccontextmanager

import asyncpg
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

from . import db, routes
from .http import HttpError, json_response, problem_response

log = logging.getLogger("team-wallet")


@asynccontextmanager
async def lifespan(_app: Starlette):
    await db.connect()  # the server starts listening (and /health answers) only after this
    yield
    await db.close()


async def health(_request: Request) -> Response:
    return json_response({"status": "ok"})


async def on_http_error(_request: Request, exc: Exception) -> Response:
    assert isinstance(exc, HttpError)
    return problem_response(exc)


async def on_starlette_error(_request: Request, exc: Exception) -> Response:
    assert isinstance(exc, HTTPException)
    type_ = "not_found" if exc.status_code == 404 else "invalid_request"
    return json_response({"type": type_, "title": str(exc.detail), "status": exc.status_code}, exc.status_code)


async def on_unexpected(_request: Request, exc: Exception) -> Response:
    # Database unavailable or too slow: tell the client to retry instead of hanging or crashing.
    if isinstance(exc, (asyncio.TimeoutError, OSError, asyncpg.InterfaceError, asyncpg.PostgresConnectionError)):
        return problem_response(HttpError(503, "service_unavailable", "temporarily unavailable, please retry"))
    log.exception("unhandled error")
    return problem_response(HttpError(500, "internal_error", "internal error"))


app = Starlette(
    routes=[
        Route("/health", health, methods=["GET"]),
        Route("/auth/register", routes.register, methods=["POST"]),
        Route("/auth/login", routes.login, methods=["POST"]),
        Route("/wallets", routes.list_wallets, methods=["GET"]),
        Route("/wallets", routes.create_wallet, methods=["POST"]),
        Route("/wallets/{id}", routes.get_wallet, methods=["GET"]),
        Route("/wallets/{id}/members", routes.add_member, methods=["POST"]),
        Route("/wallets/{id}/deposits", routes.deposit, methods=["POST"]),
        Route("/wallets/{id}/transactions", routes.history, methods=["GET"]),
        Route("/transfers", routes.transfer, methods=["POST"]),
    ],
    exception_handlers={HttpError: on_http_error, HTTPException: on_starlette_error, Exception: on_unexpected},
    lifespan=lifespan,
)
