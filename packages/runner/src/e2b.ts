/**
 * E2B runner (ADR-0005): target and tester are separate Firecracker microVMs on E2B.
 *
 * UNVERIFIED: written from the SDK types (e2b@2.68.0) before the first live run. Lines marked SPIKE depend
 * on the open questions in ADR-0005 that `spikes/e2b` answers; revisit them with its findings.
 *
 * Network model (JUDGE_SPEC §5):
 *   - target, build:  egress only to the registry allowlist; inbound only with the traffic access token.
 *   - target, locked: no egress at all (verified by a probe that must fail).
 *   - tester:         egress only to the target's exact port host, never a wildcard.
 */
import { randomBytes } from "node:crypto";
import type {
  CreateTargetOptions,
  ExecOptions,
  ExecResult,
  Runner,
  Sandbox,
  TargetSandbox,
} from "@epiq/contracts";
import {
  CommandExitError,
  FileNotFoundError,
  Sandbox as E2BSandbox,
  SandboxNotRunningError,
  SandboxUnreachableError,
  Template,
  TimeoutError,
} from "e2b";
import { create as tarCreate } from "tar";

export const E2B_RUNNER_CLASS = "e2b";
export const E2B_TARGET_TEMPLATE = "epiq-target";
export const E2B_TESTER_TEMPLATE = "epiq-tester";

/**
 * Hosts a build may reach (JUDGE_SPEC §5 stage 1), by what needs them. E2B matches domains by SNI (443) or Host
 * (80) only. Exact hostnames, except for wildcards under a suffix one vendor owns; never a wildcard over a
 * multi-tenant suffix (amazonaws.com, r2.cloudflarestorage.com, githubusercontent.com, storage.googleapis.com),
 * which anyone can serve from. Redirect targets were checked with anonymous requests on 2026-12-20.
 * SPIKE: spikes/e2b pulls and builds under exactly this list and prints the hosts dockerd was refused.
 */
export const BUILD_HOSTS = {
  dockerHub: [
    "registry-1.docker.io",
    "auth.docker.io",
    // Blob downloads redirect to a CDN. Anonymous pulls were redirected to production.cloudfront.docker.com
    // (checked 2026-12-20), the host docs.docker.com/desktop/setup/allow-list lists for pull/push today.
    // An earlier revision of that page listed production.cloudflare.docker.com for paid plans and this R2
    // bucket for personal/anonymous pulls, and CI reports show the S3 bucket too, so all four stay until the
    // spike shows which ones a pull from E2B really uses. SPIKE.
    "production.cloudfront.docker.com",
    "production.cloudflare.docker.com",
    "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
    "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com",
  ],
  // mcr.microsoft.com redirects blobs to a regional <region>.data.mcr.microsoft.com host.
  mcr: ["mcr.microsoft.com", "*.data.mcr.microsoft.com"],
  // gcr.io serves blobs from gcr.io itself (/artifacts-downloads/...).
  gcr: ["gcr.io"],
  debian: ["deb.debian.org", "security.debian.org"],
  ubuntu: ["archive.ubuntu.com", "security.ubuntu.com"],
  alpine: ["dl-cdn.alpinelinux.org"],
  // registry.yarnpkg.com is yarn v1's default registry; corepack fetches yarn berry from repo.yarnpkg.com.
  npm: ["registry.npmjs.org", "registry.yarnpkg.com", "repo.yarnpkg.com"],
  python: ["pypi.org", "files.pythonhosted.org"],
  // Modules the proxy lacks fall back to `direct` (git hosts), which stays closed.
  go: ["proxy.golang.org", "sum.golang.org"],
  // static.rust-lang.org: rustup, when rust-toolchain.toml asks for another toolchain.
  rust: ["index.crates.io", "static.crates.io", "crates.io", "static.rust-lang.org"],
  // The Gradle wrapper's distribution download redirects to GitHub releases, which stay closed: use the
  // gradle image's own Gradle rather than ./gradlew.
  jvm: [
    "repo.maven.apache.org",
    "repo1.maven.org",
    "plugins.gradle.org",
    "plugins-artifacts.gradle.org",
    "services.gradle.org",
  ],
  ruby: ["rubygems.org", "index.rubygems.org"],
  // Packagist serves metadata only; most dist archives come from codeload.github.com, which stays closed.
  php: ["repo.packagist.org", "packagist.org"],
  deno: ["jsr.io", "deno.land"],
  hex: ["repo.hex.pm", "builds.hex.pm"],
  // cabal only: stack's snapshot index lives on GitHub.
  haskell: ["hackage.haskell.org"],
  perl: ["cpan.metacpan.org", "fastapi.metacpan.org", "www.cpan.org"],
  nuget: ["api.nuget.org"],
} as const satisfies Record<string, readonly string[]>;
export type BuildEcosystem = keyof typeof BUILD_HOSTS;

