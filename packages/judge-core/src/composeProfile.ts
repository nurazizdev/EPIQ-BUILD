/**
 * EPIQ Compose Profile validator (JUDGE_SPEC §3.1, ADR-0003).
 * Pure: takes file contents, returns violations. Any violation means verdict REJECTED at intake.
 */
import { parse } from "yaml";

export interface ComposeAnalysis {
  ok: boolean;
  errors: string[];
  /** Contestant runtime services (always includes "app" when ok). */
  runtimeServices: string[];
  /** Optional contestant test service (label epiq.role: test). */
  testService?: string;
  /** Service name -> { context, dockerfile } (relative to repo root). */
  builds: Record<string, { context: string; dockerfile: string }>;
}

const MAX_RUNTIME_SERVICES = 3;
const TOP_LEVEL_ALLOWED = new Set(["services", "volumes"]);
const SERVICE_ALLOWED = new Set([
  "build",
  "command",
  "entrypoint",
  "environment",
  "env_file",
  "depends_on",
  "healthcheck",
  "user",
  "working_dir",
  "read_only",
  "labels",
  "volumes",
  "tmpfs",
  "expose",
  "init",
  "stop_signal",
  "stop_grace_period",
  "restart",
  "cap_drop",
]);
const SERVICE_FORBIDDEN_REASON: Record<string, string> = {
  image: "contestant services must build from source (`build:`), not use `image:`",
  privileged: "privileged containers are forbidden",
  cap_add: "adding capabilities is forbidden",
  devices: "device access is forbidden",
  security_opt: "security_opt is forbidden",
  sysctls: "sysctls are forbidden",
  pid: "sharing the PID namespace is forbidden",
  ipc: "sharing the IPC namespace is forbidden",
  network_mode: "network_mode is forbidden",
  networks: "custom networks are forbidden (the judge controls networking)",
  ports: "`ports` is forbidden (the judge controls what is exposed); use `expose` if needed",
  extra_hosts: "extra_hosts is forbidden",
  dns: "dns is forbidden",
  secrets: "secrets are forbidden",
  configs: "configs are forbidden",
  volumes_from: "volumes_from is forbidden",
  container_name: "container_name is forbidden",
  userns_mode: "userns_mode is forbidden",
  runtime: "runtime is forbidden",
  cgroup_parent: "cgroup_parent is forbidden",
  ulimits: "ulimits are set by the judge",
};
const BUILD_ALLOWED = new Set(["context", "dockerfile", "args", "target"]);
const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A path is safe if it is relative and cannot escape the repository root. */
export function isSafeRelativePath(p: string): boolean {
  if (p === "" || p.startsWith("/") || p.startsWith("\\") || p.startsWith("~") || /^[a-zA-Z]:/.test(p))
    return false;
  const parts = p.replace(/\\/g, "/").split("/");
  let depth = 0;
  for (const part of parts) {
    if (part === "..") depth -= 1;
    else if (part !== "." && part !== "") depth += 1;
    if (depth < 0) return false;
  }
  return true;
}

