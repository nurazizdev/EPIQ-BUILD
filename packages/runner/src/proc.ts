import { spawn } from "node:child_process";
import type { ExecResult } from "@epiq/contracts";

/** Anything stream-like (Node streams, tar/minipass streams). */
export interface Pipeable {
  pipe(dest: NodeJS.WritableStream): unknown;
}

export interface SpawnOptions {
  stdin?: string | Uint8Array | Pipeable;
  timeoutMs?: number;
  /** Cap captured output per stream (bytes). */
  maxOutput?: number;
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

    child.stdout.on("data", (d: Buffer) => {
      if (outLen < max) out.push(d);
      outLen += d.length;
    });
    child.stderr.on("data", (d: Buffer) => {
      if (errLen < max) err.push(d);
      errLen += d.length;
    });

    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, opts.timeoutMs)
        : undefined;

    const finish = (exitCode: number, extraErr = "") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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
    else input.pipe(child.stdin);
  });
}
