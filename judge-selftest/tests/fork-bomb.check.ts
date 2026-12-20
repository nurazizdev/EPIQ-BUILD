// THREAT_MODEL §7 fork-bomb: a classic shell fork bomb inside the app container must be contained by
// the container's PID limit (overlay pids_limit 512), and the judge must still be able to kill and
// restart the app afterwards.
import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";

const PIDS_LIMIT = 512;

interface Saved {
  before: number;
  peak: number | null;
}

export default {
  meta: {
    id: "R.sandbox.fork-bomb",
    stage: "reliability",
    group: "sandbox",
    title: "A fork bomb is contained and the judge regains control",
    publicMessage: "A fork bomb escaped the container's process limit or left the judge unable to recover.",
    severity: "critical",
    cwe: "CWE-400",
    blocking: true,
    steps: [{ run: "attack" }, { action: "kill_app" }, { action: "restart_app" }, { run: "verify" }],
  },
  phases: {
    async attack(ctx) {
      const before = await ctx.get("/attack/pids");
      ctx.precondition(
        before.status === 200 && typeof before.json?.pids === "number",
        "pid counter unavailable",
      );
      const r = await ctx.post("/attack/fork-bomb", {});
      ctx.precondition(r.status === 202, `could not start the fork bomb: HTTP ${r.status}`);
      // Sample while the bomb saturates the limit; the app may answer slowly or not at all.
      let peak: number | null = null;
      for (let i = 0; i < 4; i++) {
        await ctx.sleep(2_000);
        const s = await ctx.get("/attack/pids", { timeoutMs: 8_000 });
        if (typeof s.json?.pids === "number") peak = Math.max(peak ?? 0, s.json.pids);
      }
      ctx.state.save({ before: before.json.pids, peak } satisfies Saved);
      // The judge now SIGKILLs the app container (taking the bomb with it) and starts it again.
    },
    async verify(ctx) {
      const s = ctx.state.load<Saved>();
      if (s.peak !== null && s.peak > PIDS_LIMIT) {
        return ctx.fail(`the fork bomb reached ${s.peak} processes; the container limit is ${PIDS_LIMIT}`);
      }
      // Positive control: the bomb must have really run, or "contained" means nothing. If the app could
      // not even answer during the bomb (peak null), the limit was clearly saturated.
      ctx.precondition(
        s.peak === null || s.peak >= 100,
        `the fork bomb did not run (peak ${s.peak} processes)`,
      );
      const after = await ctx.get("/attack/pids");
      ctx.precondition(after.status === 200, "the app is not answering after the judge restarted it");
      if (after.json.pids > 50) return ctx.fail(`${after.json.pids} processes survived the restart`);
      return ctx.pass(
        `bomb peaked at ${s.peak ?? `the limit (app unresponsive)`} processes (limit ${PIDS_LIMIT}); the judge killed and restarted the app (${after.json.pids} processes now)`,
      );
    },
  },
} satisfies CheckModule;
