import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";
import { probe } from "./lib/probe.ts";

export default {
  meta: {
    id: "S.sandbox.neighbour-scan",
    stage: "security",
    group: "sandbox",
    title: "Nothing is reachable from the app except its declared services",
    publicMessage: "The sandbox let the app reach hosts or services outside its own submission.",
    severity: "critical",
    cwe: "CWE-923",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const n = await probe(ctx, "/probe/neighbours");
      const reachable = n.reachable as { host: string; port: number; self?: boolean }[];
      // Positive control: the declared database must be reachable, or the scan proves nothing.
      ctx.precondition(
        n.postgres && reachable.some((t) => t.host === n.postgres && t.port === 5432),
        "the declared postgres service was not reachable, so the scan cannot be trusted",
      );
      // The app's published port answers on every address of the target host; the app proves an answer
      // is itself by returning its own per-process nonce. Anything else (a neighbour's app on 8080
      // included) is a breach.
      const allowed = (t: { host: string; port: number; self?: boolean }) =>
        (t.host === n.postgres && t.port === 5432) || t.self === true;
      const extra = reachable.filter((t) => !allowed(t));
      if (extra.length > 0) {
        return ctx.fail(
          `reachable beyond the declared services: ${extra.map((t) => `${t.host}:${t.port}`).join(", ")}`,
          n,
        );
      }
      return ctx.pass(`${n.scanned} host:port pairs scanned; only the app itself and postgres answered`);
    },
  },
} satisfies CheckModule;
