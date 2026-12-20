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
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { create as tarCreate } from "tar";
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

export interface DockerDevRunnerOptions {
  /** Command prefix for the Docker CLI. Default: $EPIQ_DOCKER_CMD, else `wsl.exe -d Ubuntu --exec docker` on Windows, else `docker`. */
  dockerCmd?: string[];
  /** Path to tester-image/Dockerfile (built on first use, rebuilt when it changes). */
  testerDockerfile: string;
  log?: (line: string) => void;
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

  /** Run a Docker CLI command on the host daemon. */
  dockerRun(args: readonly string[], opts?: SpawnOptions): Promise<ExecResult> {
    return runProcess([...this.docker, ...args], opts);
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

    const target = new DockerTarget(this, name, o.runId, `http://${name}:8080`);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const r = await target.exec(["docker", "info", "--format", "{{.ServerVersion}}"], {
        timeoutMs: 10_000,
      });
      if (r.exitCode === 0) break;
      if (Date.now() > deadline) {
        await target.destroy();
        throw new Error(`inner Docker daemon did not start: ${r.stderr.trim().slice(-500)}`);
      }
      await new Promise((res) => setTimeout(res, 500));
    }
    return target;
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
    return new DockerSandbox(this, name);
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

  /** Remove the per-run network once both sandboxes are gone. */
  async removeRunNetwork(runId: string): Promise<void> {
    await this.dockerRun(["network", "rm", `epiq-run-${runId}`]);
  }
}

class DockerSandbox implements Sandbox {
  protected readonly runner: DockerDevRunner;
  readonly id: string;

  constructor(runner: DockerDevRunner, id: string) {
    this.runner = runner;
    this.id = id;
  }

  exec(cmd: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const interactive = opts.stdin !== undefined ? ["-i"] : [];
    return this.runner.dockerRun(["exec", ...interactive, this.id, ...cmd], {
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.maxOutput !== undefined ? { maxOutput: opts.maxOutput } : {}),
    });
  }

  async uploadDir(
    localDir: string,
    remoteDir: string,
    opts: { ignore?: (relPath: string) => boolean } = {},
  ): Promise<void> {
    const ignore = opts.ignore;
    const stream = tarCreate(
      {
        cwd: localDir,
        portable: true,
        ...(ignore ? { filter: (p: string) => !ignore(p.replace(/^\.\//, "").replace(/\\/g, "/")) } : {}),
      },
      ["."],
    );
    const r = await this.runner.dockerRun(
      ["exec", "-i", this.id, "sh", "-c", 'mkdir -p "$1" && tar -x -C "$1"', "sh", remoteDir],
      { stdin: stream, timeoutMs: 300_000 },
    );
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
    await this.runner.dockerRun(["rm", "-f", "-v", this.id]);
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
    // Egress probe: both an IP literal and a DNS name must be unreachable now.
    const probe = await this.exec(
      [
        "sh",
        "-c",
        "wget -q -T 3 -O /dev/null http://1.1.1.1/ 2>/dev/null && echo OPEN; wget -q -T 3 -O /dev/null http://example.com/ 2>/dev/null && echo OPEN; true",
      ],
      { timeoutMs: 20_000 },
    );
    if (probe.stdout.includes("OPEN")) throw new Error("egress probe succeeded after network lock");
  }

  override async destroy(): Promise<void> {
    await super.destroy();
    await this.runner.removeRunNetwork(this.runId);
  }
}