export function analyzeCompose(text: string): ComposeAnalysis {
  const errors: string[] = [];
  const result: ComposeAnalysis = { ok: false, errors, runtimeServices: [], builds: {} };

  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 50 });
  } catch (e) {
    errors.push(`compose.yaml is not valid YAML: ${(e as Error).message}`);
    return result;
  }
  if (!isObj(doc)) {
    errors.push("compose.yaml must be a mapping with a `services` key");
    return result;
  }

  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_ALLOWED.has(key) && !key.startsWith("x-"))
      errors.push(`top-level key \`${key}\` is not allowed`);
  }

  const namedVolumes = new Set<string>();
  if (doc["volumes"] !== undefined) {
    if (!isObj(doc["volumes"])) errors.push("`volumes` must be a mapping of named volumes");
    else {
      for (const [name, spec] of Object.entries(doc["volumes"])) {
        namedVolumes.add(name);
        if (spec !== null && !(isObj(spec) && Object.keys(spec).length === 0)) {
          errors.push(`volume \`${name}\` must be a plain named volume (no driver, driver_opts or external)`);
        }
      }
    }
  }

  const services = doc["services"];
  if (!isObj(services) || Object.keys(services).length === 0) {
    errors.push("`services` must be a non-empty mapping");
    return result;
  }
  const serviceNames = new Set(Object.keys(services));

  for (const [name, raw] of Object.entries(services)) {
    const where = `service \`${name}\``;
    if (!SERVICE_NAME.test(name))
      errors.push(`${where}: invalid name (lowercase letters, digits, '-' and '_')`);
    if (name.startsWith("epiq"))
      errors.push(`${where}: names starting with "epiq" are reserved for the judge`);
    if (!isObj(raw)) {
      errors.push(`${where}: must be a mapping`);
      continue;
    }

    for (const key of Object.keys(raw)) {
      if (SERVICE_FORBIDDEN_REASON[key]) errors.push(`${where}: ${SERVICE_FORBIDDEN_REASON[key]}`);
      else if (!SERVICE_ALLOWED.has(key) && !key.startsWith("x-"))
        errors.push(`${where}: key \`${key}\` is not allowed`);
    }

    // build
    const build = raw["build"];
    if (build === undefined) {
      errors.push(`${where}: \`build\` is required`);
    } else if (typeof build === "string") {
      if (!isSafeRelativePath(build))
        errors.push(`${where}: build context must be a relative path inside the repo`);
      else result.builds[name] = { context: build, dockerfile: "Dockerfile" };
    } else if (isObj(build)) {
      for (const key of Object.keys(build)) {
        if (!BUILD_ALLOWED.has(key)) errors.push(`${where}: build key \`${key}\` is not allowed`);
      }
      const context = typeof build["context"] === "string" ? build["context"] : ".";
      const dockerfile = typeof build["dockerfile"] === "string" ? build["dockerfile"] : "Dockerfile";
      if (!isSafeRelativePath(context))
        errors.push(`${where}: build context must be a relative path inside the repo`);
      if (!isSafeRelativePath(dockerfile))
        errors.push(`${where}: dockerfile must be a relative path inside the repo`);
      result.builds[name] = { context, dockerfile };
    } else {
      errors.push(`${where}: \`build\` must be a path or a mapping`);
    }

    // environment: reserved EPIQ_ prefix
    for (const key of envKeys(raw["environment"])) {
      if (key.toUpperCase().startsWith("EPIQ_"))
        errors.push(`${where}: environment variable \`${key}\` uses the reserved EPIQ_ prefix`);
    }

    // env_file paths must stay inside the repo
    const envFiles =
      raw["env_file"] === undefined
        ? []
        : Array.isArray(raw["env_file"])
          ? raw["env_file"]
          : [raw["env_file"]];
    for (const f of envFiles) {
      const path = typeof f === "string" ? f : isObj(f) && typeof f["path"] === "string" ? f["path"] : "";
      if (!isSafeRelativePath(path))
        errors.push(`${where}: env_file must be a relative path inside the repo`);
    }

    // volumes: named volumes or tmpfs only
    const vols = raw["volumes"];
    if (vols !== undefined) {
      if (!Array.isArray(vols)) errors.push(`${where}: \`volumes\` must be a list`);
      else for (const v of vols) checkServiceVolume(v, where, namedVolumes, errors);
    }

    // depends_on must reference contestant services
    for (const dep of dependsOn(raw["depends_on"])) {
      if (!serviceNames.has(dep))
        errors.push(
          `${where}: depends_on \`${dep}\` is not a service in compose.yaml (backing services start before your app)`,
        );
    }

    const labels = raw["labels"];
    const role = isObj(labels)
      ? labels["epiq.role"]
      : Array.isArray(labels)
        ? labels.find((l) => l === "epiq.role=test") && "test"
        : undefined;
    if (role === "test") {
      if (result.testService)
        errors.push(
          `only one service may have label epiq.role: test (found \`${result.testService}\` and \`${name}\`)`,
        );
      else result.testService = name;
    } else {
      result.runtimeServices.push(name);
    }
  }

  if (!serviceNames.has("app"))
    errors.push("a service named `app` is required (it must listen on $PORT, always 8080)");
  if (result.testService === "app") errors.push("`app` cannot be the test service");
  if (result.runtimeServices.length > MAX_RUNTIME_SERVICES) {
    errors.push(
      `at most ${MAX_RUNTIME_SERVICES} runtime services are allowed (found ${result.runtimeServices.length})`,
    );
  }

  result.ok = errors.length === 0;
  return result;
}

