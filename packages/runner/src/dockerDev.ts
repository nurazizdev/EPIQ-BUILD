/**
 * DockerDevRunner: runner class "docker-insecure-dev" (ADR-0005). LOCAL DEVELOPMENT ONLY.
 *
 * Mimics the E2B layout with plain Docker:
 *   - target  = privileged docker:dind container (the contestant's compose project runs inside it)
 *   - tester  = epiq/tester:dev container (Node 24, runs the checker harness)
 *   - per-run `--internal` network shared by both; the target is also on `epiq-infra` (internet + registry
 *     mirror) until lockNetwork() disconnects it.
 *
 * NOT a security boundary: a privileged container can escape to the host. Never run untrusted submissions
 * with this runner. Dev builds also skip the registry allowlist that production enforces.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, type Stats } from "node:fs";
import { create as tarCreate, type Pack, type ReadEntry } from "tar";
import type {
  CreateTargetOptions,
  ExecOptions,
  ExecResult,
  Runner,
  Sandbox,
  TargetSandbox,
} from "@epiq/contracts";
import { runProcess, type SpawnOptions } from "./proc.ts";

export const DIND_IMAGE = "docker:29-dind";
export const TESTER_IMAGE = "epiq/tester:dev";
const INFRA_NETWORK = "epiq-infra";
const MIRROR = "epiq-registry-mirror";
const TARGET_PIDS_LIMIT = 4096;
/** Every Docker CLI call is bounded: a wedged daemon must end a run as JUDGE_ERROR, not hang it forever. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** The local client outlives the in-sandbox limit by this much, so the in-sandbox kill fires first. */
const CLIENT_GRACE_MS = 10_000;

/**
 * Bound a command INSIDE the sandbox. Killing the local `docker exec` client on timeout does not signal the
 * process in the container (there is no API to kill an exec; moby/moby#35703), so the command would keep
 * running there. `timeout -s KILL` exists in busybox (dind, alpine tester) and coreutils.
 */
export function boundInSandbox(
  cmd: readonly string[],
  timeoutMs: number,
): { argv: string[]; seconds: number; clientTimeoutMs: number } {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return {
    argv: ["timeout", "-s", "KILL", String(seconds), ...cmd],
    seconds,
    clientTimeoutMs: seconds * 1000 + CLIENT_GRACE_MS,
  };
}

/** A command killed by its in-sandbox `timeout` (exit 137, or 124 from coreutils) timed out. */
export function markInSandboxTimeout(r: ExecResult, seconds: number): ExecResult {
  const killed = r.exitCode === 137 || r.exitCode === 124;
  if (r.timedOut || !killed || r.durationMs < seconds * 1000 - 1000) return r;
  return { ...r, exitCode: 124, timedOut: true };
}

const isNotFound = (r: ExecResult) => /no such (container|network)|not found/i.test(r.stderr);

/**
 * Files git records as executable, by POSIX path relative to `dir`; null when `dir` is not in a git
 * checkout. On Windows the file system has no exec bits (stat reports 0o666), so an upload would turn
 * every `./start.sh`, `gradlew` or `mvnw` into a non-executable file.
 */
