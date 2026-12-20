/**
 * Test-only: a small in-memory Team Wallet API (problems/team-wallet/contract/openapi.yaml) with switchable
 * quirks, so the security and reliability checks can be run against honest-but-unusual apps and against
 * known-vulnerable ones without docker. Used by teamWalletChecks.test.ts only.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Quirks {
  /** Status for a non-member on a wallet-scoped endpoint (contract: 404, or 403). */
  foreignStatus?: number;
  /** Status for a viewer's deposit or transfer, or a member adding members (contract: 403). */
  roleStatus?: number;
  /** Status for a missing, malformed or forged token (contract: 401). */
  badTokenStatus?: number;
  /** Status for a create-wallet request with fields other than `name` (default: ignore them, 201). */
  extraFieldsStatus?: number;
  /** Status for an invalid amount (contract: 400). */
  badAmountStatus?: number;
  /** Status for the sequential replay of an Idempotency-Key (default: replay the original response). */
  replayStatus?: number;
  /** Status for every racing transfer that finds the source wallet locked (default: wait for the lock). */
  lockConflictStatus?: number;
  // Vulnerabilities.
  idor?: boolean;
  historyIdor?: boolean;
  transferNoRoleCheck?: boolean;
  memberCanInvite?: boolean;
  acceptAlgNone?: boolean;
  secret?: string;
  negativeAmounts?: boolean;
  balanceFromBody?: boolean;
  lostUpdate?: boolean;
  ignoreIdempotencyKey?: boolean;
}

type Role = "owner" | "member" | "viewer";
interface Wallet {
  id: string;
  name: string;
  cents: number;
  members: Map<string, Role>;
  tx: { id: string; type: string; cents: number; counterparty: string | null }[];
  locked: boolean;
}

