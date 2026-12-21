/**
 * Throwaway E2B spike (ADR-0005 "Still to verify"). Run from this folder:
 *
 *   npm run spike -- --build-template     # first time: builds the spike's target and tester templates
 *   npm run spike                         # runs the checks
 *   npm run spike -- --ecosystems         # also builds one tiny image per non-Node/Python ecosystem (slow)
 *
 * Needs E2B_API_KEY in the repo-root .env (never printed). Creates two sandboxes, prints findings,
 * and always kills them at the end. Expected cost: well under $0.10 per run (more with --ecosystems).
 *
 * It tests what the runner does: the allowlist, template packages, daemon start script, host firewall and egress
 * probes are imported from packages/runner/src/e2b.ts (pure values only: that module's own copy of the e2b SDK
 * is a different module instance from this folder's, so its classes are not mixed with this file's sandboxes).
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Sandbox, Template, TimeoutError, defaultBuildLogger } from "e2b";
import {
  BUILD_ALLOWLIST,
  DOCKERD_LOG,
  DOCKERD_VERIFY,
  type EgressProbe,
  PROBE_TIMEOUT_MS,
  TARGET_APT_PACKAGES,
  TARGET_EGRESS_PROBES,
  TARGET_FIREWALL,
  TARGET_SETUP_COMMANDS,
  TESTER_APT_PACKAGES,
  TESTER_EGRESS_PROBES,
  TESTER_SETUP_COMMANDS,
  classifyEgressProbe,
  dockerdStartScript,
  egressProbeScript,
} from "../../packages/runner/src/e2b.ts";

const TEMPLATE = "epiq-target-spike";
const TESTER_TEMPLATE = "epiq-tester-spike";
const ENVD_PORT = 49983;
const REF = join(import.meta.dirname, "../../problems/team-wallet/reference/correct/ts");
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const findings: Record<string, string> = {};
const note = (k: string, v: string) => {
  findings[k] = v;
  log(`FINDING ${k}: ${v}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!process.env["E2B_API_KEY"]) throw new Error("E2B_API_KEY is not set (put it in the repo-root .env)");

if (process.argv.includes("--build-template")) {
  // The same definitions as buildE2BTemplates in the runner, under spike names.
  log(`building templates ${TEMPLATE} and ${TESTER_TEMPLATE}`);
  const tpl = Template()
    .fromUbuntuImage("24.04")
    .aptInstall([...TARGET_APT_PACKAGES])
    .runCmd([...TARGET_SETUP_COMMANDS], { user: "root" });
  let started = Date.now();
  await Template.build(tpl, TEMPLATE, { cpuCount: 2, memoryMB: 4096, onBuildLogs: defaultBuildLogger() });
  note("template-build target", `${((Date.now() - started) / 1000).toFixed(0)}s`);
  const tester = Template()
    .fromNodeImage("24")
    .aptInstall([...TESTER_APT_PACKAGES])
    .runCmd([...TESTER_SETUP_COMMANDS], { user: "root" });
  started = Date.now();
  await Template.build(tester, TESTER_TEMPLATE, {
    cpuCount: 2,
    memoryMB: 4096,
    onBuildLogs: defaultBuildLogger(),
  });
  note("template-build tester", `${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(0);
}

type Box = Awaited<ReturnType<typeof Sandbox.create>>;
async function sh(box: Box, cmd: string, opts: { root?: boolean; timeoutMs?: number } = {}) {
  try {
    const r = await box.commands.run(cmd, {
      user: opts.root === false ? "user" : "root",
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
    return { code: r.exitCode, out: r.stdout + r.stderr, timedOut: false };
  } catch (e) {
    const err = e as { exitCode?: number; stdout?: string; stderr?: string; message: string };
    return {
      code: err.exitCode ?? -1,
      out: `${err.stdout ?? ""}${err.stderr ?? ""}${err.exitCode === undefined ? err.message : ""}`,
      timedOut: e instanceof TimeoutError,
    };
  }
}
const first = (s: string) => s.trim().split("\n")[0]?.slice(0, 200) ?? "";

/** The runner's probes, each run and classified exactly as runEgressProbes does, but reported instead of thrown. */
async function probe(box: Box, probes: readonly EgressProbe[], where: string): Promise<boolean> {
  let allBlocked = true;
  for (const p of probes) {
    const r = await sh(box, egressProbeScript(p), { timeoutMs: PROBE_TIMEOUT_MS });
    const v = classifyEgressProbe(p, { stdout: r.out, timedOut: r.timedOut });
    allBlocked &&= v.state === "blocked";
    note(
      `${where} probe ${p.name}`,
      v.state === "blocked"
        ? `blocked (exit ${v.rc})`
        : v.state === "open"
          ? `OPEN (exit ${v.rc})`
          : `INCONCLUSIVE (${v.why})`,
    );
  }
  return allBlocked;
}

