import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { tx, type Db } from "./db.ts";
import { formatCents, parseAmount } from "./money.ts";
import { HttpError, badRequest, body, notFound, requireUser } from "./http.ts";
import { isUuid, requireRole } from "./wallets.ts";

interface Outcome {
  status: number;
  response: unknown;
}

/**
 * Executes a money-moving operation exactly once per (user, Idempotency-Key).
 * The key row is inserted first in the same transaction: a concurrent duplicate blocks on the
 * primary key until the first transaction commits, then replays the stored response.
 */
async function idempotent(req: FastifyRequest, reply: FastifyReply, op: (db: Db, userId: string) => Promise<Outcome>) {
  const userId = requireUser(req);
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || key.length < 1 || key.length > 128) throw badRequest("Idempotency-Key header required");

  const outcome = await tx(async (db) => {
    const claimed = await db.query(
      "INSERT INTO idempotency_keys (user_id, key, status, response) VALUES ($1, $2, 0, '{}') ON CONFLICT DO NOTHING",
      [userId, key],
    );
    if (claimed.rowCount === 0) {
      const prior = await db.query("SELECT status, response FROM idempotency_keys WHERE user_id = $1 AND key = $2", [userId, key]);
      return { status: prior.rows[0].status as number, response: prior.rows[0].response as unknown };
    }
    let result: Outcome;
    try {
      result = await op(db, userId);
    } catch (err) {
      // Business errors are remembered too, so a retry gets the same answer.
      if (err instanceof HttpError && err.status < 500) {
        result = { status: err.status, response: { type: err.type, title: err.message, status: err.status } };
      } else {
        throw err;
      }
    }
    await db.query("UPDATE idempotency_keys SET status = $3, response = $4 WHERE user_id = $1 AND key = $2", [
      userId,
      key,
      result.status,
      JSON.stringify(result.response),
    ]);
    return result;
  });

  const contentType = outcome.status >= 400 ? "application/problem+json" : "application/json";
  return reply.code(outcome.status).type(contentType).send(outcome.response);
}

export function transferRoutes(app: FastifyInstance): void {
  app.post<{ Params: { id: string } }>("/wallets/:id/deposits", (req, reply) =>
    idempotent(req, reply, async (db, userId) => {
      const walletId = req.params.id;
      const amount = parseAmount(body(req)["amount"]);
      await requireRole(db, walletId, userId, ["owner", "member"]);
      if (amount === null) throw badRequest("amount must be a positive decimal string with at most 2 decimals");
      const id = randomUUID();
      await db.query("SELECT 1 FROM wallets WHERE id = $1 FOR UPDATE", [walletId]);
      await db.query("UPDATE wallets SET balance_cents = balance_cents + $2 WHERE id = $1", [walletId, amount]);
      const row = await db.query(
        "INSERT INTO transactions (id, wallet_id, type, amount_cents) VALUES ($1, $2, 'deposit', $3) RETURNING created_at",
        [id, walletId, amount],
      );
      return {
        status: 201,
        response: { id, wallet_id: walletId, type: "deposit", amount: formatCents(amount), created_at: row.rows[0].created_at },
      };
    }),
  );

  app.post("/transfers", (req, reply) =>
    idempotent(req, reply, async (db, userId) => {
      const b = body(req);
      const from = b["from_wallet_id"];
      const to = b["to_wallet_id"];
      const amount = parseAmount(b["amount"]);
      if (!isUuid(from) || !isUuid(to)) throw badRequest("from_wallet_id and to_wallet_id must be wallet ids");
      if (from === to) throw badRequest("cannot transfer to the same wallet");
      if (amount === null) throw badRequest("amount must be a positive decimal string with at most 2 decimals");

      await requireRole(db, from, userId, ["owner", "member"]);

      // Lock both wallets in a fixed order so concurrent transfers cannot deadlock or double-spend.
      const locked = await db.query("SELECT id, balance_cents FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [
        [from, to],
      ]);
      const source = locked.rows.find((r) => r.id === from);
      if (!locked.rows.some((r) => r.id === to)) throw notFound("destination wallet");
      if (!source || source.balance_cents < amount) throw new HttpError(422, "insufficient_funds", "insufficient funds");

      await db.query("UPDATE wallets SET balance_cents = balance_cents - $2 WHERE id = $1", [from, amount]);
      await db.query("UPDATE wallets SET balance_cents = balance_cents + $2 WHERE id = $1", [to, amount]);
      const id = randomUUID();
      const row = await db.query(
        `INSERT INTO transactions (id, wallet_id, type, amount_cents, counterparty_wallet_id)
         VALUES ($1, $2, 'transfer_out', $4, $3), ($1, $3, 'transfer_in', $4, $2) RETURNING created_at`,
        [id, from, to, amount],
      );
      return {
        status: 201,
        response: { id, from_wallet_id: from, to_wallet_id: to, amount: formatCents(amount), created_at: row.rows[0].created_at },
      };
    }),
  );
}
