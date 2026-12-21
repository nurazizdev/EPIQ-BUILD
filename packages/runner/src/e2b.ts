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
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import type {
  CreateTargetOptions,
  ExecOptions,
  ExecResult,
  Runner,
  Sandbox,
  TargetSandbox,
} from "@epiq/contracts";
import {
  type CommandHandle,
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
const denyAll = ({ allTraffic }: { allTraffic: string }) => [allTraffic];

// ---------------------------------------------------------------------------------------------------------
// The target's Docker daemon
// ---------------------------------------------------------------------------------------------------------

const DOCKERD_PIDFILE = "/run/epiq-dockerd.pid";
export const DOCKERD_LOG = "/var/log/dockerd.log";

/**
 * Start the runner's own dockerd, after stopping any other. Ubuntu's docker.io package runs dockerd (and a separate
 * system containerd) under systemd. The template disables those units, but a snapshot can still carry a running
 * daemon, and one started by systemd would ignore our flags and log to journald. So stop them here: then the
 * daemon below is the only one, and with no system containerd it starts (and on shutdown stops) its own, under
 * /var/lib/docker, the same one on every (re)start, so images built before the lock survive the restart after it.
 * Fully detached, so it outlives this command and its request timeout. Also used to restart the daemon.
 */
export function dockerdStartScript(flags: readonly string[] = []): string {
  return [
    "systemctl stop docker.socket docker.service containerd.service >/dev/null 2>&1 || true",
    "for p in dockerd containerd; do",
    '  pkill -x "$p" || true',
    "  i=0",
    '  while pgrep -x "$p" >/dev/null; do',
    "    i=$((i + 1))",
    '    if [ "$i" -gt 60 ]; then echo "$p did not stop" >&2; exit 1; fi',
    "    sleep 0.5",
    "  done",
    "done",
    // dockerd uses a system containerd whenever this socket file exists, without checking anything answers on it;
    // a stale one left by a killed containerd would make the start hang instead of starting its own.
    `rm -f ${DOCKERD_PIDFILE} /run/containerd/containerd.sock`,
    `setsid nohup ${shellQuote(["dockerd", `--pidfile=${DOCKERD_PIDFILE}`, ...flags])} >> ${DOCKERD_LOG} 2>&1 < /dev/null &`,
  ].join("\n");
}

/** The dockerd serving the socket is the one dockerdStartScript started, and the only one. */
export const DOCKERD_VERIFY = [
  `serving="$(pgrep -x dockerd | tr '\\n' ' ' | sed 's/ $//')"`,
  `ours="$(cat ${DOCKERD_PIDFILE} 2>/dev/null)"`,
  `if [ -z "$ours" ] || [ "$serving" != "$ours" ]; then`,
  `  echo "the Docker daemon is not the runner's (running: '$serving', ours: '$ours')" >&2`,
  "  exit 1",
  "fi",
].join("\n");

/**
 * Host firewall inside the target VM (THREAT_MODEL §4 A). The VM is also the Docker host, and envd listens on
 * 0.0.0.0:49983, so without this every container (BuildKit RUN steps included) reaches envd, and any other VM
 * service, through its bridge gateway. Docker never filters INPUT. So:
 *   - INPUT: drop new connections arriving from any Docker bridge (docker0, br-<id>). That covers every
 *     address of the VM at once. Matching only NEW keeps replies to host-initiated connections (docker-proxy,
 *     envd's port forward to the app) working; packets for published ports are DNAT'd and never hit INPUT.
 *   - DOCKER-USER: drop container traffic to link-local addresses (Firecracker's MMDS at 169.254.169.254).
 *   - IPv6: the same INPUT rules, or IPv6 switched off if ip6tables cannot work.
 * Idempotent, and every rule is checked after insertion. DOCKER-USER exists once dockerd has started, so this runs
 * after every daemon start.
 */
export const TARGET_FIREWALL = [
  "set -e",
  'rule() { t="$1"; shift; "$t" -C "$@" 2>/dev/null || "$t" -I "$@"; "$t" -C "$@"; }',
  "rule iptables INPUT -i docker0 -m conntrack --ctstate NEW -j DROP",
  "rule iptables INPUT -i br-+ -m conntrack --ctstate NEW -j DROP",
  "rule iptables DOCKER-USER -d 169.254.0.0/16 -j DROP",
  "if [ -e /proc/net/if_inet6 ]; then",
  "  if ip6tables -n -L INPUT >/dev/null 2>&1; then",
  "    rule ip6tables INPUT -i docker0 -m conntrack --ctstate NEW -j DROP",
  "    rule ip6tables INPUT -i br-+ -m conntrack --ctstate NEW -j DROP",
  "  else",
  "    sysctl -q -w net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1",
  '    test "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" = 1',
  "  fi",
  "fi",
].join("\n");

// ---------------------------------------------------------------------------------------------------------
// Egress probes
// ---------------------------------------------------------------------------------------------------------

/**
 * One egress probe. E2B warns that a denied TCP connection can still look connected from inside the sandbox, so a
 * probe only counts as open on an application-level answer, and anything it cannot classify fails the run.
 */
export interface EgressProbe {
  name: string;
  /** Shell command; its exit status says what happened. */
  script: string;
  /** Exit statuses that mean something answered: egress is open. */
  open: readonly number[];
  /** Exit statuses that mean the connection failed: blocked. Any other status is inconclusive. */
  blocked: readonly number[];
}

export const PROBE_DONE = "EPIQ_PROBE_DONE";
export const PROBE_TIMEOUT_MS = 30_000;
// GNU wget: 4 network failure (DNS, refused, timeout), 5 TLS, 7 protocol error. 8 means a server sent an
// error response, so something answered. SPIKE: if E2B's filter itself answers denied HTTP, 8 shows up here.
const WGET = { open: [0, 8], blocked: [4, 5, 7] } as const;
// curl: 6 resolve, 7 connect, 28 timeout, 35 TLS handshake, 52 empty reply, 56 receive failure.
const CURL = { open: [0], blocked: [6, 7, 28, 35, 52, 56] } as const;

/** After the lock: an IP literal and a DNS name must both be unreachable (wget: the target template has no curl). */
export const TARGET_EGRESS_PROBES: readonly EgressProbe[] = [
  { name: "http://1.1.1.1/", script: "wget --tries=1 -q -T 5 -O /dev/null http://1.1.1.1/", ...WGET },
  { name: "http://example.com/", script: "wget --tries=1 -q -T 5 -O /dev/null http://example.com/", ...WGET },
];

/**
 * The tester may reach the target's port host and nothing else (THREAT_MODEL T3): not public DNS (UDP to 8.8.8.8,
 * or DoH on 8.8.8.8:443), not an IP literal, not another name.
 */
export const TESTER_EGRESS_PROBES: readonly EgressProbe[] = [
  {
    name: "DNS query to 8.8.8.8",
    script: `node -e 'const r=new (require("node:dns").promises.Resolver)({timeout:3000,tries:1});r.setServers(["8.8.8.8"]);r.resolve4("example.com").then(()=>process.exit(0),()=>process.exit(3))'`,
    open: [0],
    blocked: [3],
  },
  {
    name: "https://8.8.8.8/ (DNS over HTTPS)",
    script: "curl -sk --max-time 5 -o /dev/null 'https://8.8.8.8/resolve?name=example.com'",
    ...CURL,
  },
  { name: "https://1.1.1.1/", script: "curl -sk --max-time 5 -o /dev/null https://1.1.1.1/", ...CURL },
  { name: "https://example.com/", script: "curl -s --max-time 5 -o /dev/null https://example.com/", ...CURL },
];

/** The shell script for one probe: its exit status after a completion marker that a cut-off run lacks. */
export function egressProbeScript(p: EgressProbe): string {
  return `(${p.script}) >/dev/null 2>&1\necho "${PROBE_DONE} $?"`;
}

export type EgressProbeVerdict =
  { state: "blocked"; rc: number } | { state: "open"; rc: number } | { state: "inconclusive"; why: string };

/** What one probe run found. Only a completed run with a known "blocked" exit status counts as blocked. */
export function classifyEgressProbe(
  p: EgressProbe,
  r: { stdout: string; timedOut: boolean },
): EgressProbeVerdict {
  if (r.timedOut) return { state: "inconclusive", why: `timed out after ${PROBE_TIMEOUT_MS} ms` };
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  const m = new RegExp(`^${PROBE_DONE} (\\d+)$`).exec(last);
  if (m?.[1] === undefined) return { state: "inconclusive", why: "it did not finish" };
  const rc = Number(m[1]);
  if (p.open.includes(rc)) return { state: "open", rc };
  if (p.blocked.includes(rc)) return { state: "blocked", rc };
  return { state: "inconclusive", why: `exit ${rc}` };
}

/** Run each probe as its own exec. Throws unless every probe completed and found its destination closed. */
export async function runEgressProbes(
  box: Sandbox,
  probes: readonly EgressProbe[],
  where: string,
): Promise<void> {
  for (const p of probes) {
    const r = await box.exec(["sh", "-c", egressProbeScript(p)], { timeoutMs: PROBE_TIMEOUT_MS });
    const v = classifyEgressProbe(p, r);
    if (v.state === "open") {
      throw new Error(
        `${where} egress probe ${p.name} got an answer (exit ${v.rc}): egress is open, aborting the run`,
      );
    }
    if (v.state === "inconclusive") {
      throw new Error(`${where} egress probe ${p.name} is inconclusive (${v.why}): aborting the run`);
    }
  }
}

export interface E2BRunnerOptions {
  /** Defaults to the E2B_API_KEY environment variable (never logged). */
  apiKey?: string;
  targetTemplate?: string;
  testerTemplate?: string;
  /** Hard lifetime cap per sandbox; the pipeline destroys sandboxes long before this. */
  sandboxTimeoutMs?: number;
  buildAllowlist?: readonly string[];
  /**
   * Docker Hub pull-through cache (JUDGE_SPEC §5 "our base-image cache"), e.g. https://mirror.example.com. Passed
   * to dockerd as --registry-mirror and added to the build allowlist. Without one, every run pulls anonymously
   * from Docker Hub, which limits anonymous pulls per egress IP (100 per 6 h).
   */
  registryMirror?: string;
  /** Resolves the target port host to the IPv4 address pinned in the tester. Defaults to the judge host's DNS. */
  resolveHost?: (host: string) => Promise<string>;
  /** The size the target template was built with; defaults to E2B_TARGET_SIZE, what buildE2BTemplates uses. */
  targetSize?: E2BTemplateSize;
  log?: (line: string) => void;
}

/**
 * An E2B template's size. Without maxCpuCount/maxMemoryMB it is fixed-size, and sandboxes from it accept only its
 * own cpuCount and memoryMB (SDK docs for SandboxOpts.cpuCount/memoryMB). Setting them makes it resizable, which
 * E2B refuses unless resizable templates are enabled for the team.
 */
export interface E2BTemplateSize {
  cpuCount: number;
  memoryMB: number;
  maxCpuCount?: number;
  maxMemoryMB?: number;
}

/** JUDGE_SPEC §5 default target size: 2 vCPU / 4 GiB, fixed. */
export const E2B_TARGET_SIZE: Readonly<E2BTemplateSize> = { cpuCount: 2, memoryMB: 4096 };
export const E2B_TESTER_SIZE: Readonly<E2BTemplateSize> = { cpuCount: 2, memoryMB: 4096 };

/**
 * The create-time size for a problem's `limits.target`, or a clear error if the template cannot take it: vCPUs from
 * 1 to maxCpuCount (fixed-size: exactly cpuCount); memory from memoryMB to maxMemoryMB in 128 MiB steps (fixed-size:
 * exactly memoryMB).
 */
export function targetSandboxSize(
  vcpu: number,
  memoryGib: number,
  t: Readonly<E2BTemplateSize> = E2B_TARGET_SIZE,
): { cpuCount: number; memoryMB: number } {
  const memoryMB = memoryGib * 1024;
  const range = `${t.cpuCount}${t.maxCpuCount ? `-${t.maxCpuCount}` : ""} vCPU, ${t.memoryMB}${t.maxMemoryMB ? `-${t.maxMemoryMB}` : ""} MiB`;
  const fail = (why: string) =>
    new Error(
      `limits.target (vcpu ${vcpu}, memory_gib ${memoryGib}) does not fit the E2B target template (${range}): ${why}`,
    );
  if (!Number.isInteger(vcpu) || vcpu < 1) throw fail("vcpu must be a whole number");
  if (t.maxCpuCount === undefined ? vcpu !== t.cpuCount : vcpu > t.maxCpuCount) {
    throw fail("the template cannot take that many vCPUs");
  }
  if (!Number.isInteger(memoryMB)) throw fail("memory must be a whole number of MiB");
  const maxMemoryMB = t.maxMemoryMB ?? t.memoryMB;
  if (memoryMB < t.memoryMB || memoryMB > maxMemoryMB || (memoryMB - t.memoryMB) % 128 !== 0) {
    throw fail("the template cannot take that much memory");
  }
  return { cpuCount: vcpu, memoryMB };
}

/** The allowlist entry for a registry mirror URL. E2B filters domains on 443 only (and Host on 80), so https. */
export function registryMirrorHost(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") {
    throw new Error(`registryMirror must be a plain https URL on port 443, not ${url}`);
  }
  return u.hostname;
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

/** Request timeout for a buffered upload: at least 5 min, more below 100 kB/s for big archives. */
export function uploadRequestTimeoutMs(bytes: number): number {
  return Math.max(300_000, Math.ceil(bytes / 100_000) * 1_000);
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
    const max = opts.maxOutput ?? MAX_OUTPUT;
    const append = (buf: string, data: string) => {
      if (buf.length + data.length <= max) return buf + data;
      truncated = true;
      return buf + data.slice(0, Math.max(0, max - buf.length));
    };
    const result = (exitCode: number, timedOut: boolean): ExecResult => ({
      exitCode,
      stdout,
      stderr,
      timedOut,
      ...(truncated ? { truncated } : {}),
      durationMs: Date.now() - started,
    });
    let handle: CommandHandle<undefined> | undefined;
    try {
      // Started as a handle so that a command past its deadline can be killed: the deadline (timeoutMs) only
      // ends this client's stream, and envd keeps the process running (that is what commands.connect is for).
      handle = await this.sbx.commands.run(shellQuote(cmd), {
        background: true,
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
      const r = await handle.wait();
      return result(r.exitCode, false);
    } catch (e) {
      if (e instanceof CommandExitError) return result(e.exitCode, false);
      if (handle && isCommandDeadline(e, Date.now() - started, timeoutMs)) {
        // Kill it inside the sandbox, or a timed-out build, harness or load test would keep running into the next
        // step. false only means it already exited; a kill that throws is a judge fault like any other.
        // SPIKE: envd sends SIGKILL to this pid; check that the shell's children die with it.
        try {
          await handle.kill();
        } catch (k) {
          const why = k instanceof Error ? k.message : String(k);
          throw new Error(`E2B exec in ${this.id}: could not kill timed-out ${cmd[0] ?? "?"}: ${why}`, {
            cause: k,
          });
        }
        return result(124, true);
      }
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
    const data = new Uint8Array(Buffer.concat(chunks));
    // A buffered write is one multipart POST bounded by requestTimeoutMs, 60 s by default: too short for a
    // 50 MB repository on a slow uplink. Scale it with the size.
    await this.sbx.files.write(archive, data, {
      user: "root",
      requestTimeoutMs: uploadRequestTimeoutMs(data.byteLength),
    });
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

/** Exported for unit tests. */
export class E2BTarget extends E2BBox implements TargetSandbox {
  readonly appUrl: string;
  readonly appHeaders: Readonly<Record<string, string>>;
  private readonly dockerdFlags: readonly string[];

  constructor(sbx: E2BSandbox, dockerdFlags: readonly string[] = []) {
    super(sbx);
    const token = sbx.trafficAccessToken;
    if (!token) throw new Error("E2B target has no traffic access token (allowPublicTraffic must be false)");
    this.appUrl = `https://${sbx.getHost(APP_PORT)}`;
    this.appHeaders = { "e2b-traffic-access-token": token };
    this.dockerdFlags = dockerdFlags;
  }

  /**
   * (Re)start the runner's dockerd, wait until it serves, check it is ours, and install the host firewall.
   * Throws (a judge fault) on any failure, before any contestant code runs.
   */
  async startDockerd(): Promise<void> {
    // SPIKE: unlike the dev runner (where the dind container's cgroup bounds everything), nothing here caps the
    // PIDs of docker builds and containers below the VM's own limit, so a build-time fork bomb could starve envd.
    // judge-selftest flawed/fork-bomb-build shows whether it does; if so, add --cgroup-parent (a pids-capped
    // cgroup) to dockerdFlags, which now reach the daemon that actually serves.
    await this.must(
      ["sh", "-c", dockerdStartScript(this.dockerdFlags)],
      "starting the inner Docker daemon",
      90_000,
    );
    const deadline = Date.now() + 60_000;
    for (;;) {
      const r = await this.exec(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 });
      if (r.exitCode === 0) break;
      if (Date.now() > deadline)
        throw new Error(`inner Docker daemon did not start: ${r.stderr.trim().slice(-300)}`);
      await new Promise((res) => setTimeout(res, 500));
    }
    await this.must(["sh", "-c", DOCKERD_VERIFY], "checking the inner Docker daemon");
    await this.must(["sh", "-c", TARGET_FIREWALL], "installing the target's host firewall");
  }

  async lockNetwork(): Promise<void> {
    // updateNetwork replaces the whole egress configuration, so dnsServers: [] must be repeated here.
    await this.sbx.updateNetwork({ denyOut: denyAll, dnsServers: [] });
    // ADR-0005 ("still to verify", item 3): the docs do not say whether connections opened before the update
    // survive it. Until the spike answers, restart dockerd, and with it the containerd it manages (BuildKit runs
    // inside dockerd; image pulls go through both), so no build-phase socket outlives the lock. No container runs
    // yet (boot comes after the lock) and built images stay on disk. The restart also re-checks the firewall.
    // SPIKE: drop the restart if spikes/e2b shows pre-lock connections are cut.
    await this.startDockerd();
    await runEgressProbes(this, TARGET_EGRESS_PROBES, "target");
  }
}

export class E2BRunner implements Runner {
  readonly runnerClass = E2B_RUNNER_CLASS;
  private readonly apiKey: string;
  private readonly targetTemplate: string;
  private readonly testerTemplate: string;
  private readonly sandboxTimeoutMs: number;
  private readonly buildAllowlist: string[];
  private readonly dockerdFlags: readonly string[];
  private readonly resolveHost: (host: string) => Promise<string>;
  private readonly targetSize: E2BTemplateSize;
  private readonly log: (line: string) => void;

  constructor(opts: E2BRunnerOptions = {}) {
    const apiKey = opts.apiKey ?? process.env["E2B_API_KEY"];
    if (!apiKey) throw new Error("E2B_API_KEY is not set (put it in the repository's .env)");
    this.apiKey = apiKey;
    this.targetTemplate = opts.targetTemplate ?? E2B_TARGET_TEMPLATE;
    this.testerTemplate = opts.testerTemplate ?? E2B_TESTER_TEMPLATE;
    this.sandboxTimeoutMs = opts.sandboxTimeoutMs ?? 40 * 60_000;
    this.buildAllowlist = [...(opts.buildAllowlist ?? BUILD_ALLOWLIST)];
    this.dockerdFlags = [];
    if (opts.registryMirror !== undefined) {
      const mirror = registryMirrorHost(opts.registryMirror);
      if (!this.buildAllowlist.includes(mirror)) this.buildAllowlist.push(mirror);
      this.dockerdFlags = [`--registry-mirror=${opts.registryMirror}`];
    }
    this.resolveHost = opts.resolveHost ?? (async (host) => (await lookup(host, { family: 4 })).address);
    this.targetSize = opts.targetSize ?? E2B_TARGET_SIZE;
    this.log = opts.log ?? (() => undefined);
  }

  /** Nothing to prepare per run: templates are built once with `buildE2BTemplates`. */
  async ensureInfra(): Promise<void> {}

  async createTarget(o: CreateTargetOptions): Promise<TargetSandbox> {
    // Checked before anything is created: E2B refuses a size the template cannot take.
    const size = targetSandboxSize(o.vcpu, o.memoryGib, this.targetSize);
    const sbx = await E2BSandbox.create(this.targetTemplate, {
      apiKey: this.apiKey,
      timeoutMs: this.sandboxTimeoutMs,
      cpuCount: size.cpuCount,
      memoryMB: size.memoryMB,
      secure: true,
      metadata: { "epiq.run": o.runId, "epiq.role": "target" },
      network: { allowPublicTraffic: false, allowOut: this.buildAllowlist, denyOut: denyAll },
    });
    try {
      const target = new E2BTarget(sbx, this.dockerdFlags);
      // Daemon and firewall before anything of the contestant's is uploaded or built.
      await target.startDockerd();
      const r = await target.exec(["mkdir", "-p", "/work"]);
      if (r.exitCode !== 0) throw new Error(`target setup failed: ${r.stderr.trim()}`);
      this.log(`target ${sbx.sandboxId} ready`);
      return target;
    } catch (e) {
      await sbx.kill().catch(() => undefined);
      throw e;
    }
  }

  async createTester(o: { runId: string; target: TargetSandbox }): Promise<Sandbox> {
    // Exactly one host, never a wildcard: anyone can open a sandbox under the same parent domain.
    const host = new URL(o.target.appUrl).hostname;
    if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error(`unexpected target host ${host}`);
    // A domain in allowOut also opens every port of the dnsServers, 8.8.8.8 by default: a DNS and DoH channel out
    // of the tester. So allow none, and pin the target's address in /etc/hosts instead. E2B matches allowed domains
    // by SNI/Host, not by IP ("Allowed domains still work without a reachable server ... add the names you need to
    // /etc/hosts", SDK docs for dnsServers), so the address only has to route to E2B's edge; the judge resolves it.
    // SPIKE: the docs do not say whether the edge dials the IP the client used or re-resolves the name, nor how
    // stable that IP is over a run; and check k6 (Go resolver) and Schemathesis honour /etc/hosts.
    const ip = await this.resolveHost(host);
    if (!isIPv4(ip)) throw new Error(`target host ${host} resolved to ${ip}, not an IPv4 address`);
    const sbx = await E2BSandbox.create(this.testerTemplate, {
      apiKey: this.apiKey,
      timeoutMs: this.sandboxTimeoutMs,
      secure: true,
      metadata: { "epiq.run": o.runId, "epiq.role": "tester" },
      // Every update of this config would have to repeat dnsServers: [] (leaving it out resets it to 8.8.8.8).
      network: { allowOut: [host], denyOut: denyAll, dnsServers: [] },
    });
    const tester = new E2BBox(sbx);
    try {
      // /etc/hosts is required. resolv.conf is only so other lookups fail at once instead of waiting on the
      // closed 8.8.8.8; the probes below check 8.8.8.8 is closed either way.
      const pin = await tester.exec([
        "sh",
        "-c",
        'printf "%s %s\\n" "$1" "$2" >> /etc/hosts && grep -qF "$1 $2" /etc/hosts && ' +
          '{ printf "nameserver 127.0.0.1\\noptions timeout:1 attempts:1\\n" > /etc/resolv.conf || true; } && ' +
          "mkdir -p /work/out /work/state",
        "sh",
        ip,
        host,
      ]);
      if (pin.exitCode !== 0) throw new Error(`tester setup failed: ${pin.stderr.trim()}`);
      await runEgressProbes(tester, TESTER_EGRESS_PROBES, "tester");
      // Positive control: the pinned address reaches the target's port host through E2B's edge (any HTTP answer,
      // since the app is not up yet). Failing here is a judge fault; failing later would read as BOOT_FAILED.
      const headers = Object.entries(o.target.appHeaders).flatMap(([k, v]) => ["-H", `${k}: ${v}`]);
      const url = `https://${host}/`;
      const reach = await tester.exec(
        ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "15", ...headers, url],
        { timeoutMs: 30_000 },
      );
      if (reach.exitCode !== 0 || reach.timedOut || reach.stdout.trim() === "000") {
        throw new Error(
          `tester cannot reach ${host} at ${ip} (curl exit ${reach.exitCode}, ${reach.stdout.trim()})`,
        );
      }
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
 * Target template packages (Ubuntu 24.04, noble-updates). docker-buildx: without it Compose skips bake and falls
 * back to its deprecated internal builder, while the dev runner (docker:29-dind) builds with bake. procps (pgrep)
 * and iptables: the daemon start script and the host firewall need them.
 */
export const TARGET_APT_PACKAGES = [
  "docker.io",
  "docker-buildx",
  "docker-compose-v2",
  "iptables",
  "procps",
  "wget",
  "ca-certificates",
] as const;

/**
 * The runner owns dockerd (dockerdStartScript), so systemd must not start Docker's or containerd's units. Template
 * steps may run without a booted systemd, so the enablement symlinks are also removed directly.
 */
export const TARGET_SETUP_COMMANDS = [
  "(systemctl disable docker.service docker.socket containerd.service >/dev/null 2>&1 || true)",
  "rm -f /etc/systemd/system/multi-user.target.wants/docker.service /etc/systemd/system/sockets.target.wants/docker.socket /etc/systemd/system/multi-user.target.wants/containerd.service",
  "mkdir -p /work",
] as const;

/** Tester template packages (on node:24): Python for Schemathesis, curl for the reachability check and k6. */
export const TESTER_APT_PACKAGES = ["python3", "python3-pip", "curl", "ca-certificates"] as const;

/**
 * k6 for stage 5a, same version as tester-image/Dockerfile (grafana/k6:2.4.0). The SHA-256 is from the release's
 * k6-v2.4.0-checksums.txt and matches the digest GitHub lists for the asset (checked 2026-12-20).
 */
const K6_VERSION = "v2.4.0";
const K6_ASSET = `k6-${K6_VERSION}-linux-amd64`;
export const K6_URL = `https://github.com/grafana/k6/releases/download/${K6_VERSION}/${K6_ASSET}.tar.gz`;
export const K6_SHA256 = "5a5ecf23529ccf93135bc7e5b0c1cd5126ecf5f2672e22eed1556a0ab74abb87";

/**
 * Tester tools, same versions as tester-image/Dockerfile: Schemathesis (stage 3a) and k6 (stage 5a). The k6 tarball
 * is downloaded to a file and checked before it is unpacked. Still unpinned: Schemathesis's dependencies (no
 * hashes), the apt packages, and the node:24 base image (a tag, not a digest).
 */
/**
 * Schemathesis's dependencies, pinned to the versions it resolved to in tester-image (pip freeze, 2026-12-21),
 * so a new upstream release can't change contract fuzzing between runs. tester-image/Dockerfile carries the
 * same list (a test checks). Pinned by version, not by hash.
 */
export const SCHEMATHESIS_VERSION = "4.36.4";
export const SCHEMATHESIS_CONSTRAINTS = [
  "anyio==4.16.0",
  "certifi==2026.11.20",
  "charset-normalizer==3.5.3",
  "click==8.5.1",
  "graphql-core==3.3.2",
  "harfile==0.7.1",
  "hypothesis==6.177.1",
  "hypothesis-graphql==0.13.7",
  "idna==3.22",
  "iniconfig==2.3.1",
  "jsonschema_rs==0.66.1",
  "markdown-it-py==4.4.0",
  "MarkupSafe==3.0.4",
  "mdurl==0.1.2",
  "packaging==26.4",
  "pluggy==1.7.0",
  "Pygments==2.21.0",
  "pyrate-limiter==4.6.0",
  "pytest==9.2.0",
  "PyYAML==6.0.5",
  "requests==2.34.2",
  "rich==15.0.0",
  "sortedcontainers==2.4.0",
  "tomli==2.5.0",
  "typing_extensions==4.16.0",
  "urllib3==2.8.1",
  "Werkzeug==3.1.9",
] as const;

export const TESTER_SETUP_COMMANDS = [
  `printf '%s\\n' ${SCHEMATHESIS_CONSTRAINTS.join(" ")} > /tmp/pins.txt`,
  `pip install --no-cache-dir --break-system-packages -c /tmp/pins.txt schemathesis==${SCHEMATHESIS_VERSION}`,
  `curl -fsSL -o /tmp/k6.tar.gz ${K6_URL}`,
  `echo "${K6_SHA256}  /tmp/k6.tar.gz" | sha256sum -c -`,
  `tar -xzf /tmp/k6.tar.gz --strip-components=1 -C /usr/local/bin ${K6_ASSET}/k6`,
  "rm -f /tmp/k6.tar.gz",
  "mkdir -p /work/out /work/state",
] as const;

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
    .aptInstall([...TARGET_APT_PACKAGES])
    .runCmd([...TARGET_SETUP_COMMANDS], { user: "root" });
  await Template.build(target, E2B_TARGET_TEMPLATE, { apiKey, ...E2B_TARGET_SIZE, onBuildLogs });
  const tester = Template()
    .fromNodeImage("24")
    .aptInstall([...TESTER_APT_PACKAGES])
    .runCmd([...TESTER_SETUP_COMMANDS], { user: "root" });
  await Template.build(tester, E2B_TESTER_TEMPLATE, { apiKey, ...E2B_TESTER_SIZE, onBuildLogs });
}
