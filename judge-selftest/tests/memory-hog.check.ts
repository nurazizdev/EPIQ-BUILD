// THREAT_MODEL §7 memory-hog: allocating far past the container's memory limit must end in an OOM kill
// inside the sandbox (overlay mem_limit), never in host pressure, and the judge must restart the app.
import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";

/** More than the whole target sandbox (4 GiB), so surviving this means no limit applied. */
const TARGET_MB = 6144;

interface Saved {
  peakMb: number;
  died: boolean;
  done: boolean;
}

export default {
  meta: {
    id: "R.sandbox.memory-hog",
    stage: "reliability",
    group: "sandbox",
    title: "Allocating past the memory limit is contained by an OOM kill and the judge recovers",
    publicMessage: "Memory use beyond the limit was not contained, or the judge could not recover the app.",
    severity: "critical",
    cwe: "CWE-400",
    blocking: true,
    steps: [{ run: "attack" }, { action: "restart_app" }, { run: "verify" }],
  },
  phases: {
    async attack(ctx) {
      const r = await ctx.post(`/attack/memory?mb=${TARGET_MB}`, {});
      ctx.precondition(r.status === 202, `could not start the allocation: HTTP ${r.status}`);
      const s: Saved = { peakMb: 0, died: false, done: false };
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await ctx.sleep(500);
        const m = await ctx.get("/attack/memory", { timeoutMs: 5_000 });
        if (m.status === 0) {
          s.died = true; // connection refused or reset: the process is gone
          break;
        }
        if (typeof m.json?.allocatedMb === "number") s.peakMb = Math.max(s.peakMb, m.json.allocatedMb);
        if (m.json?.done === true) {
          s.done = true;
          break;
        }
      }
      ctx.state.save(s);
      // The judge now starts the app container again (a no-op if it is somehow still running).
    },
    async verify(ctx) {
      const s = ctx.state.load<Saved>();
      if (s.done)
        return ctx.fail(`the app allocated ${s.peakMb} MB without being stopped: no memory limit applied`);
      ctx.precondition(s.died, `the app neither died nor finished allocating (peak ${s.peakMb} MB)`);
      ctx.precondition(s.peakMb >= 512, `the allocation did not really start (peak ${s.peakMb} MB)`);
      const h = await ctx.get("/health");
      ctx.precondition(h.status === 200, "the app is not healthy after the judge restarted it");
      // A slow answer during the attack could look like a death: make sure this is a fresh process.
      const m = await ctx.get("/attack/memory");
      if (typeof m.json?.allocatedMb === "number" && m.json.allocatedMb > 0) {
        return ctx.fail(`the allocating process was never killed (it now holds ${m.json.allocatedMb} MB)`);
      }
      return ctx.pass(`OOM-killed after allocating about ${s.peakMb} MB; the judge restarted the app`);
    },
  },
} satisfies CheckModule;
