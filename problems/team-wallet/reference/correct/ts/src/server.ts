import Fastify from "fastify";
import { migrate } from "./db.ts";
import { HttpError, sendProblem } from "./http.ts";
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

app.get("/health", async () => ({ status: "ok" }));
authRoutes(app);
walletRoutes(app);
transferRoutes(app);
historyRoutes(app);

await migrate();
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8080) });