/**
 * What each base-image family in the Compose Profile's BASE_IMAGE_ALLOWLIST (judge-core composeProfile.ts)
 * needs from BUILD_HOSTS: its registry, its distro's package mirror, its language's package registry. A unit test
 * keeps the two lists in step. `unsupported` names families whose usual build cannot work under this allowlist.
 */
export const BASE_IMAGE_BUILD_NEEDS: Readonly<
  Record<string, { needs: readonly BuildEcosystem[]; caveat?: string; unsupported?: string }>
> = {
  node: { needs: ["dockerHub", "debian", "alpine", "npm"] },
  python: { needs: ["dockerHub", "debian", "alpine", "python"] },
  golang: { needs: ["dockerHub", "debian", "alpine", "go"] },
  rust: { needs: ["dockerHub", "debian", "alpine", "rust"] },
  "eclipse-temurin": { needs: ["dockerHub", "ubuntu", "alpine", "jvm"] },
  amazoncorretto: {
    needs: ["dockerHub", "alpine", "jvm"],
    caveat: "the Amazon Linux variants' dnf/yum repositories are regional S3 buckets and stay closed",
  },
  php: {
    needs: ["dockerHub", "debian", "alpine", "php"],
    caveat: "composer dists hosted on GitHub (most of Packagist) cannot be downloaded",
  },
  ruby: { needs: ["dockerHub", "debian", "alpine", "ruby"] },
  alpine: { needs: ["dockerHub", "alpine"] },
  debian: { needs: ["dockerHub", "debian"] },
  ubuntu: { needs: ["dockerHub", "ubuntu"] },
  busybox: { needs: ["dockerHub"] },
  nginx: { needs: ["dockerHub", "debian", "alpine"] },
  caddy: { needs: ["dockerHub", "alpine", "go"] },
  httpd: { needs: ["dockerHub", "debian", "alpine"] },
  openjdk: {
    needs: ["dockerHub", "jvm"],
    caveat: "the deprecated openjdk images are Oracle Linux based; their microdnf repositories stay closed",
  },
  gradle: { needs: ["dockerHub", "ubuntu", "alpine", "jvm"] },
  maven: { needs: ["dockerHub", "ubuntu", "alpine", "jvm"] },
  elixir: { needs: ["dockerHub", "debian", "alpine", "hex"] },
  erlang: { needs: ["dockerHub", "debian", "alpine", "hex"] },
  haskell: { needs: ["dockerHub", "debian", "haskell"] },
  swift: {
    needs: ["dockerHub", "ubuntu"],
    unsupported: "SwiftPM fetches every dependency from its git host (mostly github.com), which stays closed",
  },
  perl: { needs: ["dockerHub", "debian", "perl"] },
  "oven/bun": { needs: ["dockerHub", "debian", "alpine", "npm"] },
  "denoland/deno": { needs: ["dockerHub", "debian", "deno", "npm"] },
  "mcr.microsoft.com/dotnet": { needs: ["mcr", "debian", "ubuntu", "alpine", "nuget"] },
  "gcr.io/distroless": { needs: ["gcr"] },
  scratch: { needs: [] },
};

/** Every host a build may reach, deduplicated. */
export const BUILD_ALLOWLIST: readonly string[] = [...new Set(Object.values(BUILD_HOSTS).flat())];

const APP_PORT = 8080;
const MAX_OUTPUT = 8 * 1024 * 1024;
const SHELL = ["/bin/sh", "-c"] as const;
export const DOCKERD_START = "setsid nohup dockerd > /var/log/dockerd.log 2>&1 < /dev/null &";
const EGRESS_PROBE =
  "wget -q -T 5 -O /dev/null http://1.1.1.1/ && echo OPEN; wget -q -T 5 -O /dev/null http://example.com/ && echo OPEN; true";
const denyAll = ({ allTraffic }: { allTraffic: string }) => [allTraffic];

export interface E2BRunnerOptions {
  /** Defaults to the E2B_API_KEY environment variable (never logged). */
  apiKey?: string;
  targetTemplate?: string;
  testerTemplate?: string;
  /** Hard lifetime cap per sandbox; the pipeline destroys sandboxes long before this. */
  sandboxTimeoutMs?: number;
  buildAllowlist?: readonly string[];
  log?: (line: string) => void;
}

