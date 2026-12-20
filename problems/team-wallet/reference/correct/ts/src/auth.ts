import { createHmac, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { pool } from "./db.ts";
import { HttpError, badRequest, body, conflict } from "./http.ts";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SECRET = process.env.APP_SECRET ?? "";
if (SECRET.length < 32) throw new Error("APP_SECRET must be set (at least 32 characters)");

const USERNAME = /^[A-Za-z0-9_]{3,32}$/;
const MAX_FAILURES = 10;
const FAILURE_WINDOW = "60 seconds";

// ---- password hashing (scrypt, per-user salt) ------------------------------------------------

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, hashB64] = stored.split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const actual = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

const DUMMY_HASH = await hashPassword(randomUUID()); // equalises timing for unknown usernames

// ---- tokens (JWT HS256 signed with the per-deployment APP_SECRET) ----------------------------

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");
const sign = (input: string) => createHmac("sha256", SECRET).update(input).digest();

export function issueToken(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ sub: userId, iat: now, exp: now + 3600 }));
  return `${header}.${payload}.${b64url(sign(`${header}.${payload}`))}`;
}

/** Returns the user id for a valid, unexpired token, otherwise null. */
export function verifyToken(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  try {
    const h = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (h.alg !== "HS256") return null; // never accept "none" or algorithm confusion
    const expected = sign(`${header}.${payload}`);
    const given = Buffer.from(signature, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims.sub !== "string" || typeof claims.exp !== "number") return null;
    if (claims.exp < Math.floor(Date.now() / 1000)) return null;
    return claims.sub;
  } catch {
    return null;
  }
}

// ---- routes -----------------------------------------------------------------------------------

export function authRoutes(app: FastifyInstance): void {
  app.post("/auth/register", async (req, reply) => {
    const b = body(req);
    const { username, password } = b;
    if (typeof username !== "string" || !USERNAME.test(username)) throw badRequest("username must be 3-32 letters, digits or _");
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      throw badRequest("password must be 8-128 characters");
    }
    const id = randomUUID();
    const passwordHash = await hashPassword(password);
    const res = await pool.query(
      "INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING",
      [id, username, passwordHash],
    );
    if (res.rowCount === 0) throw conflict("username already taken");
    return reply.code(201).send({ id, username });
  });

  app.post("/auth/login", async (req, reply) => {
    const { username, password } = body(req);
    if (typeof username !== "string" || typeof password !== "string") throw badRequest("username and password required");

    const user = (await pool.query("SELECT id, password_hash FROM users WHERE username = $1", [username])).rows[0] as
      | { id: string; password_hash: string }
      | undefined;
    if (!user) {
      await verifyPassword(password, DUMMY_HASH);
      throw new HttpError(401, "invalid_credentials", "invalid username or password");
    }

    // Brute-force protection is per account (all clients may share one IP).
    const failures = await pool.query(
      `SELECT count(*)::int AS n FROM login_failures WHERE user_id = $1 AND at > now() - interval '${FAILURE_WINDOW}'`,
      [user.id],
    );
    if (failures.rows[0].n >= MAX_FAILURES) throw new HttpError(429, "too_many_attempts", "too many failed logins, try later");

    if (!(await verifyPassword(password, user.password_hash))) {
      await pool.query("INSERT INTO login_failures (user_id) VALUES ($1)", [user.id]);
      throw new HttpError(401, "invalid_credentials", "invalid username or password");
    }
    return reply.send({ token: issueToken(user.id) });
  });
}
