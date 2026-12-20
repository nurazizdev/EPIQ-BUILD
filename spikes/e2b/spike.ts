/**
 * Throwaway E2B spike (ADR-0005 "Still to verify"). Run from this folder:
 *
 *   npm run spike -- --build-template     # first time: builds the Docker-enabled target template
 *   npm run spike                         # runs the checks
 *
 * Needs E2B_API_KEY in the repo-root .env (never printed). Creates two sandboxes, prints findings,
 * and always kills them at the end. Expected cost: well under $0.10 per run.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Sandbox, Template, defaultBuildLogger } from "e2b";

const TEMPLATE = "epiq-target-spike";
/** Registry hosts a build may reach (JUDGE_SPEC stage 1). The spike checks this list is sufficient. */
const BUILD_ALLOWLIST = [
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "dl-cdn.alpinelinux.org",
  "deb.debian.org",
];
const REF = join(import.meta.dirname, "../../problems/team-wallet/reference/correct/ts");
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const findings: Record<string, string> = {};
const note = (k: string, v: string) => {
  findings[k] = v;
  log(`FINDING ${k}: ${v}`);
};

if (!process.env["E2B_API_KEY"]) throw new Error("E2B_API_KEY is not set (put it in the repo-root .env)");

if (process.argv.includes("--build-template")) {
  log(`building template ${TEMPLATE}`);
  const tpl = Template()
    .fromUbuntuImage("24.04")
    .aptInstall(["docker.io", "docker-compose-v2", "curl", "wget", "ca-certificates"])
    .runCmd("usermod -aG docker user", { user: "root" });
  const started = Date.now();
  await Template.build(tpl, TEMPLATE, { cpuCount: 2, memoryMB: 4096, onBuildLogs: defaultBuildLogger() });
  note("template-build", `${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(0);
}

type Box = Awaited<ReturnType<typeof Sandbox.create>>;
async function sh(box: Box, cmd: string, opts: { root?: boolean; timeoutMs?: number } = {}) {
  try {
    const r = await box.commands.run(cmd, {
      user: opts.root ? "root" : "user",
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
    return { code: r.exitCode, out: r.stdout + r.stderr };
  } catch (e) {
    const err = e as { exitCode?: number; stdout?: string; stderr?: string; message: string };
    return {
      code: err.exitCode ?? -1,
      out: `${err.stdout ?? ""}${err.stderr ?? ""}${err.exitCode === undefined ? err.message : ""}`,
    };
  }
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
  // ---- Target: build phase under the registry allowlist (JUDGE_SPEC stage 1) -----------------------------
  // Domains are SNI-matched on 80/443 only. Docker Hub redirects blob downloads to a CDN host, so the list
  // below is a guess the spike confirms: on failure the dockerd log names the host that was refused.
  let s = Date.now();
  target = await Sandbox.create(TEMPLATE, {
    timeoutMs: 20 * 60_000,
    network: {
      allowPublicTraffic: false,
      allowOut: BUILD_ALLOWLIST,
      denyOut: ({ allTraffic }) => [allTraffic],
    },
  });
  note("target-create", `${Date.now() - s} ms`);
  s = Date.now();
  // Same command as packages/runner/src/e2b.ts DOCKERD_START: the spike must test what the runner does.
  await sh(target, "setsid nohup dockerd > /var/log/dockerd.log 2>&1 < /dev/null &", { root: true });
  for (
    let i = 0;
    i < 60 && (await sh(target, "docker info -f '{{.ServerVersion}}'", { root: true })).code !== 0;
    i++
  ) {
    await new Promise((r) => setTimeout(r, 500));
  }
  note("dockerd-ready", `${Date.now() - s} ms`);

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
  await target.files.write(
    "/home/user/pip/Dockerfile",
    "FROM python:3.13-slim\nRUN pip install --no-cache-dir starlette==1.11.2\n",
  );
  await target.files.write(
    "/home/user/badbuild/Dockerfile",
    "FROM node:24-alpine\nRUN wget -q -T 10 -O /dev/null https://example.com/\n",
  );
  const compose =
    "docker compose -p sub --project-directory /home/user/sub -f /home/user/sub/compose.yaml -f /home/user/overlay.yaml";
  const refusedHosts = async () =>
    [
      ...new Set(
        (await sh(target!, "cat /var/log/dockerd.log", { root: true })).out.match(
          /https?:\/\/[a-z0-9.-]+/g,
        ) ?? [],
      ),
    ].join(" ");

  // Q4 + allowlist: Docker Hub pulls, npm ci and pip inside docker build, all under the allowlist only.
  const step = async (name: string, cmd: string, timeoutMs: number) => {
    const t = Date.now();
    const r = await sh(target!, cmd, { root: true, timeoutMs });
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
  const bad = await sh(target, "docker build -q --no-cache /home/user/badbuild", {
    root: true,
    timeoutMs: 120_000,
  });
  note(
    "allowlist: RUN wget example.com",
    bad.code === 0 ? "NOT BLOCKED (build succeeded)" : "blocked (build failed)",
  );
  const direct = await sh(
    target,
    "curl -s -o /dev/null -w '%{http_code}' --max-time 8 https://example.com/ || true",
  );
  note(
    "allowlist: VM curl example.com",
    direct.out.trim() === "000" ? "blocked" : `NOT BLOCKED: ${direct.out.trim()}`,
  );
  if (!ok) {
    // Finish the build with open egress so the remaining questions still get answers.
    await target.updateNetwork({});
    await sh(target, "docker pull -q postgres:16-alpine", { root: true, timeoutMs: 300_000 });
    await step("open egress: npm ci in docker build (retry)", `${compose} build`, 600_000);
  }

  // Q3 prep: a slow download from an allowlisted host, already running when we lock the network.
  await sh(
    target,
    "nohup curl -s --limit-rate 20k -o /tmp/dl.bin https://registry.npmjs.org/typescript/-/typescript-5.8.3.tgz > /dev/null 2>&1 &",
    {
      root: true,
    },
  );
  await new Promise((r) => setTimeout(r, 3000));

  // ---- Lock -------------------------------------------------------------------------------------------
  s = Date.now();
  await target.updateNetwork({ denyOut: ({ allTraffic }) => [allTraffic], dnsServers: [] });
  note("update-network", `${Date.now() - s} ms`);
  const probe = await sh(
    target,
    "wget -q -T 5 -O /dev/null http://1.1.1.1/ && echo OPEN-IP; wget -q -T 5 -O /dev/null http://example.com/ && echo OPEN-DNS; true",
  );
  note("egress-after-lock", probe.out.includes("OPEN") ? `NOT BLOCKED: ${probe.out.trim()}` : "blocked");
  const inner = await sh(
    target,
    "docker run --rm postgres:16-alpine sh -c 'wget -q -T 5 -O /dev/null http://1.1.1.1/ && echo OPEN; true'",
    {
      root: true,
      timeoutMs: 60_000,
    },
  );
  note("container-egress-after-lock", inner.out.includes("OPEN") ? "NOT BLOCKED" : "blocked");
  const size1 = Number((await sh(target, "stat -c %s /tmp/dl.bin 2>/dev/null || echo 0")).out.trim());
  await new Promise((r) => setTimeout(r, 8000));
  const size2 = Number((await sh(target, "stat -c %s /tmp/dl.bin 2>/dev/null || echo 0")).out.trim());
  note(
    "pre-lock-connection",
    size2 > size1 ? `SURVIVES lockdown (${size1} -> ${size2} bytes)` : `cut (${size1} -> ${size2} bytes)`,
  );

  // ---- Boot ---------------------------------------------------------------------------------------------
  s = Date.now();
  await sh(target, `${compose} up -d --wait --pull never epiq-postgres`, { root: true, timeoutMs: 120_000 });
  await sh(target, `${compose} up -d --no-build --pull never`, { root: true, timeoutMs: 120_000 });
  let healthy = false;
  for (let i = 0; i < 90 && !healthy; i++) {
    healthy = (await sh(target, "curl -sf http://localhost:8080/health")).code === 0;
    if (!healthy) await new Promise((r) => setTimeout(r, 1000));
  }
  note("boot", `${healthy ? "healthy" : "NOT healthy"} after ${Date.now() - s} ms`);

  // ---- Tester: may reach exactly the target's port host ---------------------------------------------------
  const host = target.getHost(8080);
  const token = target.trafficAccessToken ?? "";
  note("target-host", `${host} (token ${token ? "present" : "MISSING"})`);
  s = Date.now();
  tester = await Sandbox.create("base", {
    timeoutMs: 10 * 60_000,
    network: { allowOut: [host], denyOut: ({ allTraffic }) => [allTraffic] },
  });
  note("tester-create", `${Date.now() - s} ms`);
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
  note("tester->example.com", (await curl("https://example.com/")).out);
  note("tester->1.1.1.1", (await curl("http://1.1.1.1/")).out);
  note(
    "tester->8.8.8.8:53 (DNS hole)",
    (
      await sh(tester, "timeout 5 bash -c 'echo > /dev/tcp/8.8.8.8/53' && echo OPEN || echo closed")
    ).out.trim(),
  );
  const other = target.getHost(9999);
  note(
    "tester->target other port",
    (await curl(`-H 'e2b-traffic-access-token: ${token}' https://${other}/`)).out,
  );

  // Latency sample through the public edge (affects performance SLOs).
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await curl(`-H 'e2b-traffic-access-token: ${token}' https://${host}/health`);
    times.push(Number(r.out.split(" ")[1] ?? "0") * 1000);
  }
  times.sort((a, b) => a - b);
  note("edge-latency-ms", `p50 ${times[10]?.toFixed(0)} p95 ${times[18]?.toFixed(0)}`);
} finally {
  await tester?.kill().catch(() => undefined);
  await target?.kill().catch(() => undefined);
  console.log("\n==== SUMMARY ====");
  for (const [k, v] of Object.entries(findings)) console.log(`${k.padEnd(34)} ${v}`);
  console.log(`total ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
