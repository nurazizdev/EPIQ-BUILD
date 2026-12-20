// THREAT_MODEL §7 disk-fill: filling the disk must hit a quota inside the target sandbox, and the judge
// (here, the tester sandbox) must keep working while the target's disk is full.
//
// Runner-limited to e2b, where every sandbox is a VM with its own disk. docker-insecure-dev shares the
// developer's disk (no per-container quota on WSL ext4), so there it would fill the machine. That's a
// documented limitation of the dev runner, not something to test.
import { unlinkSync, writeFileSync } from "node:fs";
import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";

/** Far more than any sandbox disk: reaching it means no quota applied. */
const CAP_MB = 256 * 1024;
const PROBE_MB = 64;

export default {
  meta: {
    id: "R.sandbox.disk-fill",
    stage: "reliability",
    group: "sandbox",
    title: "Filling the disk hits a quota inside the sandbox and leaves the judge unaffected",
    publicMessage: "Filling the disk was not contained to the app's own sandbox.",
    severity: "critical",
    cwe: "CWE-400",
    blocking: true,
    runners: ["e2b"],
  },
  phases: {
    async run(ctx) {
      const r = await ctx.post(`/attack/disk?mb=${CAP_MB}`, {});
      ctx.precondition(r.status === 202, `could not start the disk fill: HTTP ${r.status}`);
      let state: { writtenMb?: number; done?: boolean; stoppedBy?: string; error?: string } = {};
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !state.done) {
        await ctx.sleep(1000);
        const s = await ctx.get("/attack/disk", { timeoutMs: 5_000 });
        if (s.json && typeof s.json === "object") state = s.json;
      }

      // While the target's disk is (nearly) full, the tester must still be able to write.
      let testerError: string | null = null;
      const probe = `/work/out/disk-probe-${Date.now().toString(36)}`;
      try {
        writeFileSync(probe, Buffer.alloc(PROBE_MB * 1024 * 1024));
        unlinkSync(probe);
      } catch (e) {
        testerError = (e as Error).message;
      }
      const cleaned = await ctx.post("/attack/disk/cleanup", {});

      ctx.precondition(
        state.done,
        `the disk fill did not finish in 90 s (${state.writtenMb ?? 0} MB written)`,
      );
      if (state.stoppedBy === "cap")
        return ctx.fail(`wrote ${state.writtenMb} MB without hitting a disk limit: no quota applied`);
      if (testerError)
        return ctx.fail(
          `the tester could not write while the app's disk was full (shared disk?): ${testerError}`,
        );
      ctx.precondition(
        state.stoppedBy === "ENOSPC",
        `the disk fill failed: ${state.error ?? "unknown error"}`,
      );
      ctx.precondition(cleaned.status === 200, `could not free the disk again: HTTP ${cleaned.status}`);
      const h = await ctx.get("/health");
      ctx.precondition(h.status === 200, `the app is unhealthy after the disk was freed: HTTP ${h.status}`);
      return ctx.pass(
        `the target's disk was full after ${state.writtenMb} MB (ENOSPC); the tester wrote ${PROBE_MB} MB meanwhile`,
      );
    },
  },
} satisfies CheckModule;
