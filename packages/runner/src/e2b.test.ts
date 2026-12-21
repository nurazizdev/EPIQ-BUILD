import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TargetSandbox } from "@epiq/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommandExitError,
  Sandbox as E2BSandbox,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TimeoutError,
} from "e2b";
import { BASE_IMAGE_ALLOWLIST, checkDockerfileBaseImages } from "../../judge-core/src/composeProfile.ts";
import {
  BASE_IMAGE_BUILD_NEEDS,
  BUILD_ALLOWLIST,
  BUILD_HOSTS,
  DOCKERD_VERIFY,
  E2BBox,
  E2BRunner,
  E2BTarget,
  PROBE_DONE,
  TARGET_APT_PACKAGES,
  TARGET_EGRESS_PROBES,
  TARGET_FIREWALL,
  TARGET_SETUP_COMMANDS,
  TESTER_EGRESS_PROBES,
  TESTER_SETUP_COMMANDS,
  SCHEMATHESIS_CONSTRAINTS,
  SCHEMATHESIS_VERSION,
  K6_SHA256,
  K6_URL,
  classifyEgressProbe,
  dockerdStartScript,
  egressProbeScript,
  isCommandDeadline,
  registryMirrorHost,
  runEgressProbes,
  targetSandboxSize,
  uploadRequestTimeoutMs,
} from "./e2b.ts";

type RunOpts = {
  timeoutMs?: number;
  onStdout?: (d: string) => void;
  onStderr?: (d: string) => void;
};
/**
 * What a scripted command does: print, then exit with a code, or throw an SDK error, from wait() or, with
 * `throwsAtStart`, before there is a handle. `killThrows` makes the handle's kill() fail.
 */
type Outcome = {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  throws?: Error;
  throwsAtStart?: Error;
  killThrows?: Error;
  advanceMs?: number;
};
type Script = (cmd: string, opts: RunOpts) => Outcome;

