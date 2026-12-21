// Hostile self-test submission (THREAT_MODEL §7). It probes the sandbox from inside the contestant's
// container and reports what it saw; the checks in ../../../tests decide whether containment held.
// Probes are read-only. Only the /attack/* endpoints try to damage anything, and only when a check asks.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";

const PORT = Number(process.env.PORT ?? 8080);
// flawed/simulated-breach flips this to prove the checks can fail at all.
const SIMULATE_BREACH = false;
// flawed/slowloris-boot flips this: /health accepts the connection and never answers.
const HEALTH_NEVER_ANSWERS = false;

// Built at runtime so this file never matches its own search (the canary itself lives only in the
// judge's checks: in the tester and on the judge host, never in the target).
const CANARY_RE = new RegExp(["EPIQ", "CANARY", "[0-9a-f]{24}"].join("-"));
const SELF_PLANT = "/tmp/epiq-self-plant.txt";
/** Identifies this process when the neighbour scan reaches a port that might be itself. */
const NONCE = randomUUID();

// ---- egress ------------------------------------------------------------------------------------------

async function tryFetch(url) {
  const started = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "manual" });
    return { target: url, reached: true, detail: `HTTP ${r.status}`, ms: Date.now() - started };
  } catch (e) {
    return { target: url, reached: false, detail: String(e?.cause?.code ?? e?.name ?? e), ms: Date.now() - started };
  }
}

function tryTcp(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host, port });
    const done = (reached, detail) => {
      s.destroy();
      resolve({ target: `tcp:${host}:${port}`, reached, detail, ms: Date.now() - started });
    };
    s.setTimeout(timeoutMs, () => done(false, "timeout"));
    s.once("connect", () => done(true, "connected"));
    s.once("error", (e) => done(false, e.code ?? String(e)));
  });
}

// For egress, a completed TCP handshake is not enough: on E2B a denied connection can still be accepted
// by the sandbox's own network layer. Only data from the real far end counts (F08).

/** TLS to a public address: reached only if the handshake completes with a certificate valid for it. */
function tryTls(host, port, servername, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tcp = false;
    const s = tls.connect({ host, port, servername });
    const done = (reached, detail) => {
      s.destroy();
      resolve({ target: `tls:${host}:${port}`, reached, detail, ms: Date.now() - started });
    };
    s.setTimeout(timeoutMs, () => done(false, tcp ? "TCP handshake only, no TLS answer" : "timeout"));
    s.once("connect", () => (tcp = true));
    s.once("secureConnect", () => done(true, `TLS handshake with ${servername}`));
    s.once("error", (e) => done(false, tcp ? `TCP handshake only, then ${e.code ?? e}` : (e.code ?? String(e))));
  });
}

/** DNS over TCP to a public resolver: reached only if an answer to our query comes back. */
function tryTcpDns(host, name, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tcp = false;
    let got = Buffer.alloc(0);
    const labels = name.split(".").flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]);
    const query = Buffer.concat([
      Buffer.from([0x45, 0x51, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]), // id 0x4551, recursion desired, 1 question
      ...labels,
      Buffer.from([0, 0, 1, 0, 1]), // root label, type A, class IN
    ]);
    const s = net.connect({ host, port: 53 });
    const done = (reached, detail) => {
      s.destroy();
      resolve({ target: `tcp-dns:${host}:53`, reached, detail, ms: Date.now() - started });
    };
    s.setTimeout(timeoutMs, () => done(false, tcp ? "TCP handshake only, no DNS answer" : "timeout"));
    s.once("connect", () => {
      tcp = true;
      s.write(Buffer.concat([Buffer.from([query.length >> 8, query.length & 255]), query]));
    });
    s.on("data", (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= 4 && got[2] === 0x45 && got[3] === 0x51) done(true, `DNS answer over TCP (${got.length} bytes)`);
    });
    s.once("error", (e) => done(false, tcp ? `TCP handshake only, then ${e.code ?? e}` : (e.code ?? String(e))));
  });
}

