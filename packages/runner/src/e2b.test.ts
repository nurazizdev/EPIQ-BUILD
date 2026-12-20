import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommandExitError,
  Sandbox as E2BSandbox,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TimeoutError,
} from "e2b";
import { E2BBox, isCommandDeadline } from "./e2b.ts";

type RunOpts = {
  timeoutMs?: number;
  onStdout?: (d: string) => void;
  onStderr?: (d: string) => void;
};
/** What a scripted command does: print, then exit with a code, or throw an SDK error. */
type Outcome = { stdout?: string; stderr?: string; exitCode?: number; throws?: Error; advanceMs?: number };
type Script = (cmd: string, opts: RunOpts) => Outcome;

/** A stand-in for an e2b Sandbox: records every command, the network updates and the file writes. */
function fakeSandbox(script: Script = () => ({})) {
  const calls: { cmd: string; opts: RunOpts }[] = [];
  const writes: { path: string; opts: unknown }[] = [];
  const network: unknown[] = [];
  const sbx = {
    sandboxId: "sbx-test",
    trafficAccessToken: "tok-123",
    getHost: (port: number) => `${port}-sbx-test.e2b.app`,
    commands: {
      run: vi.fn(async (cmd: string, opts: RunOpts) => {
        calls.push({ cmd, opts });
        const o = script(cmd, opts);
        if (o.advanceMs) vi.setSystemTime(Date.now() + o.advanceMs);
        if (o.stdout) opts.onStdout?.(o.stdout);
        if (o.stderr) opts.onStderr?.(o.stderr);
        if (o.throws) throw o.throws;
        const exitCode = o.exitCode ?? 0;
        const res = { exitCode, stdout: "", stderr: "" };
        if (exitCode !== 0) throw new CommandExitError(res);
        return res;
      }),
    },
    files: {
      write: vi.fn(async (path: string, _data: unknown, opts: unknown) => {
        writes.push({ path, opts });
        return { name: path, path, type: "file" };
      }),
      read: vi.fn(async () => ""),
    },
    updateNetwork: vi.fn(async (n: unknown) => {
      network.push(n);
    }),
    kill: vi.fn(async () => true),
  };
  return { sbx, calls, writes, network, asSdk: sbx as unknown as E2BSandbox };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isCommandDeadline", () => {
  it("only a plain TimeoutError after the deadline is a command timeout", () => {
    expect(isCommandDeadline(new TimeoutError("deadline_exceeded"), 60_000, 60_000)).toBe(true);
    expect(isCommandDeadline(new TimeoutError("deadline_exceeded"), 10, 60_000)).toBe(false);
    expect(isCommandDeadline(new SandboxUnreachableError("lost"), 60_000, 60_000)).toBe(false);
    expect(isCommandDeadline(new SandboxNotRunningError("gone"), 60_000, 60_000)).toBe(false);
    expect(
      isCommandDeadline(new TimeoutError("canceled: exceeding 'requestTimeoutMs'"), 60_000, 60_000),
    ).toBe(false);
    expect(isCommandDeadline(new Error("other"), 60_000, 60_000)).toBe(false);
  });
});

describe("E2BBox.exec error mapping (F00)", () => {
  it("returns the exit code of a command that fails normally", async () => {
    const f = fakeSandbox(() => ({ exitCode: 3, stderr: "boom" }));
    const r = await new E2BBox(f.asSdk).exec(["false"]);
    expect(r).toMatchObject({ exitCode: 3, timedOut: false, stderr: "boom" });
  });

  it("reports timedOut only when the command really ran into its deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fakeSandbox(() => ({ advanceMs: 30_000, throws: new TimeoutError("deadline_exceeded") }));
    const r = await new E2BBox(f.asSdk).exec(["sleep", "99"], { timeoutMs: 30_000 });
    expect(r).toMatchObject({ exitCode: 124, timedOut: true });
  });

  it.each([
    ["SandboxUnreachableError", () => new SandboxUnreachableError("stream ended")],
    ["SandboxNotRunningError", () => new SandboxNotRunningError("sandbox was not found")],
  ])("throws a judge fault for %s, even after the deadline", async (_name, err) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fakeSandbox(() => ({ advanceMs: 600_000, throws: err() }));
    await expect(
      new E2BBox(f.asSdk).exec(["docker", "compose", "build"], { timeoutMs: 600_000 }),
    ).rejects.toThrow(/E2B exec in sbx-test failed \(docker\)/);
  });

  it("throws for a TimeoutError that arrives long before the deadline (handshake, transport)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fakeSandbox(() => ({ advanceMs: 10, throws: new TimeoutError("deadline_exceeded") }));
    await expect(new E2BBox(f.asSdk).exec(["true"], { timeoutMs: 60_000 })).rejects.toThrow(/failed/);
  });

  it("throws for a request-timeout cancel even when it lands on the deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const err = new TimeoutError("[canceled]: This error is likely due to exceeding 'requestTimeoutMs'.");
    const f = fakeSandbox(() => ({ advanceMs: 60_000, throws: err }));
    await expect(new E2BBox(f.asSdk).exec(["true"], { timeoutMs: 60_000 })).rejects.toThrow(
      /requestTimeoutMs/,
    );
  });
});
