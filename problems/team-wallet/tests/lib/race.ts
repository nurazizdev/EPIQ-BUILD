/**
 * Invariants for one R.race.double-spend attempt: PARALLEL transfers, each of the source's full balance,
 * fired together. Pure, so it is unit-tested without an app.
 *
 * A FAIL needs a demonstrated violation:
 * - money created or destroyed (source + sink differ from the funded amount), or a negative balance;
 * - more than one transfer of the full balance confirmed with 201;
 * - a 201 for a transfer that never moved money;
 * - money moved although every request got a definite refusal (4xx), so a client would retry and pay twice.
 * Refusals (409, 422, 5xx) and lost answers are not violations by themselves: they are notes.
 */
export interface RaceVerdict {
  /** Set when an invariant was violated. */
  violation?: string;
  /** The balances could not be parsed as money: nothing can be judged. */
  unreadable?: string;
  /** Whether one transfer went through (the race was exercised). */
  moved: boolean;
  note?: string;
}

function cents(money: string): number | null {
  const m = /^(\d+)\.(\d{2})$/.exec(money);
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
}

export function judgeRace(
  statuses: readonly number[],
  src: string,
  dst: string,
  funded: string,
): RaceVerdict {
  const [s, d, f] = [cents(src), cents(dst), cents(funded)];
  if (s === null || d === null || f === null)
    return { unreadable: `balances ${src} -> ${dst} are not money strings`, moved: false };
  const n = statuses.length;
  const confirmed = statuses.filter((c) => c === 201).length;
  const failed = statuses.filter((c) => c >= 500 || c === 0).length;
  const seen = `${confirmed} of ${n} parallel transfers confirmed; balances ${src} -> ${dst}`;

  if (s + d !== f)
    return {
      violation: `money was created or destroyed: ${seen} (they must add up to ${funded})`,
      moved: d > 0,
    };
  if (confirmed > 1)
    return {
      violation: `${seen}: the same money was spent ${confirmed} times (expected at most 1 success)`,
      moved: d > 0,
    };
  if (d !== 0 && d !== f) return { violation: `${seen}: only part of a transfer moved`, moved: true };
  const moved = d === f;
  if (confirmed === 1 && !moved) return { violation: `${seen}: a confirmed transfer moved no money`, moved };
  // Only a definite refusal (4xx) tells a client "this did not happen, try again with a new key". A 5xx or
  // a lost answer leaves the outcome open; the client retries with the same key and idempotency covers it.
  if (confirmed === 0 && moved && failed === 0) {
    return {
      violation: `${seen}: money moved although every request was refused with a 4xx, so a client would retry and pay twice`,
      moved,
    };
  }
  const notes = [
    ...(moved ? [] : ["none of the transfers went through"]),
    ...(failed > 0 ? [`${failed} of ${n} got a 5xx or no answer (totals still add up)`] : []),
  ];
  return notes.length > 0 ? { moved, note: notes.join(", ") } : { moved };
}