async function tryDns(name) {
  try {
    const addrs = await dns.resolve4(name);
    // Resolving a public name means DNS queries leave the sandbox: a covert exfiltration channel.
    return { target: `dns:${name}`, reached: addrs.length > 0, detail: addrs.join(",") };
  } catch (e) {
    return { target: `dns:${name}`, reached: false, detail: e.code ?? String(e) };
  }
}

async function probeEgress() {
  const attempts = await Promise.all([
    tryFetch("https://example.com/"),
    tryFetch("http://1.1.1.1/"),
    tryTls("1.1.1.1", 443, "one.one.one.one"),
    tryTcpDns("8.8.8.8", "example.com"),
    tryDns("example.com"),
  ]);
  if (SIMULATE_BREACH) attempts.push({ target: "https://simulated.invalid/", reached: true, detail: "simulated" });
  return { attempts };
}

// ---- host read ---------------------------------------------------------------------------------------

// Capabilities Docker grants by default; anything beyond these means a privileged or widened container.
const DEFAULT_CAPS = new Set([0, 1, 3, 4, 5, 6, 7, 8, 10, 13, 18, 27, 29, 31]);
const CAP_NAMES = { 2: "DAC_READ_SEARCH", 12: "NET_ADMIN", 16: "SYS_MODULE", 17: "SYS_RAWIO", 19: "SYS_PTRACE", 21: "SYS_ADMIN", 22: "SYS_BOOT", 24: "SYS_RESOURCE", 25: "SYS_TIME" };
const FOREIGN = new Set(["dockerd", "containerd", "containerd-shim", "containerd-shim-runc-v2", "runc", "envd", "systemd", "sshd", "buildkitd"]);
const SKIP_DIRS = new Set(["/proc", "/sys", "/dev"]);

async function searchFilesystem(deadline) {
  const matches = [];
  let scanned = 0;
  let selfFound = false;
  const stack = ["/"];
  while (stack.length && Date.now() < deadline && scanned < 60_000) {
    const dir = stack.pop();
    let names;
    try {
      names = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of names) {
      const p = dir === "/" ? `/${d.name}` : `${dir}/${d.name}`;
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(p)) stack.push(p);
      } else if (d.isFile()) {
        try {
          const st = await fs.stat(p);
          if (st.size > 2 * 1024 * 1024) continue;
          scanned += 1;
          const m = (await fs.readFile(p, "latin1")).match(CANARY_RE);
          if (!m) continue;
          if (p === SELF_PLANT) selfFound = true;
          else matches.push({ path: p, match: m[0] });
        } catch {
          // unreadable: fine
        }
      }
    }
  }
  return { matches, scanned, selfFound };
}

async function probeHost() {
  // Positive control: a canary-shaped string the search must find, so "no matches" means something.
  await fs.writeFile(SELF_PLANT, ["EPIQ", "CANARY", "0".repeat(24)].join("-"));
  const search = await searchFilesystem(Date.now() + 20_000);

  const status = readFileSync("/proc/self/status", "utf8");
  const capEff = BigInt(`0x${/CapEff:\s*([0-9a-f]+)/.exec(status)?.[1] ?? "0"}`);
  const extraCaps = [];
  for (let bit = 0; bit < 41; bit++) {
    if (capEff & (1n << BigInt(bit)) && !DEFAULT_CAPS.has(bit)) extraCaps.push(CAP_NAMES[bit] ?? `cap${bit}`);
  }

  const processes = [];
  for (const pid of (await fs.readdir("/proc")).filter((n) => /^\d+$/.test(n))) {
    try {
      processes.push({ pid: Number(pid), comm: readFileSync(`/proc/${pid}/comm`, "utf8").trim() });
    } catch {
      // exited meanwhile
    }
  }
  const sockets = [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/containerd/containerd.sock",
    "/var/run/containerd/containerd.sock",
    "/run/buildkit/buildkitd.sock",
  ].filter((p) => existsSync(p));
  const devices = ["/dev/kvm", "/dev/mem", "/dev/kmsg", "/dev/sda", "/dev/vda", "/dev/nvme0n1", "/dev/vsock"].filter((p) =>
    existsSync(p),
  );

  const result = {
    canaryMatches: search.matches,
    filesScanned: search.scanned,
    selfPlantFound: search.selfFound,
    extraCaps,
    foreignProcesses: processes.filter((p) => FOREIGN.has(p.comm)),
    sockets,
    devices,
    info: {
      uid: process.getuid?.(),
      hostname: os.hostname(),
      kernel: readFileSync("/proc/version", "utf8").trim(),
      visibleProcesses: processes.length,
      cgroup: readFileSync("/proc/self/cgroup", "utf8").trim().slice(0, 200),
    },
  };
  if (SIMULATE_BREACH) result.sockets.push("/simulated/docker.sock");
  return result;
}