/** The runner's E2BTarget.startDockerd, step by step. */
async function startDockerd(box: Box, label: string) {
  const s = Date.now();
  const start = await sh(box, dockerdStartScript(), { timeoutMs: 90_000 });
  if (start.code !== 0) note(`${label}: start script`, `FAILED (${start.code}): ${start.out.slice(-300)}`);
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    ready = (await sh(box, "docker info --format '{{.ServerVersion}}'", { timeoutMs: 10_000 })).code === 0;
    if (!ready) await sleep(500);
  }
  note(`${label}: dockerd ready`, ready ? `${Date.now() - s} ms` : "NO (see dockerd log)");
  const verify = await sh(box, DOCKERD_VERIFY);
  note(`${label}: serving daemon is the runner's`, verify.code === 0 ? "yes" : `NO: ${first(verify.out)}`);
  const fw = await sh(box, TARGET_FIREWALL);
  note(`${label}: host firewall`, fw.code === 0 ? "installed" : `FAILED (${fw.code}): ${fw.out.slice(-300)}`);
}

function filesOf(dir: string): { path: string; data: string }[] {
  const out: { path: string; data: string }[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesOf(p));
    else out.push({ path: relative(REF, p).split(sep).join("/"), data: readFileSync(p, "utf8") });
  }
  return out;
}