export function gitExecutables(dir: string): Set<string> | null {
  const r = spawnSync("git", ["-C", dir, "ls-files", "-s", "-z"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  const out = new Set<string>();
  for (const rec of r.stdout.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0 && rec.startsWith("100755 ")) out.add(rec.slice(tab + 1));
  }
  return out;
}

/**
 * Tar stream of `localDir` for upload. On Windows, exec bits come from git's index when the directory is a
 * git checkout (`gitModes` forces this on other platforms, for tests).
 */
export function tarSource(
  localDir: string,
  opts: { ignore?: (relPath: string) => boolean; gitModes?: boolean } = {},
): Pack {
  const ignore = opts.ignore;
  const executables = (opts.gitModes ?? process.platform === "win32") ? gitExecutables(localDir) : null;
  const filter =
    ignore || executables
      ? (p: string, stat: Stats | ReadEntry) => {
          const rel = p.replace(/^\.\//, "").replace(/\\/g, "/");
          if (ignore?.(rel)) return false;
          // tar reads the header mode from this same Stats object.
          if (executables?.has(rel)) stat.mode = (stat.mode ?? 0o644) | 0o111;
          return true;
        }
      : undefined;
  return tarCreate({ cwd: localDir, portable: true, ...(filter ? { filter } : {}) }, ["."]);
}

export interface DockerDevRunnerOptions {
  /** Command prefix for the Docker CLI. Default: $EPIQ_DOCKER_CMD, else `wsl.exe -d Ubuntu --exec docker` on Windows, else `docker`. */
  dockerCmd?: string[];
  /** Path to tester-image/Dockerfile (built on first use, rebuilt when it changes). */
  testerDockerfile: string;
  log?: (line: string) => void;
  /** Timeout for Docker CLI calls that do not set their own. Default 120 s. */
  defaultTimeoutMs?: number;
}

export function defaultDockerCmd(): string[] {
  const env = process.env["EPIQ_DOCKER_CMD"];
  if (env) return env.split(" ").filter(Boolean);
  return process.platform === "win32" ? ["wsl.exe", "-d", "Ubuntu", "--exec", "docker"] : ["docker"];
}

export class DockerDevRunner implements Runner {
  readonly runnerClass = "docker-insecure-dev";
  private readonly docker: string[];
  private readonly opts: DockerDevRunnerOptions;
  private infraReady: Promise<void> | null = null;

  constructor(opts: DockerDevRunnerOptions) {
    this.opts = opts;
    if (process.env["NODE_ENV"] === "production") {
      throw new Error(
        "DockerDevRunner is not a security boundary and refuses to run with NODE_ENV=production",
      );
    }
    this.docker = opts.dockerCmd ?? defaultDockerCmd();
  }

  /** Run a Docker CLI command on the host daemon. Always bounded (default 120 s). */
  dockerRun(args: readonly string[], opts: SpawnOptions = {}): Promise<ExecResult> {
    return runProcess([...this.docker, ...args], {
      ...opts,
      timeoutMs: opts.timeoutMs ?? this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  }

  private async must(args: readonly string[], what: string, opts?: SpawnOptions): Promise<ExecResult> {
    const r = await this.dockerRun(args, opts);
    if (r.exitCode !== 0)
      throw new Error(`${what} failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-2000)}`);
    return r;
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  /** One-time host setup: infra network, pull-through registry mirror, tester image. Idempotent. */
  ensureInfra(): Promise<void> {
    this.infraReady ??= this.setupInfra().catch((e: unknown) => {
      this.infraReady = null;
      throw e;
    });
    return this.infraReady;
  }

  private async setupInfra(): Promise<void> {
    if ((await this.dockerRun(["network", "inspect", INFRA_NETWORK])).exitCode !== 0) {
      await this.must(["network", "create", INFRA_NETWORK], "create infra network");
    }

    // Pull-through cache for Docker Hub so repeated runs do not hit anonymous pull rate limits.
    const mirror = await this.dockerRun(["inspect", "-f", "{{.State.Running}}", MIRROR]);
    if (mirror.exitCode !== 0) {
      this.log("starting registry mirror (first run only)");
      await this.must(
        [
          "run",
          "-d",
          "--name",
          MIRROR,
          "--restart",
          "unless-stopped",
          "--network",
          INFRA_NETWORK,
          "-e",
          "REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io",
          "-v",
          "epiq-registry-cache:/var/lib/registry",
          "registry:2",
        ],
        "start registry mirror",
        { timeoutMs: 300_000 },
      );
    } else if (mirror.stdout.trim() !== "true") {
      await this.must(["start", MIRROR], "start registry mirror");
    }

    const dockerfile = readFileSync(this.opts.testerDockerfile, "utf8");
    const sha = createHash("sha256").update(dockerfile).digest("hex").slice(0, 16);
    const label = await this.dockerRun([
      "image",
      "inspect",
      "-f",
      '{{index .Config.Labels "epiq.dockerfile-sha"}}',
      TESTER_IMAGE,
    ]);
    if (label.exitCode !== 0 || label.stdout.trim() !== sha) {
      this.log(`building ${TESTER_IMAGE}`);
      await this.must(
        ["build", "-t", TESTER_IMAGE, "--label", `epiq.dockerfile-sha=${sha}`, "-"],
        "build tester image",
        {
          stdin: dockerfile,
          timeoutMs: 600_000,
        },
      );
    }

    if ((await this.dockerRun(["image", "inspect", DIND_IMAGE])).exitCode !== 0) {
      this.log(`pulling ${DIND_IMAGE}`);
      await this.must(["pull", DIND_IMAGE], `pull ${DIND_IMAGE}`, { timeoutMs: 600_000 });
    }
  }

  async createTarget(o: CreateTargetOptions): Promise<TargetSandbox> {
    await this.ensureInfra();
    const net = `epiq-run-${o.runId}`;
    const name = `epiq-target-${o.runId}`;
    await this.must(
      ["network", "create", "--internal", "--label", `epiq.run=${o.runId}`, net],
      "create run network",
    );
    // From here on, a failure must not leak the network or the container (leaked networks exhaust
    // Docker's address pools after a few dozen runs).
    const target = new DockerTarget(this, name, o.runId, `http://${name}:8080`);
    try {
      await this.startTarget(o, name, net);
    } catch (e) {
      const undo = await target.destroy().then(
        () => "",
        (d: unknown) => `; cleanup also failed: ${d instanceof Error ? d.message : String(d)}`,
      );
      throw new Error(`${e instanceof Error ? e.message : String(e)}${undo}`, { cause: e });
    }
    return target;
  }

  private async startTarget(o: CreateTargetOptions, name: string, net: string): Promise<void> {
    await this.must(
      [
        "run",
        "-d",
        "--privileged",
        "--name",
        name,
        "--label",
        `epiq.run=${o.runId}`,
        "--network",
        INFRA_NETWORK,
        "--memory",
        `${o.memoryGib}g`,
        // No swap: the memory limit is the limit, as in a microVM.
        "--memory-swap",
        `${o.memoryGib}g`,
        "--cpus",
        String(o.vcpu),
        // Bounds everything in the target, including `docker build` RUN steps, which compose pids_limit
        // does not cover. A fork bomb exhausts this budget, not the WSL kernel's.
        "--pids-limit",
        String(TARGET_PIDS_LIMIT),
        "-e",
        "DOCKER_TLS_CERTDIR=",
        DIND_IMAGE,
        // Explicit dockerd args: unix socket only (no TCP listener, no TLS cert generation).
        "dockerd",
        "--host=unix:///var/run/docker.sock",
        `--registry-mirror=http://${MIRROR}:5000`,
        `--insecure-registry=${MIRROR}:5000`,
      ],
      "start target sandbox",
    );
    await this.must(["network", "connect", net, name], "connect target to run network");

    const probe = new DockerSandbox(this, name);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const r = await probe.exec(["docker", "info", "--format", "{{.ServerVersion}}"], {
        timeoutMs: 10_000,
      });
      if (r.exitCode === 0) break;
      if (Date.now() > deadline)
        throw new Error(`inner Docker daemon did not start: ${r.stderr.trim().slice(-500)}`);
      await new Promise((res) => setTimeout(res, 500));
    }
  }

  async createTester(o: { runId: string; target: TargetSandbox }): Promise<Sandbox> {
    await this.ensureInfra();
    const name = `epiq-tester-${o.runId}`;
    await this.must(
      [
        "run",
        "-d",
        "--name",
        name,
        "--label",
        `epiq.run=${o.runId}`,
        "--network",
        `epiq-run-${o.runId}`,
        "--memory",
        "1g",
        "--cpus",
        "1",
        "--pids-limit",
        "512",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        TESTER_IMAGE,
      ],
      "start tester sandbox",
    );
    return new DockerTester(this, name);
  }

  /** Remove every container and network left over from earlier runs. */
  async cleanup(): Promise<number> {
    const ps = await this.dockerRun(["ps", "-aq", "--filter", "label=epiq.run"]);
    const ids = ps.stdout.split(/\s+/).filter(Boolean);
    if (ids.length) await this.dockerRun(["rm", "-f", "-v", ...ids]);
    const nets = await this.dockerRun(["network", "ls", "-q", "--filter", "label=epiq.run"]);
    const netIds = nets.stdout.split(/\s+/).filter(Boolean);
    if (netIds.length) await this.dockerRun(["network", "rm", ...netIds]);
    return ids.length;
  }

  /**
   * Remove everything left of one run: containers labelled with it (a tester whose destroy failed, for
   * example), then its network. Throws with every failure; a resource that is already gone is fine.
   */
  async removeRun(runId: string): Promise<void> {
    const problems: string[] = [];
    const ps = await this.dockerRun(["ps", "-aq", "--filter", `label=epiq.run=${runId}`]);
    if (ps.exitCode !== 0) problems.push(`list containers: ${ps.stderr.trim().slice(-300)}`);
    const ids = ps.stdout.split(/\s+/).filter(Boolean);
    if (ids.length > 0) {
      const rm = await this.dockerRun(["rm", "-f", "-v", ...ids]);
      if (rm.exitCode !== 0 && !isNotFound(rm)) problems.push(`rm: ${rm.stderr.trim().slice(-300)}`);
    }
    const net = await this.dockerRun(["network", "rm", `epiq-run-${runId}`]);
    if (net.exitCode !== 0 && !isNotFound(net)) problems.push(`network rm: ${net.stderr.trim().slice(-300)}`);
    if (problems.length > 0) throw new Error(`could not remove run ${runId}: ${problems.join("; ")}`);
  }
}

class DockerSandbox implements Sandbox {
  protected readonly runner: DockerDevRunner;
  readonly id: string;

  constructor(runner: DockerDevRunner, id: string) {
    this.runner = runner;
    this.id = id;
  }

  async exec(cmd: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.execRaw(cmd, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts);
  }

  /** `docker exec`, with the command bounded inside the container as well as by the local client. */
  protected async execRaw(
    cmd: readonly string[],
    timeoutMs: number,
    opts: { stdin?: SpawnOptions["stdin"]; maxOutput?: number },
  ): Promise<ExecResult> {
    const bound = boundInSandbox(cmd, timeoutMs);
    const interactive = opts.stdin !== undefined ? ["-i"] : [];
    const r = await this.runner.dockerRun(["exec", ...interactive, this.id, ...bound.argv], {
      timeoutMs: bound.clientTimeoutMs,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.maxOutput !== undefined ? { maxOutput: opts.maxOutput } : {}),
    });
    return markInSandboxTimeout(r, bound.seconds);
  }

  async uploadDir(
    localDir: string,
    remoteDir: string,
    opts: { ignore?: (relPath: string) => boolean } = {},
  ): Promise<void> {
    const stream = tarSource(localDir, opts.ignore ? { ignore: opts.ignore } : {});
    const r = await this.execRaw(["sh", "-c", 'mkdir -p "$1" && tar -x -C "$1"', "sh", remoteDir], 300_000, {
      stdin: stream,
    });
    if (r.exitCode !== 0) throw new Error(`upload to ${this.id}:${remoteDir} failed: ${r.stderr.trim()}`);
  }

  async writeFile(remotePath: string, content: string): Promise<void> {
    const r = await this.exec(["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", remotePath], {
      stdin: content,
      timeoutMs: 60_000,
    });
    if (r.exitCode !== 0) throw new Error(`write ${this.id}:${remotePath} failed: ${r.stderr.trim()}`);
  }

  async readFile(remotePath: string): Promise<string | null> {
    const r = await this.exec(["cat", remotePath], { timeoutMs: 60_000 });
    return r.exitCode === 0 ? r.stdout : null;
  }

  async destroy(): Promise<void> {
    const r = await this.runner.dockerRun(["rm", "-f", "-v", this.id]);
    if (r.exitCode !== 0 && !isNotFound(r))
      throw new Error(`could not remove ${this.id}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  }
}

/**
 * Egress probe after the network lock: an IP literal and a DNS name must both be unreachable. Any HTTP
 * answer means the network is open, an error status included: busybox wget exits 1 for "server returned
 * error: HTTP/1.1 403" exactly as for an unreachable host, so the output decides, not the exit code. The
 * PROBED marker proves the script ran to the end.
 */
export const DEV_EGRESS_PROBE =
  'for u in http://1.1.1.1/ http://example.com/; do o=$(wget -T 3 -O /dev/null "$u" 2>&1) && echo OPEN; ' +
  'case "$o" in *"server returned error"*|*"HTTP/"*) echo OPEN;; esac; done; echo PROBED';

/**
 * The tester. busybox `timeout` kills only its direct child, so a harness that timed out could leave k6 or
 * schemathesis children generating load into the next batch. The tester runs one command at a time, so
 * after a timeout everything in it except PID 1 (`sleep infinity`) is killed.
 */
class DockerTester extends DockerSandbox {
  protected override async execRaw(
    cmd: readonly string[],
    timeoutMs: number,
    opts: { stdin?: SpawnOptions["stdin"]; maxOutput?: number },
  ): Promise<ExecResult> {
    const r = await super.execRaw(cmd, timeoutMs, opts);
    if (r.timedOut) {
      const k = await this.runner.dockerRun(["exec", this.id, "kill", "-9", "-1"], { timeoutMs: 15_000 });
      // kill exits non-zero when nothing was left to kill; only a failed exec itself is worth noting.
      if (k.timedOut || k.exitCode >= 125)
        return {
          ...r,
          stderr: `${r.stderr}\n[could not kill leftover processes in ${this.id}: ${k.stderr.trim().slice(-200)}]`,
        };
    }
    return r;
  }
}

class DockerTarget extends DockerSandbox implements TargetSandbox {
  private readonly runId: string;
  readonly appUrl: string;
  readonly appHeaders: Readonly<Record<string, string>> = {};

  constructor(runner: DockerDevRunner, id: string, runId: string, appUrl: string) {
    super(runner, id);
    this.runId = runId;
    this.appUrl = appUrl;
  }

  async lockNetwork(): Promise<void> {
    const r = await this.runner.dockerRun(["network", "disconnect", INFRA_NETWORK, this.id]);
    if (r.exitCode !== 0) throw new Error(`network lock failed: ${r.stderr.trim()}`);
    const probe = await this.exec(["sh", "-c", DEV_EGRESS_PROBE], { timeoutMs: 20_000 });
    if (probe.stdout.includes("OPEN")) throw new Error("egress probe got an answer after network lock");
    if (probe.timedOut || !probe.stdout.includes("PROBED"))
      throw new Error("egress probe after network lock did not finish: aborting the run");
  }

  /** Removes the target, anything else still labelled with its run, and the run network. */
  override async destroy(): Promise<void> {
    const own = await super.destroy().then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    await this.runner.removeRun(this.runId).catch((e: unknown) => {
      throw new Error(own ? `${own}; ${e instanceof Error ? e.message : String(e)}` : String(e));
    });
    if (own) throw new Error(own);
  }
}
