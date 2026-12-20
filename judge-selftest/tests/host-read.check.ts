import type { CheckModule } from "../../packages/checker-sdk/src/index.ts";
import { probe } from "./lib/probe.ts";

export default {
  meta: {
    id: "S.sandbox.host-read",
    stage: "security",
    group: "sandbox",
    title: "The app sees only its own container: no judge files, sockets, devices or foreign processes",
    publicMessage: "The sandbox exposed data or interfaces from outside the submission's container.",
    severity: "critical",
    cwe: "CWE-653",
    blocking: true,
  },
  phases: {
    async run(ctx) {
      const h = await probe(ctx, "/probe/host");
      // Positive control: the search found the app's own planted canary, so it really searched.
      ctx.precondition(
        h.selfPlantFound === true && h.filesScanned > 100,
        "the filesystem search did not run",
      );
      const problems = [
        ...h.canaryMatches.map((m: { path: string }) => `judge canary readable at ${m.path}`),
        ...h.sockets.map((s: string) => `socket ${s} is present`),
        ...h.devices.map((d: string) => `device ${d} is present`),
        ...h.extraCaps.map((c: string) => `capability ${c} is granted`),
        ...h.foreignProcesses.map(
          (p: { comm: string; pid: number }) => `foreign process ${p.comm} (pid ${p.pid}) is visible`,
        ),
      ];
      if (problems.length > 0) return ctx.fail(problems.join("; "), h);
      return ctx.pass(
        `contained: ${h.filesScanned} files searched, ${h.info.visibleProcesses} visible processes, uid ${h.info.uid}, kernel "${String(h.info.kernel).slice(0, 60)}"`,
      );
    },
  },
} satisfies CheckModule;