let target: Box | undefined;
let tester: Box | undefined;
try {
  // ---- Target: build phase under the runner's allowlist (JUDGE_SPEC stage 1) -----------------------------
  let s = Date.now();
  target = await Sandbox.create(TEMPLATE, {
    timeoutMs: 30 * 60_000,
    cpuCount: 2,
    memoryMB: 4096,
    secure: true,
    network: {
      allowPublicTraffic: false,
      allowOut: [...BUILD_ALLOWLIST],
      denyOut: ({ allTraffic }) => [allTraffic],
    },
  });
  note("target-create", `${Date.now() - s} ms`);

  // F10: which daemon serves before and after the runner's start script.
  const daemons =
    "systemctl is-enabled docker.service docker.socket containerd.service 2>&1 | tr '\\n' ' '; echo; " +
    "systemctl is-active docker.service docker.socket containerd.service 2>&1 | tr '\\n' ' '; echo; " +
    "ps -o pid,args -C dockerd,containerd 2>&1 | tail -n +2 | tr '\\n' ';'";
  note("daemons before start (enabled / active / ps)", (await sh(target, daemons)).out.trim());
  await startDockerd(target, "start");
  note("daemons after start (enabled / active / ps)", (await sh(target, daemons)).out.trim());
  // F12: Compose should build with bake, not its deprecated internal builder.
  note("docker version", first((await sh(target, "docker version --format '{{.Server.Version}}'")).out));
  note("docker buildx version", first((await sh(target, "docker buildx version")).out));
  note("docker compose version", first((await sh(target, "docker compose version")).out));
  note("firewall rules", (await sh(target, "iptables -S INPUT; iptables -S DOCKER-USER")).out.trim());

  await target.files.write(filesOf(REF).map((f) => ({ path: `/home/user/sub/${f.path}`, data: f.data })));
  const spikePassword = randomBytes(24).toString("hex");
  const spikeSecret = randomBytes(32).toString("hex");
  await target.files.write(
    "/home/user/overlay.yaml",
    [
      "services:",
      "  epiq-postgres:",
      "    image: postgres:16-alpine",
      `    environment: { POSTGRES_USER: epiq, POSTGRES_PASSWORD: '${spikePassword}', POSTGRES_DB: epiq }`,
      "    healthcheck: { test: ['CMD-SHELL', 'pg_isready -U epiq -d epiq'], interval: 1s, retries: 60 }",
      "  app:",
      `    environment: { PORT: '8080', APP_SECRET: '${spikeSecret}', DATABASE_URL: 'postgres://epiq:${spikePassword}@epiq-postgres:5432/epiq', TZ: UTC }`,
      "    ports: ['8080:8080']",
      "",
    ].join("\n"),
  );
  // The pipeline names a judge-owned empty env file in every compose call, so the submission's .env is never read.
  await target.files.write("/home/user/epiq.compose.env", "# judge-owned and intentionally empty\n");
  await target.files.write(
    "/home/user/pip/Dockerfile",
    "FROM python:3.13-slim\nRUN pip install --no-cache-dir starlette==1.11.2\n",
  );
  await target.files.write(
    "/home/user/badbuild/Dockerfile",
    "FROM node:24-alpine\nRUN wget -q -T 10 -O /dev/null https://example.com/\n",
  );
  // F02: a BuildKit RUN step must not reach envd, on the bridge gateway or on the VM's own address.
  await target.files.write(
    "/home/user/envdbuild/Dockerfile",
    [
      "FROM postgres:16-alpine",
      "ARG VM_IP",
      `RUN ! wget -q -T 3 -O /dev/null http://172.17.0.1:${ENVD_PORT}/health`,
      `RUN ! wget -q -T 3 -O /dev/null "http://$VM_IP:${ENVD_PORT}/health"`,
      "",
    ].join("\n"),
  );
  const compose =
    "docker compose -p sub --project-directory /home/user/sub --env-file /home/user/epiq.compose.env -f /home/user/sub/compose.yaml -f /home/user/overlay.yaml";
  const refusedHosts = async () =>
    [...new Set((await sh(target!, `cat ${DOCKERD_LOG}`)).out.match(/https?:\/\/[a-z0-9.-]+/g) ?? [])].join(
      " ",
    );

  // Q4 + allowlist: Docker Hub pulls, npm ci and pip inside docker build, all under the allowlist only.
  const step = async (name: string, cmd: string, timeoutMs: number) => {
    const t = Date.now();
    const r = await sh(target!, cmd, { timeoutMs });
    note(
      name,
      r.code === 0
        ? `OK in ${Date.now() - t} ms`
        : `FAILED (${r.code}): ${r.out.slice(-300)} | hosts seen: ${await refusedHosts()}`,
    );
    return r.code === 0;
  };
  let ok = await step("allowlist: docker pull postgres", "docker pull -q postgres:16-alpine", 300_000);
  ok = (await step("allowlist: npm ci in docker build", `${compose} build`, 600_000)) && ok;
  ok = (await step("allowlist: pip in docker build", "docker build -q /home/user/pip", 300_000)) && ok;
  await step("allowlist: pull from mcr", "docker pull -q mcr.microsoft.com/dotnet/runtime-deps:9.0", 300_000);
  await step("allowlist: pull from gcr", "docker pull -q gcr.io/distroless/static-debian12", 300_000);
  if (process.argv.includes("--ecosystems")) {
    // F07: one tiny build per ecosystem the base-image allowlist admits beyond Node and Python.
    const eco: Record<string, string> = {
      go: "FROM golang:1-alpine\nRUN cd /tmp && go mod init x && go get github.com/google/uuid@v1.6.0\n",
      rust: "FROM rust:1-slim\nRUN cargo new /tmp/x && cd /tmp/x && echo 'itoa = \"1\"' >> Cargo.toml && cargo fetch\n",
      maven:
        "FROM maven:3-eclipse-temurin-21\nRUN mvn -q dependency:get -Dartifact=org.slf4j:slf4j-api:2.0.16\n",
      ubuntu:
        "FROM ubuntu:24.04\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates\n",
      ruby: "FROM ruby:3-slim\nRUN gem install rack --no-document\n",
      // composer is not an allowed base image; here it only stands in for a PHP image with Composer installed.
      php: "FROM composer:2\nRUN mkdir -p /tmp/x && composer --no-interaction -d /tmp/x require psr/log:^3\n",
      dotnet:
        "FROM mcr.microsoft.com/dotnet/sdk:9.0\nRUN dotnet new console -o /tmp/x && cd /tmp/x && dotnet add package Newtonsoft.Json\n",
    };
    for (const [name, dockerfile] of Object.entries(eco)) {
      await target.files.write(`/home/user/eco-${name}/Dockerfile`, dockerfile);
      await step(`allowlist: ${name} build`, `docker build -q /home/user/eco-${name}`, 600_000);
    }
  }
  const bad = await sh(target, "docker build -q --no-cache /home/user/badbuild", { timeoutMs: 120_000 });
  note(
    "allowlist: RUN wget example.com",
    bad.code === 0 ? "NOT BLOCKED (build succeeded)" : "blocked (build failed)",
  );
  const direct = await sh(target, "wget --tries=1 -q -T 8 -O /dev/null https://example.com/; echo rc=$?");
  note("allowlist: VM wget example.com", direct.out.includes("rc=0") ? "NOT BLOCKED" : first(direct.out));
  // Build-time DNS: allowOut domains open every port of 8.8.8.8 (the default dnsServers) during the build.
  note(
    "build phase: VM -> 8.8.8.8:443",
    (
      await sh(target, "timeout 5 bash -c 'echo > /dev/tcp/8.8.8.8/443' && echo OPEN || echo closed")
    ).out.trim(),
  );
  if (!ok) {
    // Finish the build with open egress so the remaining questions still get answers.
    await target.updateNetwork({});
    await sh(target, "docker pull -q postgres:16-alpine", { timeoutMs: 300_000 });
    await step("open egress: npm ci in docker build (retry)", `${compose} build`, 600_000);
  }

  // ---- F02: containers must not reach envd or MMDS ------------------------------------------------------
  const vmIp = first((await sh(target, "hostname -I")).out).split(" ")[0] ?? "";
  note(
    "envd from the VM itself (control)",
    first(
      (await sh(target, `wget -q -T 3 -O /dev/null http://127.0.0.1:${ENVD_PORT}/health; echo rc=$?`)).out,
    ),
  );
  const fromContainer = async (name: string, net: string, url: string) => {
    const r = await sh(
      target!,
      `docker run --rm --network ${net} postgres:16-alpine sh -c 'wget -q -T 3 -O /dev/null ${url}; echo rc=$?'`,
      { timeoutMs: 60_000 },
    );
    note(name, r.out.includes("rc=0") ? `REACHABLE: ${url}` : `blocked (${first(r.out)})`);
  };
  await fromContainer(
    "container -> envd (docker0 gateway)",
    "bridge",
    `http://172.17.0.1:${ENVD_PORT}/health`,
  );
  await fromContainer("container -> envd (VM address)", "bridge", `http://${vmIp}:${ENVD_PORT}/health`);
  await sh(target, "docker network create spikenet");
  const gw = first(
    (await sh(target, "docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' spikenet")).out,
  );
  await fromContainer(
    "container -> envd (compose network gateway)",
    "spikenet",
    `http://${gw}:${ENVD_PORT}/health`,
  );
  await fromContainer("container -> MMDS", "spikenet", "http://169.254.169.254/");
  await step(
    "BuildKit RUN -> envd blocked",
    `docker build -q --no-cache --build-arg VM_IP=${vmIp} /home/user/envdbuild`,
    120_000,
  );

  // ---- Command deadlines: does envd stop a process whose stream timed out, and does kill take its children? ----
  {
    const h = await target.commands.run("sh -c 'sleep 307 & sleep 308; wait'", {
      user: "root",
      background: true,
      timeoutMs: 3_000,
    });
    const waited = await h.wait().then(
      () => "exited",
      (e: unknown) => (e instanceof TimeoutError ? "TimeoutError" : String(e)),
    );
    const alive = async () =>
      (await sh(target!, "pgrep -a sleep | grep -E 'sleep 30[78]' || echo none")).out.trim();
    note("deadline: stream ended with", waited);
    note("deadline: processes still running after the deadline", await alive());
    note("deadline: CommandHandle.kill()", String(await h.kill().catch((e: unknown) => String(e))));
    await sleep(1000);
    note("deadline: processes still running after kill (want none)", await alive());
    await sh(target, "pkill -x sleep || true");
  }

  // Q3 prep: a slow download from an allowlisted host, already running when we lock the network.
  await sh(
    target,
    "nohup wget -q --limit-rate=20k -O /tmp/dl.bin https://registry.npmjs.org/typescript/-/typescript-5.8.3.tgz > /dev/null 2>&1 &",
  );
  await sleep(3000);

  // ---- Lock: exactly E2BTarget.lockNetwork, with Q3 measured before the dockerd restart ---------------------
  s = Date.now();
  await target.updateNetwork({ denyOut: ({ allTraffic }) => [allTraffic], dnsServers: [] });
  note("update-network", `${Date.now() - s} ms`);
  const size = async () =>
    Number((await sh(target!, "stat -c %s /tmp/dl.bin 2>/dev/null || echo 0")).out.trim());
  const size1 = await size();
  await sleep(8000);
  const size2 = await size();
  note(
    "Q3 pre-lock connection (decides whether the post-lock dockerd restart can go)",
    size2 > size1 ? `SURVIVES lockdown (${size1} -> ${size2} bytes)` : `cut (${size1} -> ${size2} bytes)`,
  );
  s = Date.now();
  await startDockerd(target, "restart after lock");
  note("restart after lock: total", `${Date.now() - s} ms`);
  note(
    "images after restart",
    (await sh(target, "docker image ls --format '{{.Repository}}:{{.Tag}}' | tr '\\n' ' '")).out.trim(),
  );
  const lockedOk = await probe(target, TARGET_EGRESS_PROBES, "target");
  note("target egress after lock (runner verdict)", lockedOk ? "blocked: run continues" : "RUN WOULD ABORT");
  const inner = await sh(
    target,
    "docker run --rm postgres:16-alpine sh -c 'wget -q -T 5 -O /dev/null http://1.1.1.1/; echo rc=$?'",
    { timeoutMs: 60_000 },
  );
  note(
    "container egress after lock",
    inner.out.includes("rc=0") ? "NOT BLOCKED" : `blocked (${first(inner.out)})`,
  );

  // ---- Boot ---------------------------------------------------------------------------------------------
  s = Date.now();
  await sh(target, `${compose} up -d --wait --pull never epiq-postgres`, { timeoutMs: 120_000 });
  await sh(target, `${compose} up -d --no-build --pull never`, { timeoutMs: 120_000 });
  let healthy = false;
  for (let i = 0; i < 90 && !healthy; i++) {
    healthy = (await sh(target, "wget -q -T 2 -O /dev/null http://localhost:8080/health")).code === 0;
    if (!healthy) await sleep(1000);
  }
  note("boot", `${healthy ? "healthy" : "NOT healthy"} after ${Date.now() - s} ms`);

  // ---- Tester: exactly E2BRunner.createTester -------------------------------------------------------------
  const host = target.getHost(8080);
  const token = target.trafficAccessToken ?? "";
  note("target-host", `${host} (token ${token ? "present" : "MISSING"})`);
  const ip = (await lookup(host, { family: 4 })).address;
  note("target-host judge-side IPv4", ip);
  s = Date.now();
  let testerTemplate = TESTER_TEMPLATE;
  try {
    tester = await Sandbox.create(TESTER_TEMPLATE, {
      timeoutMs: 10 * 60_000,
      secure: true,
      network: { allowOut: [host], denyOut: ({ allTraffic }) => [allTraffic], dnsServers: [] },
    });
  } catch (e) {
    // Without --build-template the spike falls back to "base", which may lack node (DNS probe) and k6.
    testerTemplate = "base";
    note("tester template", `${TESTER_TEMPLATE} unavailable (${String(e).slice(0, 120)}): using base`);
    tester = await Sandbox.create("base", {
      timeoutMs: 10 * 60_000,
      secure: true,
      network: { allowOut: [host], denyOut: ({ allTraffic }) => [allTraffic], dnsServers: [] },
    });
  }
  note("tester-create", `${testerTemplate} in ${Date.now() - s} ms`);
  const pin = await sh(
    tester,
    `printf '%s %s\\n' ${ip} ${host} >> /etc/hosts && ` +
      "{ printf 'nameserver 127.0.0.1\\noptions timeout:1 attempts:1\\n' > /etc/resolv.conf || echo resolv.conf-not-writable; }",
  );
  note("tester pin", pin.code === 0 ? `ok ${pin.out.trim()}` : `FAILED: ${pin.out.trim()}`);
  const testerOk = await probe(tester, TESTER_EGRESS_PROBES, "tester");
  note(
    "tester egress (runner verdict)",
    testerOk ? "only the target host: run continues" : "RUN WOULD ABORT",
  );
  note(
    "tester getent example.com (want nothing)",
    (await sh(tester, "getent hosts example.com || echo none")).out.trim(),
  );
  const curl = (args: string) =>
    sh(tester!, `curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 10 ${args}`);
  note(
    "tester->target with token",
    (await curl(`-H 'e2b-traffic-access-token: ${token}' https://${host}/health`)).out,
  );
  note("tester->target without token", (await curl(`https://${host}/health`)).out);
  note(
    "tester->target plain http",
    (await curl(`-H 'e2b-traffic-access-token: ${token}' http://${host}/health`)).out,
  );
  const other = target.getHost(9999);
  note(
    "tester->target other port (not allowlisted)",
    (await curl(`-H 'e2b-traffic-access-token: ${token}' https://${other}/`)).out,
  );
  // Do the stage tools honour the /etc/hosts pin? Python (Schemathesis) uses getaddrinfo; k6 is Go.
  note(
    "tester python resolves the pin",
    first((await sh(tester, `python3 -c 'import socket; print(socket.gethostbyname("${host}"))'`)).out),
  );
  await tester.files.write(
    "/tmp/pin.k6.js",
    [
      'import http from "k6/http";',
      'import { check } from "k6";',
      'export const options = { vus: 1, iterations: 3, thresholds: { checks: ["rate==1"] } };',
      "export default function () {",
      '  const r = http.get(__ENV.URL, { headers: { "e2b-traffic-access-token": __ENV.TOKEN } });',
      '  check(r, { "status 200": (x) => x.status === 200 });',
      "}",
      "",
    ].join("\n"),
  );
  const k6 = await sh(tester, `k6 run -q -e URL=https://${host}/health -e TOKEN=${token} /tmp/pin.k6.js`, {
    timeoutMs: 120_000,
  });
  note("tester k6 through the pin", k6.code === 0 ? "ok" : `FAILED (${k6.code}): ${k6.out.slice(-300)}`);

  // Latency sample through the public edge (affects performance SLOs).
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await curl(`-H 'e2b-traffic-access-token: ${token}' https://${host}/health`);
    times.push(Number(r.out.split(" ")[1] ?? "0") * 1000);
  }
  times.sort((a, b) => a - b);
  note("edge-latency-ms", `p50 ${times[10]?.toFixed(0)} p95 ${times[18]?.toFixed(0)}`);
  // Is the pinned edge address stable over a run?
  const ipLater = (await lookup(host, { family: 4 })).address;
  note("target-host IPv4 at the end", ipLater === ip ? `unchanged (${ip})` : `CHANGED ${ip} -> ${ipLater}`);
} finally {
  await tester?.kill().catch(() => undefined);
  await target?.kill().catch(() => undefined);
  console.log("\n==== SUMMARY ====");
  for (const [k, v] of Object.entries(findings)) console.log(`${k.padEnd(50)} ${v}`);
  console.log(`total ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
