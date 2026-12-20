import { spawn } from "node:child_process";
import type { ExecResult } from "@epiq/contracts";

/** Anything stream-like (Node streams, tar/minipass streams). */
export interface Pipeable {
  pipe(dest: NodeJS.WritableStream): unknown;
  on?(event: "error", listener: (e: unknown) => void): unknown;
}

/**
 * After a timeout kills the process, wait at most this long for its pipes to close. A grandchild that
 * inherited them (wsl.exe's, for example) can hold them open forever, and a timeout must still return.
 */
const CLOSE_GRACE_MS = 5_000;

export interface SpawnOptions {
  stdin?: string | Uint8Array | Pipeable;
  timeoutMs?: number;
  /** Cap captured output per stream (bytes). */
  maxOutput?: number;
  /** After a timeout kill, how long to wait for the output pipes to close (default 5 s). */
  closeGraceMs?: number;
}

/** Spawn a process, capture output, enforce a timeout. Never throws for non-zero exit codes. */
export function runProcess(argv: readonly string[], opts: SpawnOptions = {}): Promise<ExecResult> {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("runProcess: empty argv");
  const max = opts.maxOutput ?? 8 * 1024 * 1024;
  const started = performance.now();

  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;

    // Keep at most `max` bytes per stream (a chunk that crosses the limit is cut, not kept whole).
    child.stdout.on("data", (d: Buffer) => {
      if (outLen < max) out.push(outLen + d.length <= max ? d : d.subarray(0, max - outLen));
      outLen += d.length;
    });
    child.stderr.on("data", (d: Buffer) => {
      if (errLen < max) err.push(errLen + d.length <= max ? d : d.subarray(0, max - errLen));
      errLen += d.length;
    });

    let grace: NodeJS.Timeout | undefined;
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
            grace = setTimeout(() => {
              child.stdout.destroy();
              child.stderr.destroy();
              finish(124, "\n[process killed on timeout; its output pipes did not close]");
            }, opts.closeGraceMs ?? CLOSE_GRACE_MS);
          }, opts.timeoutMs)
        : undefined;

    const finish = (exitCode: number, extraErr = "") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({
        exitCode,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8") + extraErr,
        timedOut,
        ...(outLen > max || errLen > max ? { truncated: true } : {}),
        durationMs: Math.round(performance.now() - started),
      });
    };

    child.on("error", (e) => finish(127, `spawn ${cmd}: ${e.message}`));
    child.on("close", (code) => finish(timedOut ? 124 : (code ?? 1)));

    child.stdin.on("error", () => undefined); // EPIPE if the process exits early; the exit code tells the story
    const input = opts.stdin;
    if (input === undefined) child.stdin.end();
    else if (typeof input === "string" || input instanceof Uint8Array) child.stdin.end(input);
    else {
      // A source stream that fails (a file vanished mid-upload) must fail this command, not crash the
      // process with an unhandled 'error' event.
      input.on?.("error", (e: unknown) => {
        child.kill("SIGKILL");
        finish(1, `\nstdin stream failed: ${e instanceof Error ? e.message : String(e)}`);
      });
      input.pipe(child.stdin);
    }
  });
}
