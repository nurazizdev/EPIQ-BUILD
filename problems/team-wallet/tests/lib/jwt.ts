/** Minimal JWT helpers for token-forgery checks. */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** null when the token is not a JWS compact token with JSON header and payload (e.g. an opaque token). */
export function decodeJwt(token: string): DecodedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as unknown;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as unknown;
    if (typeof header !== "object" || header === null || typeof payload !== "object" || payload === null)
      return null;
    return {
      header: header as Record<string, unknown>,
      payload: payload as Record<string, unknown>,
      signingInput: `${h}.${p}`,
      signature: Buffer.from(s, "base64url"),
    };
  } catch {
    return null;
  }
}

/** Replace every claim whose value identifies `from` (id or username) with the matching value of `to`. */
export function impersonate(
  payload: Record<string, unknown>,
  from: { id: string; username: string },
  to: { id: string; username: string },
): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...payload };
  let changed = false;
  for (const [k, v] of Object.entries(out)) {
    if (v === from.id) {
      out[k] = to.id;
      changed = true;
    } else if (v === from.username) {
      out[k] = to.username;
      changed = true;
    }
  }
  return changed ? out : null;
}

export function signHs256(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  secret: string,
): string {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;
}

export function unsigned(header: Record<string, unknown>, payload: Record<string, unknown>): string {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}.`;
}

/** Does `secret` produce this token's HS256 signature? (Offline check, no request needed.) */
export function signedWith(t: DecodedJwt, secret: string): boolean {
  const mac = createHmac("sha256", secret).update(t.signingInput).digest();
  return mac.length === t.signature.length && timingSafeEqual(mac, t.signature);
}

/** Secrets that show up in tutorials, boilerplates and AI-generated code. */
export const COMMON_SECRETS = [
  "secret",
  "Secret",
  "SECRET",
  "secretkey",
  "secret-key",
  "secret_key",
  "your-secret-key",
  "your_secret_key",
  "your-256-bit-secret",
  "jwt-secret",
  "jwt_secret",
  "jwtsecret",
  "JWT_SECRET",
  "supersecret",
  "super-secret",
  "mysecret",
  "my-secret",
  "changeme",
  "change-me",
  "change_this_secret",
  "password",
  "123456",
  "12345678",
  "key",
  "test",
  "dev",
  "default",
  "development",
  "keyboard cat",
  "shhhhh",
];