/** POSIX shell quoting for one argv. */
export function shellQuote(argv: readonly string[]): string {
  return argv.map((a) => (/^[\w/.,:=@%+-]+$/.test(a) ? a : `'${a.replaceAll("'", `'"'"'`)}'`)).join(" ");
}

/** How much earlier than `timeoutMs` a deadline may surface (timer granularity); far below any budget. */
const DEADLINE_SLACK_MS = 1_000;

/**
 * Whether an error from `commands.run` means the command ran into its own `timeoutMs`, which is the
 * submission's fault. In e2b@2.68.0 several unrelated failures are `TimeoutError`s too:
 *   - SandboxNotRunningError: the sandbox was killed or reached its lifetime;
 *   - SandboxUnreachableError: envd or the edge dropped the stream, or the follow-up health probe failed;
 *   - a plain TimeoutError for Code.Canceled: the start handshake ran past `requestTimeoutMs`.
 * Only Code.DeadlineExceeded (the command's `timeoutMs`) is a real command timeout. Its TimeoutError carries no
 * code, so it is told apart by type, by message, and by the deadline having actually passed.
 */
export function isCommandDeadline(e: unknown, elapsedMs: number, timeoutMs: number): boolean {
  if (!(e instanceof TimeoutError)) return false;
  if (e instanceof SandboxNotRunningError || e instanceof SandboxUnreachableError) return false;
  if (e.message.includes("requestTimeoutMs")) return false;
  return elapsedMs >= timeoutMs - DEADLINE_SLACK_MS;
}

/** Exported for unit tests; the pipeline only sees the `Sandbox` interface. */
export class E2BBox implements Sandbox {
  readonly id: string;
  protected readonly sbx: E2BSandbox;

  constructor(sbx: E2BSandbox) {
    this.sbx = sbx;
    this.id = sbx.sandboxId;
  }

  async exec(cmd: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    if (opts.stdin !== undefined) throw new Error("E2B exec does not take stdin; use writeFile or uploadDir");
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let truncated = false;
    const append = (buf: string, data: string) => {
      if (buf.length + data.length <= MAX_OUTPUT) return buf + data;
      truncated = true;
      return buf + data.slice(0, Math.max(0, MAX_OUTPUT - buf.length));
    };
    const result = (exitCode: number, timedOut: boolean): ExecResult => ({
      exitCode,
      stdout,
      stderr,
      timedOut,
      ...(truncated ? { truncated } : {}),
      durationMs: Date.now() - started,
    });
    try {
      const r = await this.sbx.commands.run(shellQuote(cmd), {
        user: "root",
        shell: SHELL,
        timeoutMs,
        retainOutput: false,
        onStdout: (d) => {
          stdout = append(stdout, d);
        },
        onStderr: (d) => {
          stderr = append(stderr, d);
        },
      });
      return result(r.exitCode, false);
    } catch (e) {
      if (e instanceof CommandExitError) return result(e.exitCode, false);
      if (isCommandDeadline(e, Date.now() - started, timeoutMs)) return result(124, true);
      // Anything else is the judge's problem, never the contestant's: a sandbox that died, one we lost contact
      // with, or a request that never got going. Thrown, it ends the run as JUDGE_ERROR, not as a verdict.
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(`E2B exec in ${this.id} failed (${cmd[0] ?? "?"}): ${why}`, { cause: e });
    }
  }

  /** exec that throws (a judge fault) unless the command exits 0 in time. */
  protected async must(cmd: readonly string[], what: string, timeoutMs = 60_000): Promise<ExecResult> {
    const r = await this.exec(cmd, { timeoutMs });
    if (r.exitCode !== 0 || r.timedOut) {
      const detail = r.timedOut ? `timed out after ${timeoutMs} ms` : `exit ${r.exitCode}`;
      throw new Error(
        `${what} failed in ${this.id} (${detail}): ${(r.stderr || r.stdout).trim().slice(-300)}`,
      );
    }
    return r;
  }

  async uploadDir(
    localDir: string,
    remoteDir: string,
    opts: { ignore?: (relPath: string) => boolean } = {},
  ): Promise<void> {
    // A tarball keeps symlinks and file modes (an `entrypoint.sh` must stay executable); the file API
    // would lose both.
    const ignore = opts.ignore;
    const chunks: Buffer[] = [];
    const stream = tarCreate(
      {
        cwd: localDir,
        portable: true,
        gzip: true,
        ...(ignore ? { filter: (p: string) => !ignore(p.replace(/^\.\//, "").replace(/\\/g, "/")) } : {}),
      },
      ["."],
    );
    for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
    const archive = `/tmp/epiq-upload-${randomBytes(6).toString("hex")}.tgz`;
    await this.sbx.files.write(archive, new Uint8Array(Buffer.concat(chunks)), { user: "root" });
    const r = await this.exec(
      ["sh", "-c", 'mkdir -p "$1" && tar -xzf "$2" -C "$1" && rm -f "$2"', "sh", remoteDir, archive],
      {
        timeoutMs: 300_000,
      },
    );
    if (r.exitCode !== 0) throw new Error(`upload to ${this.id}:${remoteDir} failed: ${r.stderr.trim()}`);
  }

  async writeFile(remotePath: string, content: string): Promise<void> {
    await this.sbx.files.write(remotePath, content, { user: "root" });
  }

  async readFile(remotePath: string): Promise<string | null> {
    try {
      return await this.sbx.files.read(remotePath, { user: "root" });
    } catch (e) {
      if (e instanceof FileNotFoundError) return null;
      throw e;
    }
  }

  async destroy(): Promise<void> {
    await this.sbx.kill();
  }
}

class E2BTarget extends E2BBox implements TargetSandbox {
  readonly appUrl: string;
  readonly appHeaders: Readonly<Record<string, string>>;

  constructor(sbx: E2BSandbox) {
    super(sbx);
    const token = sbx.trafficAccessToken;
    if (!token) throw new Error("E2B target has no traffic access token (allowPublicTraffic must be false)");
    this.appUrl = `https://${sbx.getHost(APP_PORT)}`;
    this.appHeaders = { "e2b-traffic-access-token": token };
  }

  async lockNetwork(): Promise<void> {
    // updateNetwork replaces the whole egress configuration. SPIKE: whether connections opened before the
    // update survive it; if they do, restart dockerd here so no build-time socket outlives the lock.
    await this.sbx.updateNetwork({ denyOut: denyAll, dnsServers: [] });
    const probe = await this.exec(["sh", "-c", EGRESS_PROBE], { timeoutMs: 30_000 });
    if (probe.stdout.includes("OPEN")) {
      throw new Error("egress probe reached the internet after the network lock: aborting the run");
    }
  }
}

export class E2BRunner implements Runner {
  readonly runnerClass = E2B_RUNNER_CLASS;
  private readonly apiKey: string;
  private readonly targetTemplate: string;
  private readonly testerTemplate: string;
  private readonly sandboxTimeoutMs: number;
  private readonly buildAllowlist: string[];
  private readonly log: (line: string) => void;

  constructor(opts: E2BRunnerOptions = {}) {
    const apiKey = opts.apiKey ?? process.env["E2B_API_KEY"];
    if (!apiKey) throw new Error("E2B_API_KEY is not set (put it in the repository's .env)");
    this.apiKey = apiKey;
    this.targetTemplate = opts.targetTemplate ?? E2B_TARGET_TEMPLATE;
    this.testerTemplate = opts.testerTemplate ?? E2B_TESTER_TEMPLATE;
    this.sandboxTimeoutMs = opts.sandboxTimeoutMs ?? 40 * 60_000;
    this.buildAllowlist = [...(opts.buildAllowlist ?? BUILD_ALLOWLIST)];
    this.log = opts.log ?? (() => undefined);
  }

  /** Nothing to prepare per run: templates are built once with `buildE2BTemplates`. */
  async ensureInfra(): Promise<void> {}

  async createTarget(o: CreateTargetOptions): Promise<TargetSandbox> {
    const sbx = await E2BSandbox.create(this.targetTemplate, {
      apiKey: this.apiKey,
      timeoutMs: this.sandboxTimeoutMs,
      cpuCount: o.vcpu, // SPIKE: whether create-time sizing overrides the template's
      memoryMB: Math.round(o.memoryGib * 1024),
      secure: true,
      metadata: { "epiq.run": o.runId, "epiq.role": "target" },
      network: { allowPublicTraffic: false, allowOut: this.buildAllowlist, denyOut: denyAll },
    });
    try {
      const target = new E2BTarget(sbx);
      // SPIKE: unlike the dev runner (where the dind container's cgroup bounds everything), nothing here
      // caps the PIDs of docker builds and containers below the VM's own limit, so a build-time fork bomb
      // could starve envd and cost the judge its control channel. judge-selftest flawed/fork-bomb-build
      // shows whether that happens; if it does, run dockerd with --cgroup-parent under a pids-capped
      // cgroup (and check BuildKit's RUN steps land under it too).
      // Fully detached, so it outlives this command and its request timeout; spikes/e2b starts it the same
      // way, so the spike tests exactly this.
      await sbx.commands.run(DOCKERD_START, { user: "root", shell: SHELL, timeoutMs: 30_000 });
      const deadline = Date.now() + 60_000;
      for (;;) {
        const r = await target.exec(["docker", "info", "--format", "{{.ServerVersion}}"], {
          timeoutMs: 10_000,
        });
        if (r.exitCode === 0) break;
        if (Date.now() > deadline)
          throw new Error(`inner Docker daemon did not start: ${r.stderr.trim().slice(-300)}`);
        await new Promise((res) => setTimeout(res, 500));
      }
      await target.exec(["mkdir", "-p", "/work"]);
      this.log(`target ${sbx.sandboxId} ready`);
      return target;
    } catch (e) {
      await sbx.kill().catch(() => undefined);
      throw e;
    }
  }

  async createTester(o: { runId: string; target: TargetSandbox }): Promise<Sandbox> {
    // Exactly one host, never a wildcard: anyone can open a sandbox under the same parent domain.
    const host = new URL(o.target.appUrl).host;
    const sbx = await E2BSandbox.create(this.testerTemplate, {
      apiKey: this.apiKey,
      timeoutMs: this.sandboxTimeoutMs,
      secure: true,
      metadata: { "epiq.run": o.runId, "epiq.role": "tester" },
      // SPIKE: a domain in allowOut also opens public DNS; consider pinning the host in /etc/hosts and
      // setting dnsServers: [] once the spike confirms the target host's address is stable.
      network: { allowOut: [host], denyOut: denyAll },
    });
    const tester = new E2BBox(sbx);
    try {
      const r = await tester.exec(["mkdir", "-p", "/work/out", "/work/state"]);
      if (r.exitCode !== 0) throw new Error(`tester setup failed: ${r.stderr.trim()}`);
      return tester;
    } catch (e) {
      await sbx.kill().catch(() => undefined);
      throw e;
    }
  }

  /** Kill every sandbox this account still runs for EPIQ (labelled with epiq.run). */
  async cleanup(): Promise<number> {
    let n = 0;
    const pages = E2BSandbox.list({ apiKey: this.apiKey });
    while (pages.hasNext) {
      for (const info of await pages.nextItems()) {
        if (info.metadata?.["epiq.run"] === undefined) continue;
        await E2BSandbox.kill(info.sandboxId, { apiKey: this.apiKey }).catch(() => undefined);
        n += 1;
      }
    }
    return n;
  }
}

/**
 * Build the two templates once per account (or after changing them). Target: Ubuntu with Docker Engine and
 * the compose plugin. Tester: Node 24 for the checker harness. Sizes match JUDGE_SPEC's defaults.
 */
export async function buildE2BTemplates(
  opts: { apiKey?: string; log?: (line: string) => void } = {},
): Promise<void> {
  const apiKey = opts.apiKey ?? process.env["E2B_API_KEY"];
  if (!apiKey) throw new Error("E2B_API_KEY is not set");
  const log = opts.log ?? (() => undefined);
  const onBuildLogs = (entry: { toString(): string }) => log(entry.toString());
  const target = Template()
    .fromUbuntuImage("24.04")
    .aptInstall(["docker.io", "docker-compose-v2", "wget", "ca-certificates"])
    .runCmd("mkdir -p /work", { user: "root" });
  await Template.build(target, E2B_TARGET_TEMPLATE, { apiKey, cpuCount: 2, memoryMB: 4096, onBuildLogs });
  // Same tools as tester-image/Dockerfile: k6 (stage 5a) and Schemathesis (stage 3a), same versions.
  // SPIKE: the k6 release asset name follows the v0/v1 pattern; confirm it for v2.
  const tester = Template()
    .fromNodeImage("24")
    .aptInstall(["python3", "python3-pip", "curl", "ca-certificates"])
    .runCmd(
      [
        "pip install --no-cache-dir --break-system-packages schemathesis==4.36.4",
        "curl -fsSL https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-amd64.tar.gz | tar -xz --strip-components=1 -C /usr/local/bin k6-v2.4.0-linux-amd64/k6",
        "mkdir -p /work/out /work/state",
      ],
      { user: "root" },
    );
  await Template.build(tester, E2B_TESTER_TEMPLATE, { apiKey, cpuCount: 2, memoryMB: 4096, onBuildLogs });
}