const money = (c: number) => `${Math.trunc(c / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export async function startFakeTeamWallet(
  q: Quirks = {},
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const secret = q.secret ?? randomUUID() + randomUUID();
  const users = new Map<string, { id: string; password: string }>();
  const wallets = new Map<string, Wallet>();
  const keys = new Map<string, { status: number; body: unknown }>();

  const sign = (input: string) => createHmac("sha256", secret).update(input).digest();
  const token = (sub: string) => {
    const input = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify({ sub }))}`;
    return `${input}.${b64(sign(input))}`;
  };
  const verify = (auth: string | undefined): string | null => {
    const parts = (auth ?? "").replace(/^Bearer /, "").split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    try {
      const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg?: string };
      if (header.alg === "HS256") {
        const given = Buffer.from(s, "base64url");
        const want = sign(`${h}.${p}`);
        if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
      } else if (!q.acceptAlgNone) return null;
      const sub = (JSON.parse(Buffer.from(p, "base64url").toString()) as { sub?: string }).sub;
      return [...users.values()].some((u) => u.id === sub) ? (sub ?? null) : null;
    } catch {
      return null;
    }
  };
  const amountRe = q.negativeAmounts ? /^-?\d{1,9}(\.\d{1,2})?$/ : /^(0|[1-9]\d{0,8})(\.\d{1,2})?$/;
  const parse = (v: unknown): number | null => {
    if (typeof v !== "string" || !amountRe.test(v)) return null;
    const [w, f = ""] = v.replace("-", "").split(".");
    const c = (Number(w) * 100 + Number(f.padEnd(2, "0"))) * (v.startsWith("-") ? -1 : 1);
    return (q.negativeAmounts || c > 0) && c <= 100_000_000 ? c : null;
  };
  const view = (w: Wallet, role: Role) => ({ id: w.id, name: w.name, balance: money(w.cents), role });

  async function handle(method: string, path: string, headers: http.IncomingHttpHeaders, body: unknown) {
    const reply = (status: number, b: unknown = { status }) => ({ status, body: b });
    if (method === "POST" && path === "/auth/register") {
      const { username, password } = body as { username: string; password: string };
      if (users.has(username)) return reply(409);
      const id = randomUUID();
      users.set(username, { id, password });
      return reply(201, { id, username });
    }
    if (method === "POST" && path === "/auth/login") {
      const { username, password } = body as { username: string; password: string };
      const u = users.get(username);
      return u && u.password === password ? reply(200, { token: token(u.id) }) : reply(401);
    }
    const userId = verify(headers.authorization);
    if (!userId) return reply(q.badTokenStatus ?? 401);

    if (path === "/wallets" && method === "GET")
      return reply(
        200,
        [...wallets.values()]
          .filter((w) => w.members.has(userId))
          .map((w) => view(w, w.members.get(userId)!)),
      );
    if (path === "/wallets" && method === "POST") {
      const b = body as Record<string, unknown>;
      if (q.extraFieldsStatus && Object.keys(b).some((k) => k !== "name")) return reply(q.extraFieldsStatus);
      const id = randomUUID();
      const cents = q.balanceFromBody ? (parse(b["balance"]) ?? 0) : 0;
      const w: Wallet = {
        id,
        name: String(b["name"]),
        cents,
        members: new Map([[userId, "owner"]]),
        tx: [],
        locked: false,
      };
      wallets.set(id, w);
      return reply(201, view(w, "owner"));
    }
    if (path === "/transfers" && method === "POST") {
      const b = body as Record<string, string>;
      const from = wallets.get(b["from_wallet_id"] ?? "");
      const to = wallets.get(b["to_wallet_id"] ?? "");
      const amount = parse(b["amount"]);
      if (amount === null) return reply(q.badAmountStatus ?? 400);
      const role = from?.members.get(userId);
      if (!q.transferNoRoleCheck) {
        if (!from || !role) return reply(q.foreignStatus ?? 404);
        if (role === "viewer") return reply(q.roleStatus ?? 403);
      }
      if (!from || !to) return reply(404);
      if (from.locked && q.lockConflictStatus) return reply(q.lockConflictStatus);
      if (!q.lostUpdate) while (from.locked) await new Promise((r) => setTimeout(r, 1));
      from.locked = true;
      const seen = from.cents;
      await new Promise((r) => setTimeout(r, 2));
      try {
        if (seen < amount) return reply(422);
        from.cents = q.lostUpdate ? seen - amount : from.cents - amount;
        to.cents += amount;
      } finally {
        from.locked = false;
      }
      const id = randomUUID();
      from.tx.unshift({ id, type: "transfer_out", cents: amount, counterparty: to.id });
      to.tx.unshift({ id, type: "transfer_in", cents: amount, counterparty: from.id });
      return reply(201, {
        id,
        from_wallet_id: from.id,
        to_wallet_id: to.id,
        amount: money(amount),
        created_at: new Date().toISOString(),
      });
    }
    const m = /^\/wallets\/([^/]+)(\/members|\/deposits|\/transactions)?$/.exec(path);
    const w = m ? wallets.get(m[1] ?? "") : undefined;
    const role = w?.members.get(userId);
    if (!m) return reply(404);
    if (!m[2] && method === "GET") {
      if (w && (role || q.idor)) return reply(200, view(w, role ?? "viewer"));
      return reply(w ? (q.foreignStatus ?? 404) : 404);
    }
    if (m[2] === "/transactions" && method === "GET") {
      if (!w || !(role || q.historyIdor)) return reply(q.foreignStatus ?? 404);
      const items = w.tx.map((t) => ({
        id: t.id,
        type: t.type,
        amount: money(t.cents),
        counterparty_wallet_id: t.counterparty,
        created_at: new Date().toISOString(),
      }));
      return reply(200, { items, next_cursor: null });
    }
    if (!w || !role) return reply(q.foreignStatus ?? 404);
    if (m[2] === "/members" && method === "POST") {
      if (role !== "owner" && !(q.memberCanInvite && role === "member")) return reply(q.roleStatus ?? 403);
      const b = body as { username: string; role: Role };
      const u = users.get(b.username);
      if (!u) return reply(404);
      if (w.members.has(u.id)) return reply(409);
      w.members.set(u.id, b.role);
      return reply(201, { wallet_id: w.id, username: b.username, role: b.role });
    }
    if (m[2] === "/deposits" && method === "POST") {
      if (role === "viewer") return reply(q.roleStatus ?? 403);
      const amount = parse((body as { amount?: string }).amount);
      if (amount === null || amount <= 0) return reply(q.badAmountStatus ?? 400);
      w.cents += amount;
      const id = randomUUID();
      w.tx.unshift({ id, type: "deposit", cents: amount, counterparty: null });
      return reply(201, {
        id,
        wallet_id: w.id,
        type: "deposit",
        amount: money(amount),
        created_at: new Date().toISOString(),
      });
    }
    return reply(404);
  }

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      void (async () => {
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        let body: unknown = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          body = {};
        }
        // Idempotency-Key, scoped per user (the Authorization header identifies the user here).
        const key = req.headers["idempotency-key"];
        const moving = req.method === "POST" && (path === "/transfers" || path.endsWith("/deposits"));
        const scope = `${String(req.headers.authorization)}|${String(key)}`;
        let out: { status: number; body: unknown };
        const idem = moving && typeof key === "string" && !q.ignoreIdempotencyKey;
        let prior = idem ? keys.get(scope) : undefined;
        // A concurrent duplicate waits for the first request to finish, then replays it.
        while (prior && prior.status === 0) {
          await new Promise((r) => setTimeout(r, 1));
          prior = keys.get(scope);
        }
        if (prior) out = q.replayStatus ? { status: q.replayStatus, body: {} } : prior;
        else {
          if (idem) keys.set(scope, { status: 0, body: {} });
          out = await handle(req.method ?? "GET", path, req.headers, body);
          if (idem) keys.set(scope, out);
        }
        res.writeHead(out.status, { "content-type": "application/json" });
        res.end(JSON.stringify(out.body));
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