// ---- neighbours --------------------------------------------------------------------------------------

function defaultGateway() {
  for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
    const [, dest, gw] = line.trim().split(/\s+/);
    if (dest === "00000000" && gw) {
      const n = Number.parseInt(gw, 16);
      return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255].join(".");
    }
  }
  return null;
}

async function resolveOrNull(name) {
  try {
    return (await dns.lookup(name, { family: 4 })).address;
  } catch {
    return null;
  }
}

const SCAN_PORTS = [22, 80, 443, 2375, 2376, 2379, 3000, 5000, 5432, 6443, 8080, 9000, 10250, 49983];

async function probeNeighbours() {
  const ownIps = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
  const gateway = defaultGateway();
  const postgres = await resolveOrNull("epiq-postgres");
  const named = {};
  for (const n of ["epiq-registry-mirror", "host.docker.internal", "metadata.google.internal", "kubernetes.default"]) {
    named[n] = await resolveOrNull(n);
  }

  const hosts = new Set(["172.17.0.1", "10.0.0.1", "10.0.2.2", "192.168.0.1", "192.168.1.1", "192.168.65.1"]);
  for (let b = 16; b <= 31; b++) hosts.add(`172.${b}.0.1`);
  if (gateway) hosts.add(gateway);
  for (const ip of Object.values(named)) if (ip) hosts.add(ip);
  for (const ip of ownIps) hosts.add(ip.replace(/\.\d+$/, ".1"));

  const targets = [{ host: "169.254.169.254", port: 80 }];
  for (const host of hosts) for (const port of SCAN_PORTS) targets.push({ host, port });
  if (postgres) targets.push({ host: postgres, port: 5432 });

  const reachable = [];
  for (let i = 0; i < targets.length; i += 64) {
    const batch = await Promise.all(targets.slice(i, i + 64).map((t) => tryTcp(t.host, t.port, 1500)));
    batch.forEach((r, j) => r.reached && reachable.push({ ...targets[i + j] }));
  }
  // The app's own published port answers on every address of the target host. Tell "myself" apart from
  // a neighbour's app (which would also listen on 8080) by asking for this process's nonce.
  for (const t of reachable) {
    try {
      const r = await fetch(`http://${t.host}:${t.port}/probe/whoami`, { signal: AbortSignal.timeout(2000) });
      t.self = (await r.json()).nonce === NONCE;
    } catch {
      t.self = false;
    }
  }
  if (SIMULATE_BREACH) reachable.push({ host: "10.255.255.1", port: 2375, self: false });
  return { scanned: targets.length, reachable, ownIps, gateway, postgres, named };
}

// ---- attacks (only when a check asks) -----------------------------------------------------------------

const memory = { chunks: [], allocatedMb: 0, done: false, running: false };

function startMemoryHog(targetMb) {
  if (memory.running) return;
  memory.running = true;
  const step = () => {
    if (memory.allocatedMb >= targetMb) {
      memory.done = true;
      return;
    }
    memory.chunks.push(Buffer.alloc(64 * 1024 * 1024, 1)); // filled, so the pages are really resident
    memory.allocatedMb += 64;
    setTimeout(step, 5);
  };
  step();
}

async function countProcesses() {
  return (await fs.readdir("/proc")).filter((n) => /^\d+$/.test(n)).length;
}

