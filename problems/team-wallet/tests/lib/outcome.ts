/**
 * Wording for the JUDGE_SPEC §6 pair rule. A security or reliability FAIL means the attack demonstrably
 * succeeded (data leaked, money or membership changed) or an invariant was demonstrably violated. Checks
 * therefore decide by observed data and state, never by the status code alone:
 *
 * - The attack was answered and refused, but with an undocumented status (400 or 500 instead of 404, say):
 *   PASS with a note. The property holds; a non-conforming status is a contract matter, not a breach.
 * - The attack got no HTTP answer at all (reset, timeout: status 0) and nothing else shows the outcome:
 *   INCONCLUSIVE. We could not observe whether it worked, and "unknown" never counts as secure.
 */
import type { HttpResponse } from "../../../../packages/checker-sdk/src/index.ts";

export function refusedNote(what: string, status: number, documented: string): string {
  const seen =
    status >= 200 && status < 300
      ? `${what} got HTTP ${status}, but no protected data came back and nothing changed`
      : `${what} was refused, but with HTTP ${status} instead of ${documented}`;
  return `${seen}. Not a vulnerability: the property held; the status code is a contract matter, not part of this check`;
}

/** The answer was over the SDK's size limit (HttpResponse.oversized), so a leak in it could not be ruled out. */
export function oversizedNote(what: string): string {
  return `${what} got a response too large to inspect whole, so whether it leaked protected data could not be observed`;
}

export function unansweredNote(what: string, r: Pick<HttpResponse, "text">): string {
  return `${what} got no HTTP answer (${r.text.slice(0, 120)}), so its outcome could not be observed`;
}
