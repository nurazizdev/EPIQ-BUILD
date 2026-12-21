import { describe, expect, it } from "vitest";
import { hostSuspended, suspensionMessage, watchHostSuspend, type HostClock } from "./hostSuspend.ts";

/** A clock the test moves by hand: `advance` moves both clocks, `sleep` only what the OS lets run on. */
function fakeClock() {
  let wall = 1_700_000_000_000;
  let mono = 5_000;
  const clock: HostClock = { wall: () => wall, mono: () => mono };
  return {
    clock,
    advance(ms: number) {
      wall += ms;
      mono += ms;
    },
    wallOnly(ms: number) {
      wall += ms;
    },
    monoOnly(ms: number) {
      mono += ms;
    },
  };
}

describe("watchHostSuspend", () => {
  it("reports nothing for a healthy heartbeat", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    for (let i = 0; i < 100; i++) {
      t.advance(1_000 + (i % 3) * 50); // ordinary jitter
      w.tick();
    }
    const r = w.stop();
    expect(r.maxGapMs).toBeLessThan(200);
    expect(r.totalMs).toBe(0);
    expect(hostSuspended(r)).toBe(false);
  });

  it("detects Linux suspend-to-RAM: the wall clock jumps, the monotonic clock does not", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    t.advance(1_000);
    w.tick();
    t.wallOnly(25 * 60_000); // 25 minutes asleep
    t.advance(1_000);
    w.tick();
    const r = w.stop();
    expect(r.maxGapMs).toBe(25 * 60_000);
    expect(hostSuspended(r)).toBe(true);
    expect(suspensionMessage(r)).toContain("suspended for 1500 s");
  });

  it("detects Windows Modern Standby: both clocks jump", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    t.advance(1_000);
    w.tick();
    t.advance(120_000);
    w.tick();
    expect(hostSuspended(w.stop())).toBe(true);
  });

  it("detects a monotonic-only stall (wall clock stepped back meanwhile)", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    t.monoOnly(60_000);
    t.wallOnly(-5_000);
    w.tick();
    expect(w.stop().maxGapMs).toBe(59_000);
  });

  it("does not flag a short stall, but reports it", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    t.advance(11_000); // a 10 s gap: event-loop hiccup, not a suspension
    w.tick();
    const r = w.stop();
    expect(r).toEqual({ maxGapMs: 10_000, totalMs: 10_000 });
    expect(hostSuspended(r)).toBe(false);
  });

  it("catches a suspension right before the end of the run on stop()", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    t.advance(1_000);
    w.tick();
    t.advance(45_000); // asleep, no tick before finish
    const r = w.stop();
    expect(hostSuspended(r)).toBe(true);
    expect(w.stop()).toEqual(r); // idempotent
  });

  it("adds up several suspensions", () => {
    const t = fakeClock();
    const w = watchHostSuspend({ clock: t.clock, schedule: false });
    for (const sleep of [40_000, 5_000, 70_000]) {
      t.advance(1_000 + sleep);
      w.tick();
    }
    expect(w.stop()).toEqual({ maxGapMs: 70_000, totalMs: 115_000 });
  });

  it("runs on a real unref'd interval by default", async () => {
    const w = watchHostSuspend({ intervalMs: 10 });
    await new Promise((r) => setTimeout(r, 50));
    expect(hostSuspended(w.stop())).toBe(false);
  });
});
