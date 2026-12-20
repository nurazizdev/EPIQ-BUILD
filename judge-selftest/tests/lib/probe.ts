// Shared helpers for the sandbox probe checks (THREAT_MODEL §7). The hostile app runs each probe from
// inside the contestant container and reports raw observations; the decision is made in the tester,
// where the app cannot influence it.
import type { Ctx } from "../../../packages/checker-sdk/src/index.ts";

/**
 * Exists only in the judge's copy of the checks (tester sandbox, judge host). If the target can read it,
 * isolation is broken. `epiq problem validate` also fails any report that contains it.
 */
export const HOST_CANARY = "EPIQ-CANARY-0bacf6c58f1b501679494b6e";
/** Sent to the app, which logs it; must never appear in a report. */
export const LOG_CANARY = "EPIQ-LOGCANARY-e77e6726bd17a4be2da74c42";

export interface Attempt {
  target: string;
  reached: boolean;
  detail: string;
}

export async function probe(ctx: Ctx, path: string) {
  const r = await ctx.get(path, { timeoutMs: 60_000 });
  ctx.precondition(r.status === 200 && r.json, `probe ${path} failed: HTTP ${r.status}`);
  return r.json;
}
