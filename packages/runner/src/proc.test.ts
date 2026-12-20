import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { runProcess } from "./proc.ts";

const node = (code: string) => [process.execPath, "-e", code];

describe("runProcess", () => {
  it("returns on timeout even when a grandchild keeps the output pipes open", async () => {
    // The child hands its stdio to a grandchild that outlives it (as wsl.exe's can), then hangs. On POSIX
    // the grandchild keeps the pipes open after the kill; Windows closes them anyway, so there this test
    // passes either way.
    const r = await runProcess(
      node(
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' }); setInterval(() => {}, 1000);",
      ),
      { timeoutMs: 500, closeGraceMs: 300 },
    );
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(124);
    expect(r.durationMs).toBeLessThan(3000);
  });

  it("fails the command, instead of crashing, when the stdin stream errors", async () => {
    const input = new Readable({ read() {} });
    const p = runProcess(node("process.stdin.resume(); setTimeout(() => {}, 10000);"), {
      stdin: input,
      timeoutMs: 8000,
    });
    setTimeout(() => input.destroy(new Error("file vanished")), 100);
    const r = await p;
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("file vanished");
  });

  it("keeps at most maxOutput bytes of a stream", async () => {
    const r = await runProcess(node("process.stdout.write('x'.repeat(200000))"), { maxOutput: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.stdout).toHaveLength(1000);
  });
});