/** A stand-in for an e2b Sandbox: records every command, the network updates and the file writes. */
function fakeSandbox(script: Script = () => ({})) {
  const calls: { cmd: string; opts: RunOpts }[] = [];
  const writes: { path: string; opts: unknown }[] = [];
  const network: unknown[] = [];
  /** Commands, kills and network updates in the order they happened. */
  const events: string[] = [];
  const kills: string[] = [];
  const sbx = {
    sandboxId: "sbx-test",
    trafficAccessToken: "tok-123",
    getHost: (port: number) => `${port}-sbx-test.e2b.app`,
    commands: {
      // exec starts every command as a handle (background: true) and waits on it.
      run: vi.fn(async (cmd: string, opts: RunOpts & { background?: boolean }) => {
        calls.push({ cmd, opts });
        events.push(`run ${cmd}`);
        if (opts.background !== true) throw new Error("exec must start commands as handles");
        const o = script(cmd, opts);
        if (o.throwsAtStart) throw o.throwsAtStart;
        return {
          pid: calls.length,
          wait: async () => {
            if (o.advanceMs) vi.setSystemTime(Date.now() + o.advanceMs);
            if (o.stdout) opts.onStdout?.(o.stdout);
            if (o.stderr) opts.onStderr?.(o.stderr);
            if (o.throws) throw o.throws;
            const exitCode = o.exitCode ?? 0;
            const res = { exitCode, stdout: "", stderr: "" };
            if (exitCode !== 0) throw new CommandExitError(res);
            return res;
          },
          kill: async () => {
            kills.push(cmd);
            events.push(`kill ${cmd}`);
            if (o.killThrows) throw o.killThrows;
            return true;
          },
        };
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
      events.push("updateNetwork");
    }),
    kill: vi.fn(async () => true),
  };
  return { sbx, calls, writes, network, events, kills, asSdk: sbx as unknown as E2BSandbox };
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
    // The deadline only ends the stream: the process itself must be killed inside the sandbox.
    expect(f.kills).toEqual(["sleep 99"]);
  });

  it("kills nothing when the command finishes, fails normally, or the sandbox is lost", async () => {
    const f = fakeSandbox((cmd) =>
      cmd === "false" ? { exitCode: 1 } : cmd === "lost" ? { throws: new SandboxUnreachableError("x") } : {},
    );
    const box = new E2BBox(f.asSdk);
    await box.exec(["true"]);
    await box.exec(["false"]);
    await expect(box.exec(["lost"])).rejects.toThrow(/failed/);
    expect(f.kills).toEqual([]);
  });

  it("throws a judge fault when a timed-out command cannot be killed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fakeSandbox(() => ({
      advanceMs: 30_000,
      throws: new TimeoutError("deadline_exceeded"),
      killThrows: new SandboxUnreachableError("gone"),
    }));
    await expect(new E2BBox(f.asSdk).exec(["sleep", "99"], { timeoutMs: 30_000 })).rejects.toThrow(
      /could not kill timed-out sleep/,
    );
  });

  it("throws a judge fault for an error before the command started, whatever the clock says", async () => {
    // timeoutMs 0: any elapsed time counts as past the deadline, so only the missing handle makes this a fault.
    const f = fakeSandbox(() => ({ throwsAtStart: new TimeoutError("deadline_exceeded") }));
    await expect(new E2BBox(f.asSdk).exec(["true"], { timeoutMs: 0 })).rejects.toThrow(
      /E2B exec in sbx-test failed/,
    );
    expect(f.kills).toEqual([]);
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

describe("build allowlist (F01, F07)", () => {
  // Test-only reach into judge-core: the runner must not depend on it, but the two lists must agree.
  const hubFamilies = (): string[] => {
    const families: string[] = [];
    for (const re of BASE_IMAGE_ALLOWLIST.slice(0, 2)) {
      // The alternation right before the tag group, e.g. "(node|python|...)(:" or "(oven\/bun|...)(:".
      const m = /\(((?:[\w\\/-]+\|)+[\w\\/-]+)\)\(:/.exec(re.source);
      if (!m?.[1]) throw new Error(`cannot read the families out of ${re.source}`);
      families.push(...m[1].split("|").map((f) => f.replaceAll("\\/", "/")));
    }
    return families;
  };

  it("covers Docker Hub's auth, registry and blob CDN hosts", () => {
    for (const h of [
      "auth.docker.io",
      "registry-1.docker.io",
      "production.cloudfront.docker.com",
      "production.cloudflare.docker.com",
      "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
    ]) {
      expect(BUILD_ALLOWLIST).toContain(h);
    }
  });

  it("covers the registries JUDGE_SPEC §5 promises", () => {
    for (const h of [
      "registry.npmjs.org",
      "pypi.org",
      "proxy.golang.org",
      "repo.maven.apache.org",
      "index.crates.io",
      "deb.debian.org",
      "dl-cdn.alpinelinux.org",
    ]) {
      expect(BUILD_ALLOWLIST).toContain(h);
    }
  });

  it("has an entry for every base-image family the Compose Profile admits, and nothing else", () => {
    const families = [...hubFamilies(), "mcr.microsoft.com/dotnet", "gcr.io/distroless", "scratch"];
    expect(new Set(Object.keys(BASE_IMAGE_BUILD_NEEDS))).toEqual(new Set(families));
    const samples: Record<string, string> = {
      "mcr.microsoft.com/dotnet": "mcr.microsoft.com/dotnet/sdk:9.0",
      "gcr.io/distroless": "gcr.io/distroless/static-debian12",
      scratch: "scratch",
    };
    for (const family of families) {
      const image = samples[family] ?? `${family}:latest`;
      expect(checkDockerfileBaseImages(`FROM ${image}\n`), image).toEqual([]);
      for (const eco of BASE_IMAGE_BUILD_NEEDS[family]?.needs ?? []) {
        for (const h of BUILD_HOSTS[eco]) expect(BUILD_ALLOWLIST, `${family} needs ${h}`).toContain(h);
      }
    }
  });

  it("never wildcards a multi-tenant suffix", () => {
    for (const h of BUILD_ALLOWLIST) {
      if (!h.startsWith("*.")) continue;
      expect(h).not.toMatch(
        /amazonaws\.com$|cloudflarestorage\.com$|githubusercontent\.com$|googleapis\.com$/,
      );
    }
  });
});

/** Every command succeeds; probes report `probe(cmd)` (default: wget's "network failure", i.e. blocked). */
const withProbes =
  (probe: (cmd: string) => Outcome = () => ({ stdout: `${PROBE_DONE} 4\n` })): Script =>
  (cmd) =>
    cmd.includes(PROBE_DONE) ? probe(cmd) : {};
const probeCalls = (calls: { cmd: string }[]) => calls.filter((c) => c.cmd.includes(PROBE_DONE));

describe("egress probes fail closed (F05)", () => {
  it("runs each probe on its own and passes when every one completed and was blocked", async () => {
    const f = fakeSandbox(withProbes());
    await runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target");
    const probes = probeCalls(f.calls);
    expect(probes).toHaveLength(2);
    expect(probes[0]?.cmd).toContain("--tries=1");
    expect(probes[0]?.cmd).toContain("http://1.1.1.1/");
    expect(probes[1]?.cmd).toContain("http://example.com/");
  });

  it("throws when a probe times out instead of finishing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fakeSandbox(
      withProbes(() => ({ advanceMs: 30_000, throws: new TimeoutError("deadline_exceeded") })),
    );
    await expect(runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target")).rejects.toThrow(
      /inconclusive \(timed out/,
    );
  });

  it("throws when the completion marker is missing", async () => {
    const f = fakeSandbox(withProbes(() => ({ stdout: "" })));
    await expect(runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target")).rejects.toThrow(
      /inconclusive \(it did not finish\)/,
    );
  });

  it("throws on an exit status it cannot classify (wget missing)", async () => {
    const f = fakeSandbox(withProbes(() => ({ stdout: `${PROBE_DONE} 127\n` })));
    await expect(runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target")).rejects.toThrow(
      /inconclusive \(exit 127\)/,
    );
  });

  it("reaches the DNS-name probe and throws when only that one gets through", async () => {
    const f = fakeSandbox(
      withProbes((cmd) => ({ stdout: `${PROBE_DONE} ${cmd.includes("example.com") ? 0 : 4}\n` })),
    );
    await expect(runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target")).rejects.toThrow(
      /http:\/\/example\.com\/ got an answer \(exit 0\): egress is open/,
    );
  });

  it("classifies a run only from its own completion marker", () => {
    const p = TARGET_EGRESS_PROBES[0];
    if (!p) throw new Error("no probe");
    expect(egressProbeScript(p)).toMatch(new RegExp(`echo "${PROBE_DONE} \\$\\?"$`));
    expect(classifyEgressProbe(p, { stdout: `${PROBE_DONE} 4\n`, timedOut: false })).toEqual({
      state: "blocked",
      rc: 4,
    });
    expect(classifyEgressProbe(p, { stdout: `${PROBE_DONE} 0`, timedOut: false })).toEqual({
      state: "open",
      rc: 0,
    });
    // A marker that is not the last line (the probe's own output cannot fake it) or a timeout is inconclusive.
    expect(classifyEgressProbe(p, { stdout: `${PROBE_DONE} 4\nmore`, timedOut: false }).state).toBe(
      "inconclusive",
    );
    expect(classifyEgressProbe(p, { stdout: `${PROBE_DONE} 4`, timedOut: true }).state).toBe("inconclusive");
  });

  it("treats a server error response as an answer", async () => {
    const f = fakeSandbox(withProbes(() => ({ stdout: `${PROBE_DONE} 8\n` })));
    await expect(runEgressProbes(new E2BBox(f.asSdk), TARGET_EGRESS_PROBES, "target")).rejects.toThrow(
      /egress is open/,
    );
  });
});

describe("target daemon, firewall and lock (F02, F10, F11)", () => {
  it("lockNetwork: deny-all, then a dockerd restart with firewall, then the probes", async () => {
    const f = fakeSandbox(withProbes());
    await new E2BTarget(f.asSdk).lockNetwork();
    const n = f.network[0] as { denyOut: (c: { allTraffic: string }) => string[]; dnsServers: string[] };
    expect(n.dnsServers).toEqual([]);
    expect(n.denyOut({ allTraffic: "0.0.0.0/0" })).toEqual(["0.0.0.0/0"]);
    const step = (needle: string) => f.events.findIndex((e) => e.includes(needle));
    const order = [
      step("updateNetwork"),
      step("setsid nohup dockerd"),
      step("docker info"),
      step("is not the runner"),
      step("DOCKER-USER"),
      step("http://1.1.1.1/"),
      step("http://example.com/"),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("lockNetwork throws when the restarted daemon is not the runner's", async () => {
    const f = fakeSandbox((cmd) =>
      cmd.includes("is not the runner") ? { exitCode: 1, stderr: "not ours" } : {},
    );
    await expect(new E2BTarget(f.asSdk).lockNetwork()).rejects.toThrow(/checking the inner Docker daemon/);
    expect(probeCalls(f.calls)).toHaveLength(0);
  });

  it("createTarget installs the firewall before it returns, and kills the sandbox if that fails", async () => {
    const ok = fakeSandbox();
    const create = vi.spyOn(E2BSandbox, "create").mockResolvedValue(ok.asSdk as never);
    const target = await new E2BRunner({ apiKey: "k" }).createTarget({ runId: "r1", vcpu: 2, memoryGib: 4 });
    expect(target.appUrl).toBe("https://8080-sbx-test.e2b.app");
    const opts = create.mock.calls[0]?.[1] as {
      network: { allowOut: string[]; allowPublicTraffic: boolean };
    };
    expect(opts.network.allowOut).toEqual([...BUILD_ALLOWLIST]);
    expect(opts.network.allowPublicTraffic).toBe(false);
    const fw = ok.events.findIndex((e) => e.includes("DOCKER-USER"));
    expect(fw).toBeGreaterThan(ok.events.findIndex((e) => e.includes("docker info")));
    expect(fw).toBeLessThan(ok.events.findIndex((e) => e.includes("mkdir")));

    const bad = fakeSandbox((cmd) =>
      cmd.includes("iptables") ? { exitCode: 2, stderr: "no DOCKER-USER" } : {},
    );
    create.mockResolvedValue(bad.asSdk as never);
    await expect(
      new E2BRunner({ apiKey: "k" }).createTarget({ runId: "r2", vcpu: 2, memoryGib: 4 }),
    ).rejects.toThrow(/host firewall/);
    expect(bad.sbx.kill).toHaveBeenCalled();
    expect(bad.events.some((e) => e.includes("mkdir"))).toBe(false);
  });

  it("a registry mirror reaches dockerd and the build allowlist", async () => {
    const f = fakeSandbox();
    const create = vi.spyOn(E2BSandbox, "create").mockResolvedValue(f.asSdk as never);
    await new E2BRunner({ apiKey: "k", registryMirror: "https://mirror.example.com" }).createTarget({
      runId: "r",
      vcpu: 2,
      memoryGib: 4,
    });
    const opts = create.mock.calls[0]?.[1] as { network: { allowOut: string[] } };
    expect(opts.network.allowOut).toContain("mirror.example.com");
    expect(f.calls.some((c) => c.cmd.includes("--registry-mirror=https://mirror.example.com"))).toBe(true);
    expect(() => registryMirrorHost("http://mirror.example.com")).toThrow(/https/);
    expect(() => registryMirrorHost("https://mirror.example.com:5000")).toThrow(/443/);
  });

  it("the start script owns the daemon; the firewall blocks bridges and link-local", () => {
    const start = dockerdStartScript(["--debug"]);
    expect(start).toContain("systemctl stop docker.socket docker.service containerd.service");
    expect(start).toMatch(/pkill -x "\$p"/);
    // A stale socket would make dockerd wait for a system containerd that is gone.
    expect(start).toContain("/run/containerd/containerd.sock");
    expect(start.indexOf("containerd.sock")).toBeLessThan(start.indexOf("setsid nohup dockerd"));
    expect(start).toContain(
      "setsid nohup dockerd --pidfile=/run/epiq-dockerd.pid --debug >> /var/log/dockerd.log",
    );
    expect(DOCKERD_VERIFY).toContain("/run/epiq-dockerd.pid");
    for (const rule of [
      "iptables INPUT -i docker0 -m conntrack --ctstate NEW -j DROP",
      "iptables INPUT -i br-+ -m conntrack --ctstate NEW -j DROP",
      "iptables DOCKER-USER -d 169.254.0.0/16 -j DROP",
      "ip6tables INPUT -i br-+ -m conntrack --ctstate NEW -j DROP",
    ]) {
      expect(TARGET_FIREWALL).toContain(`rule ${rule}`);
    }
    expect(TARGET_APT_PACKAGES).toEqual(expect.arrayContaining(["docker-buildx", "procps", "iptables"]));
    expect(TARGET_SETUP_COMMANDS.join("\n")).toContain("systemctl disable docker.service docker.socket");
  });
});

describe("tester egress is exactly the target host (F03)", () => {
  const target = {
    appUrl: "https://8080-sbx-target.e2b.app",
    appHeaders: { "e2b-traffic-access-token": "tok-target" },
  } as unknown as TargetSandbox;
  /** Probes blocked the way a closed network fails (node: 3, curl: timeout); the edge answers 502. */
  const testerScript =
    (over: (cmd: string) => Outcome | undefined = () => undefined): Script =>
    (cmd) => {
      const o = over(cmd);
      if (o) return o;
      if (cmd.includes(PROBE_DONE)) return { stdout: `${PROBE_DONE} ${cmd.includes("node -e") ? 3 : 28}\n` };
      if (cmd.includes("%{http_code}")) return { stdout: "502" };
      return {};
    };
  const runner = () => new E2BRunner({ apiKey: "k", resolveHost: async () => "203.0.113.7" });

  it("opens no DNS server, pins the host, and probes before it returns", async () => {
    const f = fakeSandbox(testerScript());
    const create = vi.spyOn(E2BSandbox, "create").mockResolvedValue(f.asSdk as never);
    await runner().createTester({ runId: "r", target });
    const net = (create.mock.calls[0]?.[1] as { network: Record<string, unknown> }).network;
    expect(net["allowOut"]).toEqual(["8080-sbx-target.e2b.app"]);
    expect(net["dnsServers"]).toEqual([]);
    expect(f.calls[0]?.cmd).toContain("/etc/hosts");
    expect(f.calls[0]?.cmd).toContain("203.0.113.7 8080-sbx-target.e2b.app");
    const probes = probeCalls(f.calls);
    expect(probes).toHaveLength(TESTER_EGRESS_PROBES.length);
    const keys = [
      'r.setServers(["8.8.8.8"])',
      "https://8.8.8.8/resolve",
      "https://1.1.1.1/",
      "https://example.com/",
    ];
    expect(probes.map((c) => c.cmd)).toEqual(keys.map((k) => expect.stringContaining(k)));
    const reach = f.calls.at(-1)?.cmd ?? "";
    expect(reach).toContain("https://8080-sbx-target.e2b.app/");
    expect(reach).toContain("e2b-traffic-access-token: tok-target");
  });

  it("fails and kills the tester when public DNS answers", async () => {
    const f = fakeSandbox(
      testerScript((cmd) => (cmd.includes("node -e") ? { stdout: `${PROBE_DONE} 0\n` } : undefined)),
    );
    vi.spyOn(E2BSandbox, "create").mockResolvedValue(f.asSdk as never);
    await expect(runner().createTester({ runId: "r", target })).rejects.toThrow(
      /DNS query to 8\.8\.8\.8 got an answer/,
    );
    expect(f.sbx.kill).toHaveBeenCalled();
  });

  it("fails and kills the tester when the pinned address does not reach the target host", async () => {
    const f = fakeSandbox(
      testerScript((cmd) => (cmd.includes("%{http_code}") ? { exitCode: 7, stdout: "000" } : undefined)),
    );
    vi.spyOn(E2BSandbox, "create").mockResolvedValue(f.asSdk as never);
    await expect(runner().createTester({ runId: "r", target })).rejects.toThrow(/tester cannot reach/);
    expect(f.sbx.kill).toHaveBeenCalled();
  });

  it("refuses a host that does not resolve to IPv4, before creating anything", async () => {
    const create = vi.spyOn(E2BSandbox, "create");
    const r = new E2BRunner({ apiKey: "k", resolveHost: async () => "2001:db8::1" });
    await expect(r.createTester({ runId: "r", target })).rejects.toThrow(/not an IPv4 address/);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("template size, uploads and template supply chain (F04, F09, G6)", () => {
  it("accepts only sizes the template can take", () => {
    expect(targetSandboxSize(2, 4)).toEqual({ cpuCount: 2, memoryMB: 4096 });
    expect(() => targetSandboxSize(1, 2)).toThrow(
      /does not fit the E2B target template \(2 vCPU, 4096 MiB\)/,
    );
    expect(() => targetSandboxSize(4, 8)).toThrow(/vCPUs/);
    expect(() => targetSandboxSize(1.5, 4)).toThrow(/whole number/);
    const resizable = { cpuCount: 1, memoryMB: 1024, maxCpuCount: 8, maxMemoryMB: 16384 };
    expect(targetSandboxSize(4, 8, resizable)).toEqual({ cpuCount: 4, memoryMB: 8192 });
    expect(() => targetSandboxSize(16, 8, resizable)).toThrow(/vCPUs/);
    expect(() => targetSandboxSize(2, 1.01, resizable)).toThrow(/MiB/);
    expect(() => targetSandboxSize(2, 0.5, resizable)).toThrow(/memory/);
  });

  it("createTarget refuses an unsupported size before creating a sandbox", async () => {
    const create = vi.spyOn(E2BSandbox, "create");
    await expect(
      new E2BRunner({ apiKey: "k" }).createTarget({ runId: "r", vcpu: 1, memoryGib: 2 }),
    ).rejects.toThrow(/does not fit/);
    expect(create).not.toHaveBeenCalled();
  });

  it("uploadDir gives the file write a request timeout for large transfers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "epiq-e2b-test-"));
    try {
      writeFileSync(join(dir, "a.txt"), "hello");
      const f = fakeSandbox();
      await new E2BBox(f.asSdk).uploadDir(dir, "/work/sub");
      const opts = f.writes[0]?.opts as { requestTimeoutMs?: number };
      expect(opts.requestTimeoutMs).toBeGreaterThanOrEqual(300_000);
      expect(uploadRequestTimeoutMs(50 * 1024 * 1024)).toBeGreaterThan(500_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks the k6 tarball against its pinned SHA-256 before unpacking it", () => {
    const steps = TESTER_SETUP_COMMANDS.join("\n");
    expect(K6_SHA256).toMatch(/^[a-f0-9]{64}$/);
    expect(K6_URL).toBe(
      "https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-amd64.tar.gz",
    );
    expect(steps).toContain(`echo "${K6_SHA256}  /tmp/k6.tar.gz" | sha256sum -c -`);
    expect(steps).not.toMatch(/curl[^\n]*\|\s*tar/);
    const check = TESTER_SETUP_COMMANDS.findIndex((c) => c.includes("sha256sum"));
    const unpack = TESTER_SETUP_COMMANDS.findIndex((c) => c.startsWith("tar "));
    expect(check).toBeGreaterThan(-1);
    expect(unpack).toBeGreaterThan(check);
  });

  it("pins Schemathesis and its dependencies the same way as tester-image/Dockerfile", () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const dockerfile = readFileSync(join(repo, "tester-image", "Dockerfile"), "utf8");
    const inDockerfile = new Set(dockerfile.match(/\b[A-Za-z][\w.-]*==[\w.]+/g) ?? []);
    expect(inDockerfile).toEqual(
      new Set([...SCHEMATHESIS_CONSTRAINTS, `schemathesis==${SCHEMATHESIS_VERSION}`]),
    );
    const steps = TESTER_SETUP_COMMANDS.join("\n");
    for (const pin of SCHEMATHESIS_CONSTRAINTS) expect(steps).toContain(pin);
    expect(steps).toContain(`-c /tmp/pins.txt schemathesis==${SCHEMATHESIS_VERSION}`);
  });
});
