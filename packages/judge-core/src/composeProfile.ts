/**
 * EPIQ Compose Profile validator (JUDGE_SPEC §3.1, ADR-0003).
 * Pure: takes file contents (and the submission manifest), returns violations. Any violation means verdict
 * REJECTED at intake.
 *
 * The validator must see exactly the model Docker Compose will run. Compose (compose-go + go-yaml v3) resolves
 * YAML merge keys, custom tags (`!reset`, `!override`) and `${VAR}` interpolation that the `yaml` package does
 * not, so every construct whose meaning could differ between the two is rejected outright, before any
 * structural check runs. Everything else is checked against allowlists: an unknown key is an error.
 */
import { posix } from "node:path";
import { isScalar, parseDocument, visit, type Document } from "yaml";
import type { SubmissionManifest } from "./intake.ts";

export interface ComposeAnalysis {
  ok: boolean;
  errors: string[];
  /** Contestant runtime services (always includes "app" when ok). */
  runtimeServices: string[];
  /** Optional contestant test service (label epiq.role: test). */
  testService?: string;
  /** Service name -> { context, dockerfile } (normalized; context relative to the repo root). */
  builds: Record<string, { context: string; dockerfile: string }>;
}

const MAX_RUNTIME_SERVICES = 3;
/** Bounds alias expansion (billion laughs): the yaml package throws once expanded aliases exceed it. */
const MAX_ALIAS_COUNT = 50;
const TOP_LEVEL_ALLOWED = new Set(["services", "volumes"]);
const TOP_LEVEL_FORBIDDEN_REASON: Record<string, string> = {
  include: "`include` is forbidden (one compose.yaml; nothing is pulled in from elsewhere)",
  secrets: "top-level `secrets` are forbidden (they read host files or environment variables)",
  configs: "top-level `configs` are forbidden (they read host files or environment variables)",
  networks: "custom networks are forbidden (the judge controls networking)",
};
const SERVICE_ALLOWED = new Set([
  "build",
  "command",
  "entrypoint",
  "environment",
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
  extends: "`extends` is forbidden (it pulls in other compose files)",
  env_file: "`env_file` is forbidden; set variables under `environment:` (the judge injects runtime config)",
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
  profiles: "profiles are set by the judge",
};
const BUILD_ALLOWED = new Set(["context", "dockerfile", "args", "target"]);
const HEALTHCHECK_ALLOWED = new Set([
  "test",
  "interval",
  "timeout",
  "retries",
  "start_period",
  "start_interval",
  "disable",
]);
const DEPENDS_ON_ALLOWED = new Set(["condition", "restart", "required"]);
const VOLUME_LONG_ALLOWED = new Set([
  "type",
  "source",
  "target",
  "read_only",
  "consistency",
  "volume",
  "tmpfs",
]);
const VOLUME_OPTIONS_ALLOWED: Record<string, ReadonlySet<string>> = {
  volume: new Set(["nocopy", "subpath"]),
  tmpfs: new Set(["size", "mode"]),
};
const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;
/** Docker's rule for volume names; also keeps paths, drive letters and pipes out of the namespace. */
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
/** compose-go's remote build-context prefixes (paths/context.go isRemoteContext). */
const REMOTE_BUILD_PREFIXES = ["https://", "http://", "git://", "ssh://", "github.com/", "git@"];

const INTERPOLATION_ERROR =
  "compose.yaml must not use variable interpolation ($…); the judge injects environment variables at runtime";
const MERGE_ERROR = "compose.yaml must not use YAML merge keys (`<<`)";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalarValue = (v: unknown) =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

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

/**
 * A build path (context or dockerfile) that Compose resolves locally, inside the repository. Stricter than
 * isSafeRelativePath: no `:` (URLs, `git@host:repo`, drive letters), no remote prefixes (`github.com/…`),
 * no backslashes, no stdin (`-`) and no `..` at all (after a symlinked directory, `..` resolves somewhere a
 * lexical check doesn't see). Returns the normalized path (no trailing slash, "." for the root) or null.
 */
export function normalizeLocalBuildPath(p: string): string | null {
  const lower = p.toLowerCase();
  if (
    p === "" ||
    p === "-" ||
    p.includes(":") ||
    p.includes("\\") ||
    REMOTE_BUILD_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    !isSafeRelativePath(p) ||
    p.split("/").includes("..")
  )
    return null;
  return posix.normalize(p).replace(/\/+$/, "") || ".";
}

/**
 * YAML features the `yaml` package and Compose's go-yaml may read differently: directives (`%YAML 1.1`
 * switches on merge keys and 1.1 scalars), explicit tags (`!reset`, `!override`, `!!merge`, `!!binary`),
 * and keys that are not plain scalars (an alias key can resolve to `<<`).
 */
function yamlSyntaxErrors(doc: Document): string[] {
  const errors = new Set<string>();
  if (doc.directives?.yaml.explicit) errors.add("compose.yaml must not use YAML directives (`%YAML`)");
  if (Object.keys(doc.directives?.tags ?? {}).some((handle) => handle !== "!!"))
    errors.add("compose.yaml must not use YAML directives (`%TAG`)");
  visit(doc, {
    Node(_, node) {
      if (node.tag !== undefined)
        errors.add(`compose.yaml must not use explicit YAML tags (\`${node.tag}\`)`);
    },
    Pair(_, pair) {
      if (!isScalar(pair.key)) errors.add("compose.yaml mapping keys must be plain scalars (no aliases)");
    },
  });
  return [...errors];
}

/**
 * Merge keys and interpolation anywhere in the resolved document (keys and string values, `x-` blocks
 * included). Compose resolves `<<` in every mapping, and interpolates every value with variables from the
 * project `.env`, the judge host's environment or `${VAR:-default}` defaults, so what intake saw would not
 * be what runs. `$$` is rejected too: one rule, no escaping subtleties.
 */
function resolvedValueErrors(value: unknown): string[] {
  const errors = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.includes("$")) errors.add(INTERPOLATION_ERROR);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x);
    } else if (isObj(v)) {
      for (const [key, x] of Object.entries(v)) {
        if (key.trim() === "<<") errors.add(MERGE_ERROR);
        if (key.includes("$")) errors.add(INTERPOLATION_ERROR);
        walk(x);
      }
    }
  };
  walk(value);
  return [...errors];
}