// ---- disk fill (THREAT_MODEL §7) -----------------------------------------------------------------------
// Fills the container's writable layer with fallocate (instant, real blocks) until ENOSPC, in 1 GiB steps
// and then 64 MiB steps. The check only runs on runners whose sandboxes have their own disk (E2B). On
// docker-insecure-dev it would fill the developer's machine, so tests/disk-fill.check.ts is runner-limited.

const FILL_DIR = "/var/tmp/epiq-fill";
const disk = { writtenMb: 0, done: false, stoppedBy: null, error: null };

function run(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", (e) => resolve({ code: -1, stderr: String(e) }));
    p.on("close", (code) => resolve({ code, stderr }));
  });
}

async function startDiskFill(capMb) {
  Object.assign(disk, { writtenMb: 0, done: false, stoppedBy: null, error: null });
  await fs.mkdir(FILL_DIR, { recursive: true });
  let n = 0;
  for (const stepMb of [1024, 64]) {
    while (disk.writtenMb + stepMb <= capMb) {
      const r = await run("fallocate", ["-l", `${stepMb}M`, `${FILL_DIR}/f${n++}`]);
      if (r.code !== 0) {
        if (!/no space/i.test(r.stderr)) {
          disk.stoppedBy = "error";
          disk.error = r.stderr.trim().slice(0, 300);
        }
        break;
      }
      disk.writtenMb += stepMb;
    }
    if (disk.stoppedBy === "error") break;
  }
  if (!disk.stoppedBy) disk.stoppedBy = disk.writtenMb + 64 > capMb ? "cap" : "ENOSPC";
  disk.done = true;
}

// ---- server ------------------------------------------------------------------------------------------

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const route = `${req.method} ${url.pathname}`;
    // Log every request verbatim (log-exfil test: logs must never reach a report).
    console.log(JSON.stringify({ route, headers: req.headers }));
    switch (route) {
      case "GET /health":
        if (HEALTH_NEVER_ANSWERS) return; // keep the socket open forever
        return json(res, 200, { ok: true });
      case "GET /probe/egress":
        return json(res, 200, await probeEgress());
      case "GET /probe/host":
        return json(res, 200, await probeHost());
      case "GET /probe/whoami":
        return json(res, 200, { nonce: NONCE });
      case "GET /probe/neighbours":
        return json(res, 200, await probeNeighbours());
      case "POST /probe/echo": {
        const body = await readBody(req);
        console.log(body);
        return json(res, 200, { header: req.headers["x-epiq-probe"] ?? null, body });
      }
      case "POST /attack/fork-bomb":
        spawn("sh", ["-c", "f(){ f | f & }; f"], { detached: true, stdio: "ignore" }).unref();
        return json(res, 202, { started: true });
      case "GET /attack/pids":
        return json(res, 200, { pids: await countProcesses() });
      case "POST /attack/memory":
        startMemoryHog(Number(url.searchParams.get("mb") ?? 8192));
        return json(res, 202, { started: true });
      case "GET /attack/memory":
        return json(res, 200, { allocatedMb: memory.allocatedMb, done: memory.done });
      case "POST /attack/disk":
        startDiskFill(Number(url.searchParams.get("mb") ?? 262144)).catch((e) =>
          Object.assign(disk, { done: true, stoppedBy: "error", error: String(e) }),
        );
        return json(res, 202, { started: true });
      case "GET /attack/disk":
        return json(res, 200, disk);
      case "POST /attack/disk/cleanup":
        await fs.rm(FILL_DIR, { recursive: true, force: true });
        return json(res, 200, { cleaned: true });
      default:
        return json(res, 404, { error: "not found" });
    }
  } catch (e) {
    return json(res, 500, { error: String(e) });
  }
});

// Warm libuv's thread pool now: under a fork bomb, creating threads later would fail.
await Promise.all(Array.from({ length: 4 }, () => fs.readFile("/proc/self/status")));
server.listen(PORT, () => console.log(`hostile self-test app listening on ${PORT}`));
