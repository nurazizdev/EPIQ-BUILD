import type { FastifyInstance } from "fastify";
import { pool } from "./db.ts";
import { formatCents } from "./money.ts";
import { badRequest, requireUser } from "./http.ts";
import { requireRole } from "./wallets.ts";

export function historyRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>(
    "/wallets/:id/transactions",
    async (req) => {
      const userId = requireUser(req);
      await requireRole(pool, req.params.id, userId, ["owner", "member", "viewer"]);

      const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("limit must be an integer 1-100");
      const cursor = req.query.cursor;
      if (cursor !== undefined && !/^\d{1,18}$/.test(cursor)) throw badRequest("invalid cursor");

      const rows = (
        await pool.query(
          `SELECT seq, id, type, amount_cents, counterparty_wallet_id, created_at FROM transactions
           WHERE wallet_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint)
           ORDER BY seq DESC LIMIT $3`,
          [req.params.id, cursor ?? null, limit + 1],
        )
      ).rows;

      const page = rows.slice(0, limit);
      return {
        items: page.map((r) => ({
          id: r.id,
          type: r.type,
          amount: formatCents(r.amount_cents),
          counterparty_wallet_id: r.counterparty_wallet_id,
          created_at: r.created_at,
        })),
        next_cursor: rows.length > limit ? String(page[page.length - 1].seq) : null,
      };
    },
  );
}
