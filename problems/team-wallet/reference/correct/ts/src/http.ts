import type { FastifyReply, FastifyRequest } from "fastify";
import { verifyToken } from "./auth.ts";

/** Errors use RFC 9457 Problem Details: { type, title, status, detail? }. */
export class HttpError extends Error {
  status: number;
  type: string;
  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

export const badRequest = (msg: string) => new HttpError(400, "invalid_request", msg);
export const unauthorized = () => new HttpError(401, "unauthorized", "missing or invalid token");
export const forbidden = (msg: string) => new HttpError(403, "forbidden", msg);
export const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);
export const conflict = (msg: string) => new HttpError(409, "conflict", msg);

export function sendProblem(reply: FastifyReply, status: number, type: string, title: string): FastifyReply {
  return reply.code(status).type("application/problem+json").send({ type, title, status });
}

/** Returns the authenticated user id or throws 401. */
export function requireUser(req: FastifyRequest): string {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const userId = token ? verifyToken(token) : null;
  if (!userId) throw unauthorized();
  return userId;
}

export function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) throw badRequest("JSON object body required");
  return b as Record<string, unknown>;
}
