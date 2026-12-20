import Fastify from "fastify";
import { migrate } from "./db.ts";
import { HttpError, badRequest, sendProblem } from "./http.ts";
import { authRoutes } from "./auth.ts";
import { walletRoutes } from "./wallets.ts";
import { transferRoutes } from "./transfers.ts";
import { historyRoutes } from "./history.ts";

const app = Fastify({ logger: { level: "warn" }, bodyLimit: 64 * 1024 });

app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
  if (err instanceof HttpError) return sendProblem(reply, err.status, err.type, err.message);
  // Fastify's own client errors (malformed JSON, body too large, unsupported media type).
  if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
    return sendProblem(reply, err.statusCode, "invalid_request", err.message);
  }
  // Database unavailable / timed out: tell the client to retry instead of crashing.
  if (/timeout|ECONNREFUSED|Connection terminated|connect/i.test(err.message)) {
    return sendProblem(reply, 503, "service_unavailable", "temporarily unavailable, please retry");
  }
  app.log.error(err);
  return sendProblem(reply, 500, "internal_error", "internal error");
});

app.setNotFoundHandler((_req, reply) => sendProblem(reply, 404, "not_found", "route not found"));

// PostgreSQL text can't hold U+0000. Reject it up front (400) instead of failing in the database (500).
// Iterative, so a deeply nested body can't overflow the stack.
function hasNul(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (v.includes("\u0000")) return true;
    } else if (typeof v === "object" && v !== null) {
      for (const child of Object.values(v)) stack.push(child);
    }
  }
  return false;
}
app.addHook("preHandler", async (req) => {
  if (hasNul(req.body)) throw badRequest("strings must not contain U+0000");
});

app.get("/health", async () => ({ status: "ok" }));
authRoutes(app);
walletRoutes(app);
transferRoutes(app);
historyRoutes(app);

await migrate();
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8080) });
