/**
 * Running the stage tools (Schemathesis, k6) inside the tester, and telling apart how they ended.
 *
 * Node reports a child killed by a signal as `code: null`. That is not "could not be started": the kernel's
 * OOM killer does exactly that when the app's huge responses blow up the tool's memory (finding F20). Only
 * an 'error' event before the child spawned means the tool is missing, which is the judge's fault.
 */
import { spawn } from "node:child_process";

export interface ToolRun {
  /** Set when the tool never started (missing binary, bad cwd): a judge-side problem. */
  spawnError?: string;
  code: number | null;
  signal: string | null;
  /** Our own time limit fired and we killed it. */
  killedByUs: boolean;
  stdout: string;
  /** The last 4,000 characters. */
  stderr: string;
}

export type ToolEnd =
  | { kind: "not-started"; detail: string }
  | { kind: "timed-out" }
  | { kind: "killed"; signal: string }
  | { kind: "exited"; code: number };

export function classifyEnd(r: Pick<ToolRun, "spawnError" | "code" | "signal" | "killedByUs">): ToolEnd {
  if (r.spawnError !== undefined) return { kind: "not-started", detail: r.spawnError };
  if (r.killedByUs) return { kind: "timed-out" };
  if (r.code === null) return { kind: "killed", signal: r.signal ?? "an unknown signal" };
  return { kind: "exited", code: r.code };
}

/** "killed by SIGKILL": the likely cause, for messages. */
export function killedMessage(tool: string, signal: string): string {
  const oom =
    signal === "SIGKILL" ? ", most likely out of memory (the app's responses may be too large)" : "";
  return `${tool} was killed by ${signal} before it finished${oom}`;
}

/** Removes secrets (tokens, runner headers) from tool output before it goes into a report. */
export function scrub(text: string, secrets: readonly string[]): string {
  let s = text;
  for (const v of secrets) if (v) s = s.split(v).join("[Filtered]");
  return s;
}

/** The last `lines` non-empty lines of tool output, on one line. */
export function tail(text: string, lines = 3): string {
  return text
    .trim()
    .split("\n")
    .filter((l) => l.trim())
    .slice(-lines)
    .join(" | ");
}

export function runTool(
  cmd: string,
  args: string[],
  opts: {
    env: Record<string, string>;
    timeoutMs: number;
    cwd?: string;
    stdoutLimit?: number;
    /** Pass ctx.signal: when the judge cancels the check at its phase cap, the tool is killed too. */
    signal?: AbortSignal;
  },
): Promise<ToolRun> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, {
      env: { ...process.env, ...opts.env },
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let spawned = false;
    let killedByUs = false;
    let settled = false;
    const cancel = () => p.kill("SIGKILL");
    const finish = (r: Omit<ToolRun, "stdout" | "stderr" | "killedByUs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", cancel);
      resolve({ ...r, killedByUs, stdout, stderr });
    };
    // Keep the head of stdout (Schemathesis prints failure details first, the summary last).
    p.stdout.on("data", (d: Buffer) => {
      if (stdout.length < (opts.stdoutLimit ?? 256_000)) stdout += d.toString();
    });
    p.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const timer = setTimeout(() => {
      killedByUs = true;
      p.kill("SIGKILL");
    }, opts.timeoutMs);
    // A cancelled check must not keep generating traffic into the next one.
    if (opts.signal?.aborted) cancel();
    else opts.signal?.addEventListener("abort", cancel, { once: true });
    p.on("spawn", () => (spawned = true));
    p.on("error", (e) => {
      if (!spawned) finish({ spawnError: String(e), code: null, signal: null });
    });
    p.on("close", (code, signal) => finish({ code, signal }));
  });
}