/**
 * Validate compose.yaml against the profile. `manifest` is the submission's file listing (the same one
 * checkManifest accepted): build contexts and Dockerfiles must be real directories and files in it.
 */
export function analyzeCompose(text: string, manifest: SubmissionManifest): ComposeAnalysis {
  const errors: string[] = [];
  const result: ComposeAnalysis = { ok: false, errors, runtimeServices: [], builds: {} };

  // parseDocument reports duplicate keys and multiple documents as errors instead of throwing.
  const parsed = parseDocument(text);
  const problem = parsed.errors[0];
  if (problem) {
    errors.push(`compose.yaml is not valid YAML: ${problem.message}`);
    return result;
  }
  errors.push(...yamlSyntaxErrors(parsed));
  if (errors.length > 0) return result;
  // Anything the parser only warns about is a construct we don't vouch for either.
  const warning = parsed.warnings[0];
  if (warning) {
    errors.push(`compose.yaml is not valid YAML: ${warning.message}`);
    return result;
  }
  let doc: unknown;
  try {
    doc = parsed.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (e) {
    errors.push(`compose.yaml is not valid YAML: ${(e as Error).message}`);
    return result;
  }
  errors.push(...resolvedValueErrors(doc));
  if (errors.length > 0) return result;

  if (!isObj(doc)) {
    errors.push("compose.yaml must be a mapping with a `services` key");
    return result;
  }

  for (const key of Object.keys(doc)) {
    if (TOP_LEVEL_FORBIDDEN_REASON[key]) errors.push(TOP_LEVEL_FORBIDDEN_REASON[key]);
    else if (!TOP_LEVEL_ALLOWED.has(key) && !key.startsWith("x-"))
      errors.push(`top-level key \`${key}\` is not allowed`);
  }

  const namedVolumes = new Set<string>();
  if (doc["volumes"] !== undefined) {
    if (!isObj(doc["volumes"])) errors.push("`volumes` must be a mapping of named volumes");
    else {
      for (const [name, spec] of Object.entries(doc["volumes"])) {
        if (VOLUME_NAME.test(name)) namedVolumes.add(name);
        else errors.push(`volume \`${name}\`: invalid name (letters, digits, '_', '.' and '-')`);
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
  const dirs = new Set(manifest.entries.filter((e) => e.type === "dir").map((e) => e.path));
  const files = new Set(manifest.entries.filter((e) => e.type === "file").map((e) => e.path));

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

    const build = checkBuild(raw["build"], where, dirs, files, errors);
    if (build) result.builds[name] = build;

    checkServiceShapes(raw, where, errors);

    // environment: reserved EPIQ_ prefix
    for (const key of envKeys(raw["environment"])) {
      if (key.trim().toUpperCase().startsWith("EPIQ_"))
        errors.push(`${where}: environment variable \`${key}\` uses the reserved EPIQ_ prefix`);
    }

    // volumes: named volumes or tmpfs only
    const vols = raw["volumes"];
    if (vols !== undefined) {
      if (!Array.isArray(vols)) errors.push(`${where}: \`volumes\` must be a list`);
      else for (const v of vols) checkServiceVolume(v, where, namedVolumes, errors);
    }

    // depends_on must reference contestant services
    for (const dep of dependsOn(raw["depends_on"], where, errors)) {
      if (!serviceNames.has(dep))
        errors.push(
          `${where}: depends_on \`${dep}\` is not a service in compose.yaml (backing services start before your app)`,
        );
    }

    const labels = raw["labels"];
    for (const key of envKeys(labels)) {
      if (key.trim().toLowerCase().startsWith("com.docker."))
        errors.push(`${where}: label \`${key}\` uses a prefix reserved for Docker`);
    }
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

/**
 * `build:` must name a local directory of the submission, and the Dockerfile a file of the submission inside
 * that directory, so the Dockerfile intake checks is the one Compose builds. Returns the normalized paths
 * when they are acceptable.
 */
function checkBuild(
  build: unknown,
  where: string,
  dirs: ReadonlySet<string>,
  files: ReadonlySet<string>,
  errors: string[],
): { context: string; dockerfile: string } | undefined {
  let contextRaw: unknown = ".";
  let dockerfileRaw: unknown = "Dockerfile";
  if (build === undefined) {
    errors.push(`${where}: \`build\` is required`);
    return undefined;
  } else if (typeof build === "string") {
    contextRaw = build;
  } else if (isObj(build)) {
    for (const key of Object.keys(build)) {
      if (!BUILD_ALLOWED.has(key)) errors.push(`${where}: build key \`${key}\` is not allowed`);
    }
    if (build["context"] !== undefined) contextRaw = build["context"];
    if (build["dockerfile"] !== undefined) dockerfileRaw = build["dockerfile"];
    if (build["target"] !== undefined && typeof build["target"] !== "string")
      errors.push(`${where}: build target must be a string`);
    const args = build["args"];
    if (args !== undefined) {
      if (!(isObj(args) && Object.values(args).every(isScalarValue)) && !isStringList(args))
        errors.push(`${where}: build args must be a mapping or a list of NAME=value strings`);
      for (const key of envKeys(args)) {
        // BUILDKIT_SYNTAX picks the Dockerfile frontend (the build-arg twin of `# syntax=`); the other
        // BUILDKIT_* args change how BuildKit runs the build. None of them is the contestant's to set.
        if (/^BUILDKIT_/i.test(key.trim()))
          errors.push(`${where}: build arg \`${key}\` is reserved for BuildKit`);
      }
    }
  } else {
    errors.push(`${where}: \`build\` must be a path or a mapping`);
    return undefined;
  }

  const context = typeof contextRaw === "string" ? normalizeLocalBuildPath(contextRaw) : null;
  if (context === null) {
    errors.push(`${where}: build context must be a relative path to a directory inside the repo`);
    return undefined;
  }
  if (context !== "." && !dirs.has(context)) {
    errors.push(`${where}: build context \`${context}\` is not a directory in the repository`);
    return undefined;
  }
  const dockerfile = typeof dockerfileRaw === "string" ? normalizeLocalBuildPath(dockerfileRaw) : null;
  if (dockerfile === null || dockerfile === ".") {
    errors.push(`${where}: dockerfile must be a relative path to a file inside the build context`);
    return undefined;
  }
  const path = posix.join(context, dockerfile);
  if (!files.has(path)) {
    errors.push(`${where}: dockerfile \`${path}\` is not a file in the repository`);
    return undefined;
  }
  return { context, dockerfile };
}

/** Value shapes of the allowed service keys, and the allowlists of their nested mappings. */
function checkServiceShapes(raw: Obj, where: string, errors: string[]): void {
  const bad = (key: string) => errors.push(`${where}: \`${key}\` has an invalid value`);
  for (const key of ["command", "entrypoint"]) {
    const v = raw[key];
    if (v !== undefined && v !== null && typeof v !== "string" && !isStringList(v)) bad(key);
  }
  for (const key of [
    "user",
    "working_dir",
    "read_only",
    "init",
    "stop_signal",
    "stop_grace_period",
    "restart",
  ]) {
    if (raw[key] !== undefined && !isScalarValue(raw[key])) bad(key);
  }
  for (const key of ["expose", "cap_drop"]) {
    const v = raw[key];
    if (
      v !== undefined &&
      !(Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number"))
    )
      bad(key);
  }
  const tmpfs = raw["tmpfs"];
  if (tmpfs !== undefined && typeof tmpfs !== "string" && !isStringList(tmpfs)) bad("tmpfs");
  for (const key of ["environment", "labels"]) {
    const v = raw[key];
    if (v !== undefined && !(isObj(v) && Object.values(v).every(isScalarValue)) && !isStringList(v)) bad(key);
  }
  const hc = raw["healthcheck"];
  if (hc !== undefined) {
    if (!isObj(hc)) bad("healthcheck");
    else {
      for (const key of Object.keys(hc)) {
        if (!HEALTHCHECK_ALLOWED.has(key)) errors.push(`${where}: healthcheck key \`${key}\` is not allowed`);
        else if (
          key === "test" ? typeof hc[key] !== "string" && !isStringList(hc[key]) : !isScalarValue(hc[key])
        )
          bad(`healthcheck.${key}`);
      }
    }
  }
}

/** Keys of a `KEY: value` mapping or of a `KEY=value` list (environment, labels, build args). */
function envKeys(env: unknown): string[] {
  if (isObj(env)) return Object.keys(env);
  if (Array.isArray(env))
    return env.filter((e): e is string => typeof e === "string").map((e) => e.split("=")[0] ?? "");
  return [];
}

function dependsOn(d: unknown, where: string, errors: string[]): string[] {
  if (d === undefined) return [];
  if (isStringList(d)) return d;
  if (isObj(d)) {
    for (const [dep, spec] of Object.entries(d)) {
      if (spec === null) continue;
      if (!isObj(spec)) errors.push(`${where}: depends_on \`${dep}\` must be a mapping`);
      else
        for (const key of Object.keys(spec)) {
          if (!DEPENDS_ON_ALLOWED.has(key) || !isScalarValue(spec[key]))
            errors.push(`${where}: depends_on \`${dep}\`: key \`${key}\` is not allowed`);
        }
    }
    return Object.keys(d);
  }
  errors.push(`${where}: \`depends_on\` must be a list or a mapping`);
  return [];
}

function checkServiceVolume(v: unknown, where: string, named: Set<string>, errors: string[]): void {
  if (typeof v === "string") {
    // Short syntax: "/target" (anonymous) or "name:/target[:mode]". Anything else (paths, drive letters,
    // pipes, "~") is a bind mount, or something we don't understand.
    const parts = v.split(":");
    const [source = "", target = "", mode] = parts;
    if (parts.length === 1) {
      if (!v.startsWith("/")) errors.push(`${where}: invalid volume entry \`${v}\``);
    } else if (
      source.startsWith(".") ||
      source.startsWith("/") ||
      source.startsWith("~") ||
      source.includes("/") ||
      source.includes("\\") ||
      /^[a-zA-Z]$/.test(source)
    ) {
      errors.push(`${where}: bind mounts are forbidden (\`${v}\`); use a named volume`);
    } else if (!named.has(source)) {
      errors.push(`${where}: volume \`${source}\` is not declared under top-level \`volumes\``);
    } else if (
      parts.length > 3 ||
      !target.startsWith("/") ||
      (mode !== undefined && !/^[a-zA-Z,]+$/.test(mode))
    ) {
      errors.push(`${where}: invalid volume entry \`${v}\``);
    }
    return;
  }
  if (isObj(v)) {
    // Long syntax: an explicit type and known keys only. A missing type used to default to "volume", which
    // let an entry with no visible source through.
    const type = v["type"];
    if (type !== "volume" && type !== "tmpfs") {
      errors.push(
        type === undefined
          ? `${where}: long-syntax volume entries need an explicit \`type\` (volume or tmpfs)`
          : `${where}: volume type \`${String(type)}\` is forbidden (only named volumes and tmpfs)`,
      );
      return;
    }
    for (const key of Object.keys(v)) {
      if (!VOLUME_LONG_ALLOWED.has(key)) errors.push(`${where}: volume key \`${key}\` is not allowed`);
    }
    const target = v["target"];
    if (typeof target !== "string" || !target.startsWith("/"))
      errors.push(`${where}: volume \`target\` must be an absolute path in the container`);
    if (v[type === "volume" ? "tmpfs" : "volume"] !== undefined)
      errors.push(`${where}: volume options do not match type \`${type}\``);
    const options = v[type];
    if (options !== undefined) {
      if (!isObj(options)) errors.push(`${where}: volume \`${type}\` options must be a mapping`);
      else
        for (const [key, value] of Object.entries(options)) {
          if (!VOLUME_OPTIONS_ALLOWED[type]?.has(key) || !isScalarValue(value))
            errors.push(`${where}: volume option \`${type}.${key}\` is not allowed`);
          else if (
            key === "subpath" &&
            (typeof value !== "string" || normalizeLocalBuildPath(value) === null)
          )
            errors.push(`${where}: volume subpath must be a relative path inside the volume`);
        }
    }
    const source = v["source"];
    if (type === "tmpfs") {
      if (source !== undefined) errors.push(`${where}: tmpfs volumes take no \`source\``);
    } else if (source !== undefined && (typeof source !== "string" || !named.has(source))) {
      errors.push(`${where}: volume \`${String(source)}\` is not declared under top-level \`volumes\``);
    }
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