function envKeys(env: unknown): string[] {
  if (isObj(env)) return Object.keys(env);
  if (Array.isArray(env))
    return env.filter((e): e is string => typeof e === "string").map((e) => e.split("=")[0] ?? "");
  return [];
}

function dependsOn(d: unknown): string[] {
  if (Array.isArray(d)) return d.filter((x): x is string => typeof x === "string");
  if (isObj(d)) return Object.keys(d);
  return [];
}

function checkServiceVolume(v: unknown, where: string, named: Set<string>, errors: string[]): void {
  if (typeof v === "string") {
    const source = v.split(":")[0] ?? "";
    if (!v.includes(":")) return; // anonymous volume ("/data"), fine
    if (
      source.startsWith(".") ||
      source.startsWith("/") ||
      source.startsWith("~") ||
      /^[a-zA-Z]:/.test(source) ||
      source.includes("/")
    ) {
      errors.push(`${where}: bind mounts are forbidden (\`${v}\`); use a named volume`);
    } else if (!named.has(source)) {
      errors.push(`${where}: volume \`${source}\` is not declared under top-level \`volumes\``);
    }
    return;
  }
  if (isObj(v)) {
    const type = v["type"] ?? "volume";
    if (type === "tmpfs") return;
    if (type !== "volume") {
      errors.push(`${where}: volume type \`${String(type)}\` is forbidden (only named volumes and tmpfs)`);
      return;
    }
    const source = v["source"];
    if (typeof source === "string" && !named.has(source))
      errors.push(`${where}: volume \`${source}\` is not declared under top-level \`volumes\``);
    return;
  }
  errors.push(`${where}: invalid volume entry`);
}

// ---------------------------------------------------------------------------------------------
// Dockerfile base-image allowlist
// ---------------------------------------------------------------------------------------------

/** Official language/OS images. Mirrored through the registry cache in production. */
export const BASE_IMAGE_ALLOWLIST: readonly RegExp[] = [
  /^(docker\.io\/)?(library\/)?(node|python|golang|rust|eclipse-temurin|amazoncorretto|php|ruby|alpine|debian|ubuntu|busybox|nginx|caddy|httpd|openjdk|gradle|maven|elixir|erlang|haskell|swift|perl)(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/,
  /^(docker\.io\/)?(oven\/bun|denoland\/deno)(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/,
  /^mcr\.microsoft\.com\/dotnet\/[\w/-]+(:[\w.-]+)?$/,
  /^gcr\.io\/distroless\/[\w/-]+(:[\w.-]+)?$/,
  /^scratch$/,
];

export function checkDockerfileBaseImages(
  dockerfile: string,
  allowlist: readonly RegExp[] = BASE_IMAGE_ALLOWLIST,
): string[] {
  const errors: string[] = [];
  const stages = new Set<string>();
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!m) continue;
    const image = m[1] ?? "";
    const alias = m[2];
    if (image.includes("$")) errors.push(`FROM ${image}: variable base images are not allowed`);
    else if (!stages.has(image.toLowerCase()) && !allowlist.some((re) => re.test(image))) {
      errors.push(`FROM ${image}: base image is not on the allowlist (official language/OS images only)`);
    }
    if (alias) stages.add(alias.toLowerCase());
  }
  if (lines.every((l) => !/^\s*FROM\s/i.test(l))) errors.push("Dockerfile has no FROM instruction");
  return errors;
}
