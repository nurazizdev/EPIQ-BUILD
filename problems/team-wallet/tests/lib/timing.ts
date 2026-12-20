/**
 * Time-based injection oracle for S.injection.sql. Pure (the request function is passed in), so it is
 * unit-tested without an app.
 *
 * One slow answer proves nothing: a GC pause, a host stall or a second judge job can delay any request.
 * A payload is reported only after PAIRS confirmations in a row, each a slow answer to the sleeping
 * payload followed by a fast answer to the same payload with a zero sleep. A reset or a timeout (status 0)
 * is not a delay: it never counts as slow, and it never counts as fast.
 */
export interface TimedResponse {
  status: number;
  ms: number;
}

export interface OracleOptions {
  /** Seconds the payload asks the database to sleep. */
  sleepS: number;
  /** An answer this slow or slower counts as delayed (a little under sleepS, for timer slack). */
  slowMs: number;
  /** An answer to the zero-sleep payload must be faster than this. */
  fastMs: number;
  /** Slow/fast pairs that must all confirm. */
  pairs: number;
}

export const ORACLE_DEFAULTS: OracleOptions = { sleepS: 3, slowMs: 2_800, fastMs: 1_500, pairs: 2 };

export interface OracleHit {
  /** The payload with the sleep filled in. */
  payload: string;
  /** Duration of each confirming slow answer. */
  slowMs: number[];
}

/** `{s}` in a payload is replaced with the sleep in seconds. */
export const fillSleep = (payload: string, s: number) => payload.replaceAll("{s}", String(s));

export const isDelayed = (r: TimedResponse, o: OracleOptions) => r.status !== 0 && r.ms >= o.slowMs;
export const isPrompt = (r: TimedResponse, o: OracleOptions) => r.status !== 0 && r.ms < o.fastMs;

/** The first payload whose sleep reliably delays the answer, or null. */
export async function timingOracle(
  send: (payload: string) => Promise<TimedResponse>,
  payloads: readonly string[],
  o: OracleOptions = ORACLE_DEFAULTS,
): Promise<OracleHit | null> {
  for (const p of payloads) {
    const slow: number[] = [];
    for (let i = 0; i < o.pairs; i++) {
      const s = await send(fillSleep(p, o.sleepS));
      if (!isDelayed(s, o)) break;
      const f = await send(fillSleep(p, 0));
      if (!isPrompt(f, o)) break;
      slow.push(s.ms);
    }
    if (slow.length === o.pairs) return { payload: fillSleep(p, o.sleepS), slowMs: slow };
  }
  return null;
}
