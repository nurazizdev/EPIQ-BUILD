/**
 * Runner interface (ARCHITECTURE §Judge internals, ADR-0005). The pipeline in @epiq/judge-core talks only to
 * these types; implementations live in @epiq/runner (docker-insecure-dev now, E2B and Firecracker later).
 *
 * Model: a *target* sandbox runs the contestant's compose project with its own Docker daemon; a *tester*
 * sandbox runs the checker harness and can reach exactly the target's app port. Neither has any other
 * network access once the target is locked.
 */

export interface ExecOptions {
  /**
   * Wall-clock limit. When it expires the command is killed INSIDE the sandbox (killing only a local
   * client would leave it running there) and the result has timedOut: true.
   */
  timeoutMs?: number;
  /** Bytes or text written to the command's stdin. */
  stdin?: string | Uint8Array;
  /** Capture limit per stream, in bytes (default 8 MiB). Output beyond it is dropped and `truncated` set. */
  maxOutput?: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Output exceeded the capture limit and was cut off. */
  truncated?: boolean;
  durationMs: number;
}

export interface Sandbox {
  readonly id: string;
  exec(cmd: readonly string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Copy a local directory into the sandbox; `ignore` gets POSIX paths relative to localDir. */
  uploadDir(
    localDir: string,
    remoteDir: string,
    opts?: { ignore?: (relPath: string) => boolean },
  ): Promise<void>;
  writeFile(remotePath: string, content: string): Promise<void>;
  readFile(remotePath: string): Promise<string | null>;
  destroy(): Promise<void>;
}

export interface TargetSandbox extends Sandbox {
  /** Base URL at which the tester reaches the app's port 8080, e.g. http://epiq-target-abc:8080. */
  readonly appUrl: string;
  /** Headers the tester must send with every request (e.g. an E2B traffic access token). */
  readonly appHeaders: Readonly<Record<string, string>>;
  /** Remove internet access (after the build). Must throw if egress still works afterwards. */
  lockNetwork(): Promise<void>;
}

export interface CreateTargetOptions {
  runId: string;
  vcpu: number;
  memoryGib: number;
}

export interface Runner {
  /** Recorded in every report; production refuses verdicts from "docker-insecure-dev". */
  readonly runnerClass: string;
  createTarget(opts: CreateTargetOptions): Promise<TargetSandbox>;
  createTester(opts: { runId: string; target: TargetSandbox }): Promise<Sandbox>;
}
