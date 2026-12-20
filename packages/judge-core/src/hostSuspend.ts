/**
 * Host suspension detection. When the judge host sleeps (laptop standby, a paused VM, a long stall),
 * every timer and deadline of the run expires at once on resume. The pipeline would then read those
 * expiries as the submission's fault (BUILD_FAILED, BOOT_FAILED, "time limit exceeded") or as a spurious
 * judge fault. A heartbeat that measures the gaps between its own ticks tells the two apart: a gap far
 * longer than the interval means the whole process was frozen, and the run must be repeated.
 *
 * Both clocks are watched because they disagree about sleep: the wall clock always jumps forward, while
 * the monotonic clock stops during Linux suspend-to-RAM but keeps running through Windows Modern
 * Standby. A forward wall-clock step (manual change, large NTP correction) also counts as a gap; a rerun
 * is the safe answer to that too.
 */

export interface HostClock {
  /** Wall clock, ms (Date.now). */
  wall(): number;
  /** Monotonic clock, ms (performance.now). */
  mono(): number;
}

export const SYSTEM_CLOCK: HostClock = { wall: () => Date.now(), mono: () => performance.now() };

/** A gap this long invalidates the run: no honest timer in the pipeline survives it. */
export const SUSPEND_THRESHOLD_MS = 30_000;
/** Gaps above this are added to `totalMs` (ordinary event-loop jitter stays out of the report). */
const STALL_REPORT_MS = 2_000;

export interface StallReport {
  /** Longest gap between two heartbeat ticks, beyond the interval itself. */
  maxGapMs: number;
  /** Sum of all gaps longer than a couple of seconds. */
  totalMs: number;
}

export interface HostSuspendWatch {
  /** Record a heartbeat (called by the interval; tests call it directly). */
  tick(): void;
  /** Take a final reading and stop the heartbeat. Safe to call more than once. */
  stop(): StallReport;
}

export interface WatchOptions {
  clock?: HostClock;
  intervalMs?: number;
  /** Start a real interval (default). Tests pass false and call tick() themselves. */
  schedule?: boolean;
}

export function watchHostSuspend(opts: WatchOptions = {}): HostSuspendWatch {
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const intervalMs = opts.intervalMs ?? 1_000;
  let lastWall = clock.wall();
  let lastMono = clock.mono();
  const report: StallReport = { maxGapMs: 0, totalMs: 0 };

  const tick = () => {
    const wall = clock.wall();
    const mono = clock.mono();
    // A backwards wall-clock step gives a negative delta; the monotonic delta still covers the tick.
    const gap = Math.max(0, Math.max(wall - lastWall, mono - lastMono) - intervalMs);
    lastWall = wall;
    lastMono = mono;
    report.maxGapMs = Math.max(report.maxGapMs, Math.round(gap));
    if (gap > STALL_REPORT_MS) report.totalMs += Math.round(gap);
  };

  // unref: the heartbeat must never keep the CLI alive on its own.
  const timer = opts.schedule === false ? undefined : setInterval(tick, intervalMs);
  timer?.unref();
  let stopped = false;

  return {
    tick,
    stop: () => {
      if (!stopped) {
        stopped = true;
        if (timer) clearInterval(timer);
        // The last stretch since the previous tick: a suspension just before the end counts too.
        tick();
      }
      return { ...report };
    },
  };
}

export function hostSuspended(r: StallReport): boolean {
  return r.maxGapMs >= SUSPEND_THRESHOLD_MS;
}

export function suspensionMessage(r: StallReport): string {
  const secs = Math.round(Math.max(r.totalMs, r.maxGapMs) / 1000);
  return `the judge host was suspended for ${secs} s during the run (every timer expired at once); rerun`;
}
