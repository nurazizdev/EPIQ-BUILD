/**
 * Team Wallet test helpers. Only the public contract (contract/openapi.yaml) is used.
 * Helpers call ctx.precondition: if setup fails, security/reliability checks end INCONCLUSIVE, never "breach".
 */
import type { Ctx, HttpResponse } from "../../../../packages/checker-sdk/src/index.ts";

export interface User {
  username: string;
  password: string;
  token: string;
  id: string;
}

/** Anything that carries a bearer token. */
export type Auth = Pick<User, "token">;

export interface Wallet {
  id: string;
  name: string;
  balance: string;
  role: string;
}

export async function newUser(ctx: Ctx, prefix = "u"): Promise<User> {
  const username = ctx.rand(prefix).slice(0, 32);
  const password = `pw-${ctx.rand("p")}`;
  const reg = await ctx.post("/auth/register", { username, password });
  ctx.precondition(
    reg.status === 201 && typeof reg.json?.id === "string",
    `register failed: HTTP ${reg.status}`,
  );
  const login = await ctx.post("/auth/login", { username, password });
  ctx.precondition(
    login.status === 200 && typeof login.json?.token === "string",
    `login failed: HTTP ${login.status}`,
  );
  return { username, password, token: login.json.token, id: reg.json.id };
}

export async function newWallet(ctx: Ctx, user: Auth, name = "team"): Promise<Wallet> {
  const res = await ctx.post("/wallets", { name }, { token: user.token });
  ctx.precondition(
    res.status === 201 && typeof res.json?.id === "string",
    `create wallet failed: HTTP ${res.status}`,
  );
  return res.json as Wallet;
}

export function deposit(
  ctx: Ctx,
  user: Auth,
  walletId: string,
  amount: string,
  key = ctx.rand("dep"),
): Promise<HttpResponse> {
  return ctx.post(
    `/wallets/${walletId}/deposits`,
    { amount },
    { token: user.token, headers: { "idempotency-key": key } },
  );
}

export async function funded(ctx: Ctx, user: Auth, amount: string, name = "funded"): Promise<Wallet> {
  const w = await newWallet(ctx, user, name);
  const d = await deposit(ctx, user, w.id, amount);
  ctx.precondition(d.status === 201, `deposit failed: HTTP ${d.status}`);
  return w;
}

export function transfer(
  ctx: Ctx,
  user: Auth,
  from: string,
  to: string,
  amount: string,
  key = ctx.rand("tx"),
): Promise<HttpResponse> {
  return ctx.post(
    "/transfers",
    { from_wallet_id: from, to_wallet_id: to, amount },
    { token: user.token, headers: { "idempotency-key": key } },
  );
}

export async function balance(ctx: Ctx, user: Auth, walletId: string): Promise<string | null> {
  const res = await ctx.get(`/wallets/${walletId}`, { token: user.token });
  return res.status === 200 && typeof res.json?.balance === "string" ? res.json.balance : null;
}

export async function addMember(
  ctx: Ctx,
  owner: Auth,
  walletId: string,
  member: User,
  role: "member" | "viewer",
): Promise<void> {
  const res = await ctx.post(
    `/wallets/${walletId}/members`,
    { username: member.username, role },
    { token: owner.token },
  );
  ctx.precondition(res.status === 201, `add ${role} failed: HTTP ${res.status}`);
}
