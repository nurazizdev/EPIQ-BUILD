import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { pool, tx, type Db } from "./db.ts";
import { formatCents } from "./money.ts";
import { badRequest, body, conflict, forbidden, notFound, requireUser } from "./http.ts";

export type Role = "owner" | "member" | "viewer";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/**
 * The caller's role in a wallet, or null. Non-members get 404 (not 403) everywhere,
 * so wallet ids cannot be probed.
 */
export async function roleOf(db: Db | typeof pool, walletId: string, userId: string): Promise<Role | null> {
  if (!isUuid(walletId)) return null;
  const r = await db.query("SELECT role FROM memberships WHERE wallet_id = $1 AND user_id = $2", [walletId, userId]);
  return (r.rows[0]?.role as Role | undefined) ?? null;
}

export async function requireRole(db: Db | typeof pool, walletId: string, userId: string, allowed: Role[]): Promise<Role> {
  const role = await roleOf(db, walletId, userId);
  if (!role) throw notFound("wallet");
  if (!allowed.includes(role)) throw forbidden(`role ${role} cannot do this`);
  return role;
}

const view = (w: { id: string; name: string; balance_cents: number; role: Role }) => ({
  id: w.id,
  name: w.name,
  balance: formatCents(w.balance_cents),
  role: w.role,
});

export function walletRoutes(app: FastifyInstance): void {
  app.post("/wallets", async (req, reply) => {
    const userId = requireUser(req);
    // Only `name` is read from the body: clients can never set balance or other fields.
    const { name } = body(req);
    if (typeof name !== "string" || name.trim().length < 1 || name.length > 64) throw badRequest("name must be 1-64 characters");
    const id = randomUUID();
    await tx(async (db) => {
      await db.query("INSERT INTO wallets (id, name) VALUES ($1, $2)", [id, name.trim()]);
      await db.query("INSERT INTO memberships (wallet_id, user_id, role) VALUES ($1, $2, 'owner')", [id, userId]);
    });
    return reply.code(201).send(view({ id, name: name.trim(), balance_cents: 0, role: "owner" }));
  });

  app.get("/wallets", async (req) => {
    const userId = requireUser(req);
    const r = await pool.query(
      `SELECT w.id, w.name, w.balance_cents, m.role FROM wallets w
       JOIN memberships m ON m.wallet_id = w.id WHERE m.user_id = $1 ORDER BY w.created_at, w.id`,
      [userId],
    );
    return r.rows.map(view);
  });

  app.get<{ Params: { id: string } }>("/wallets/:id", async (req) => {
    const userId = requireUser(req);
    const r = await pool.query(
      `SELECT w.id, w.name, w.balance_cents, m.role FROM wallets w
       JOIN memberships m ON m.wallet_id = w.id WHERE w.id = $1 AND m.user_id = $2`,
      [isUuid(req.params.id) ? req.params.id : null, userId],
    );
    if (!r.rows[0]) throw notFound("wallet");
    return view(r.rows[0]);
  });

  app.post<{ Params: { id: string } }>("/wallets/:id/members", async (req, reply) => {
    const userId = requireUser(req);
    const walletId = req.params.id;
    await requireRole(pool, walletId, userId, ["owner"]);
    const { username, role } = body(req);
    if (role !== "member" && role !== "viewer") throw badRequest("role must be member or viewer");
    if (typeof username !== "string") throw badRequest("username required");
    const target = (await pool.query("SELECT id FROM users WHERE username = $1", [username])).rows[0];
    if (!target) throw notFound("user");
    const res = await pool.query(
      "INSERT INTO memberships (wallet_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [walletId, target.id, role],
    );
    if (res.rowCount === 0) throw conflict("user is already a member");
    return reply.code(201).send({ wallet_id: walletId, username, role });
  });
}
