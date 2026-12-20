import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  analyzeCompose,
  checkDockerfileBaseImages,
  isSafeRelativePath,
  normalizeLocalBuildPath,
} from "./composeProfile.ts";
import { manifestFromDir, type SubmissionEntry, type SubmissionManifest } from "./intake.ts";
import { buildOverlay } from "./overlay.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** A manifest with these files (and their parent directories); a trailing "/" makes a directory. */
function manifest(...paths: string[]): SubmissionManifest {
  const entries = new Map<string, SubmissionEntry>();
  for (const p of paths) {
    const isDir = p.endsWith("/");
    const path = isDir ? p.slice(0, -1) : p;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      entries.set(d, { path: d, type: "dir", size: 0 });
    }
    entries.set(path, { path, type: isDir ? "dir" : "file", size: 10 });
  }
  return { entries: [...entries.values()], truncated: false };
}

const REPO = manifest("compose.yaml", "Dockerfile", "worker/Dockerfile.prod", "tests/Dockerfile", "src/a.ts");
const analyze = (text: string, m: SubmissionManifest = REPO) => analyzeCompose(text, m);

const valid = `
services:
  app:
    build: .
    environment:
      LOG_LEVEL: info
    volumes:
      - uploads:/data
  worker:
    build:
      context: ./worker
      dockerfile: Dockerfile.prod
    depends_on: [app]
  tests:
    build: ./tests
    labels:
      epiq.role: test
volumes:
  uploads:
`;

function expectRejected(text: string, pattern: RegExp, m: SubmissionManifest = REPO) {
  const a = analyze(text, m);
  expect(a.ok).toBe(false);
  expect(a.errors.join("\n")).toMatch(pattern);
}

describe("analyzeCompose", () => {
  it("accepts a valid profile and classifies services", () => {
    const a = analyze(valid);
    expect(a.errors).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.runtimeServices).toEqual(["app", "worker"]);
    expect(a.testService).toBe("tests");
    expect(a.builds["app"]).toEqual({ context: ".", dockerfile: "Dockerfile" });
    expect(a.builds["worker"]).toEqual({ context: "worker", dockerfile: "Dockerfile.prod" });
  });

  it("accepts the allowed keys in their documented shapes", () => {
    const text = `
x-env: &env
  LOG_LEVEL: info
services:
  app:
    build:
      context: .
      dockerfile: ./Dockerfile
      target: runtime
      args: { NODE_VERSION: "24" }
    command: ["node", "server.js"]
    entrypoint: /bin/sh
    environment: *env
    user: "1000"
    working_dir: /app
    read_only: true
    init: true
    stop_signal: SIGTERM
    stop_grace_period: 5s
    restart: "no"
    cap_drop: [ALL]
    expose: ["3000", 4000]
    tmpfs: [/tmp]
    labels: ["epiq.note=hello"]
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:8080/health"]
      interval: 5s
      retries: 3
    volumes:
      - /scratch
      - data:/data:ro
      - type: volume
        source: data
        target: /data2
        read_only: true
        volume: { nocopy: true }
      - type: tmpfs
        target: /run/cache
        tmpfs: { size: 1048576 }
    depends_on:
      worker: { condition: service_healthy }
  worker:
    build: worker/
    x-note: extension fields are fine
volumes:
  data: {}
`;
    const m = manifest("Dockerfile", "worker/Dockerfile");
    expect(analyze(text, m).errors).toEqual([]);
  });

  const rejects: Array<[string, string, RegExp]> = [
    ["privileged", "services:\n  app:\n    build: .\n    privileged: true\n", /privileged/],
    ["image", "services:\n  app:\n    image: nginx\n", /build from source/],
    ["ports", "services:\n  app:\n    build: .\n    ports: ['80:80']\n", /ports/],
    ["bind mount", "services:\n  app:\n    build: .\n    volumes: ['./data:/data']\n", /bind mounts/],
    [
      "docker socket",
      "services:\n  app:\n    build: .\n    volumes: ['/var/run/docker.sock:/var/run/docker.sock']\n",
      /bind mounts/,
    ],
    [
      "long-syntax bind",
      "services:\n  app:\n    build: .\n    volumes:\n      - type: bind\n        source: /\n        target: /host\n",
      /forbidden/,
    ],
    [
      "reserved env",
      "services:\n  app:\n    build: .\n    environment:\n      EPIQ_JUDGE: x\n",
      /reserved EPIQ_ prefix/,
    ],
    [
      "reserved env (list form, padded)",
      "services:\n  app:\n    build: .\n    environment: [' epiq_judge=x']\n",
      /reserved EPIQ_ prefix/,
    ],
    ["escaping context", "services:\n  app:\n    build: ../other\n", /inside the repo/],
    ["missing app", "services:\n  web:\n    build: .\n", /named `app`/],
    ["network_mode", "services:\n  app:\n    build: .\n    network_mode: host\n", /network_mode/],
    ["unknown top-level", "name: x\nservices:\n  app:\n    build: .\n", /top-level key `name`/],
    [
      "reserved service name",
      "services:\n  app:\n    build: .\n  epiq-postgres:\n    build: .\n",
      /reserved/,
    ],
    [
      "too many runtime services",
      "services:\n  app: {build: .}\n  a: {build: .}\n  b: {build: .}\n  c: {build: .}\n",
      /at most 3 runtime services/,
    ],
    [
      "build network",
      "services:\n  app:\n    build:\n      context: .\n      network: host\n",
      /build key `network`/,
    ],
    ["undeclared volume", "services:\n  app:\n    build: .\n    volumes: ['data:/data']\n", /not declared/],
  ];
  for (const [name, text, pattern] of rejects) {
    it(`rejects ${name}`, () => expectRejected(text, pattern));
  }
});

describe("analyzeCompose: YAML merge keys and other parser differences (F13)", () => {
  const MERGE = /merge keys/;

  it("rejects a merge key that smuggles the Docker socket into a volume entry", () => {
    expectRejected(
      "x-sock: &sock {type: bind, source: /var/run/docker.sock, target: /var/run/docker.sock}\n" +
        "services: {app: {build: ., volumes: [ {<<: *sock} ]}}\n",
      MERGE,
    );
  });

  it("rejects a merge key that binds the root filesystem", () => {
    expectRejected(
      "x-root: &root {type: bind, source: /, target: /host}\n" +
        "services:\n  app:\n    build: .\n    volumes:\n      - <<: *root\n",
      MERGE,
    );
  });

  it.each([
    [
      "environment",
      "x-e: &e {EPIQ_X: '1'}\nservices:\n  app:\n    build: .\n    environment:\n      <<: *e\n",
    ],
    ["labels", "x-l: &l {epiq.role: test}\nservices:\n  app:\n    build: .\n    labels:\n      <<: *l\n"],
    [
      "healthcheck",
      "x-h: &h {test: [CMD, 'true'], bogus: 1}\nservices:\n  app:\n    build: .\n    healthcheck:\n      <<: *h\n",
    ],
    ["build", "x-b: &b {context: /}\nservices:\n  app:\n    build:\n      <<: *b\n"],
    ["service", "x-p: &p {privileged: true}\nservices:\n  app:\n    <<: *p\n    build: .\n"],
    ["top level", "x-v: &v {volumes: {}}\n<<: *v\nservices:\n  app:\n    build: .\n"],
    ["extension block", "x-a: &a {k: v}\nx-b:\n  <<: *a\nservices:\n  app:\n    build: .\n"],
    [
      "quoted key",
      "x-sock: &sock {type: bind, source: /var/run/docker.sock, target: /s}\n" +
        "services:\n  app:\n    build: .\n    volumes:\n      - '<<': *sock\n",
    ],
  ])("rejects a merge key in %s", (_, text) => expectRejected(text, MERGE));

  it("rejects an alias used as a key (it can resolve to `<<`)", () => {
    expectRejected(
      "x-k: &k <<\nx-sock: &sock {type: bind, source: /var/run/docker.sock, target: /s}\n" +
        "services:\n  app:\n    build: .\n    volumes:\n      - *k : *sock\n",
      /plain scalars/,
    );
  });

  it("rejects explicit tags, including Compose's !reset and !override", () => {
    expectRejected("services:\n  app:\n    build: .\n    volumes: !reset []\n", /explicit YAML tags/);
    expectRejected("services:\n  app:\n    build: !override .\n", /explicit YAML tags/);
    expectRejected("services:\n  app:\n    build: !!str .\n", /explicit YAML tags/);
  });

  it('rejects keys that are not strings (`1` and `"1"` would collide after conversion)', () => {
    expectRejected(
      'services:\n  app:\n    build: .\n    environment: {1: a, "1": b}\n',
      /mapping keys must be strings/,
    );
    expectRejected("services:\n  app:\n    build: .\n  1:\n    build: .\n", /mapping keys must be strings/);
  });

  it("rejects YAML directives, duplicate keys, multiple documents and non-scalar keys", () => {
    expectRejected("%YAML 1.1\n---\nservices:\n  app:\n    build: .\n", /directives/);
    expectRejected("%TAG !e! tag:example.com,2000:\n---\nservices:\n  app:\n    build: .\n", /directives/);
    expectRejected("services:\n  app:\n    build: .\n    build: ./worker\n", /not valid YAML/);
    expectRejected(
      "services:\n  app:\n    build: .\n---\nservices:\n  app:\n    privileged: true\n",
      /valid YAML/,
    );
    expectRejected("services:\n  app:\n    build: .\n    ? [a, b]\n    : x\n", /plain scalars/);
  });

  it("bounds alias expansion (billion laughs)", () => {
    const bomb =
      "a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\n" +
      "c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]\n" +
      "services:\n  app:\n    build: .\n";
    expectRejected(bomb, /alias count/);
  });

  it("keeps plain anchors and aliases working", () => {
    const text =
      "x-env: &env {LOG_LEVEL: info}\nx-vol: &vol {type: volume, source: data, target: /data}\n" +
      "services:\n  app:\n    build: .\n    environment: *env\n    volumes: [*vol]\nvolumes:\n  data:\n";
    expect(analyze(text).errors).toEqual([]);
  });

  it("requires an explicit type and known keys in long-syntax volumes", () => {
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes:\n      - source: /var/run/docker.sock\n        target: /x\n",
      /explicit `type`/,
    );
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes:\n      - {type: volume, source: data, target: /d, bind: {propagation: shared}}\n" +
        "volumes:\n  data:\n",
      /volume key `bind` is not allowed/,
    );
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes:\n      - {type: volume, source: data, target: /d, volume: {driver: local}}\n" +
        "volumes:\n  data:\n",
      /volume option `volume.driver`/,
    );
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes:\n      - {type: volume, source: data, target: /d, volume: {subpath: ../..}}\n" +
        "volumes:\n  data:\n",
      /subpath/,
    );
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes:\n      - {type: tmpfs, source: /etc, target: /d}\n",
      /tmpfs volumes take no `source`/,
    );
  });

  it.each(["bind", "image", "npipe", "cluster"])("rejects long-syntax volume type %s", (type) => {
    expectRejected(
      `services:\n  app:\n    build: .\n    volumes:\n      - {type: ${type}, source: x, target: /x}\n`,
      /forbidden/,
    );
  });

  it.each([
    "C:\\Windows:/x",
    "\\\\.\\pipe\\docker_engine:/x",
    "~/secrets:/x",
    "data",
    "data:relative",
    "data:/x:ro:extra",
  ])("rejects short-syntax volume %s", (entry) => {
    const text = `services:\n  app:\n    build: .\n    volumes: [${JSON.stringify(entry)}]\nvolumes:\n  data:\n  C:\n`;
    expect(analyze(text).ok).toBe(false);
  });

  it("rejects volume names that are not Docker volume names", () => {
    expectRejected(
      "services:\n  app:\n    build: .\n    volumes: ['a b:/x']\nvolumes:\n  'a b':\n",
      /invalid name/,
    );
  });
});

describe("analyzeCompose: variable interpolation (G1, F14)", () => {
  const INTERPOLATION = /must not use variable interpolation/;

  it.each([
    [
      "volume source with a default (G1)",
      'services: {app: {build: ., volumes: ["${H:-/var/run/docker.sock}:/x"]}}\nvolumes: {"${H": }\n',
    ],
    ["bare volume source (G1)", 'services: {app: {build: ., volumes: ["${H}:/x"]}}\nvolumes: {"${H}": }\n'],
    [
      "long-syntax volume source (G1)",
      "services:\n  app:\n    build: .\n    volumes:\n      - type: volume\n        source: ${H}\n        target: /x\nvolumes:\n  data:\n",
    ],
    ["build context (F14 c)", 'services:\n  app:\n    build: "${X:-/}"\n'],
    [
      "dockerfile (F14 b)",
      'services:\n  app:\n    build: {context: ., dockerfile: "${DF:-Dockerfile.evil}"}\n',
    ],
    [
      "dockerfile without colon",
      'services:\n  app:\n    build: {context: ., dockerfile: "${DF-Dockerfile.evil}"}\n',
    ],
    [
      "environment list key (F14 d)",
      'services:\n  app:\n    build: .\n    environment: ["${A:-EPIQ_X}=1"]\n',
    ],
    ["environment mapping key", 'services:\n  app:\n    build: .\n    environment: {"${A:-EPIQ_X}": "1"}\n'],
    ["escaped $$", "services:\n  app:\n    build: .\n    command: echo $$HOME\n"],
    ["user", "services:\n  app:\n    build: .\n    user: $UID\n"],
    ["extension block", "x-a: ${A}\nservices:\n  app:\n    build: .\n"],
  ])("rejects interpolation in %s", (_, text) => expectRejected(text, INTERPOLATION));
});

describe("analyzeCompose: build context and dockerfile stay in the submission (F14)", () => {
  const decoys = manifest(
    "Dockerfile",
    "github.com/attacker/repo/Dockerfile",
    "worker/Dockerfile",
    "Dockerfile.evil",
  );
  decoys.entries.push(
    { path: "alias", type: "symlink", size: 0, linkTarget: "worker" },
    { path: "linked", type: "symlink", size: 0, linkTarget: "Dockerfile" },
  );

  it.each([
    ["github.com/attacker/repo", "services:\n  app:\n    build: github.com/attacker/repo\n"],
    [
      "https tarball",
      'services:\n  app:\n    build: {context: "https://registry.npmjs.org/x/-/x-1.0.0.tgz"}\n',
    ],
    ["git@ URL", 'services:\n  app:\n    build: "git@github.com:attacker/repo.git"\n'],
    ["git:// URL", 'services:\n  app:\n    build: "git://github.com/attacker/repo"\n'],
    ["ssh:// URL", 'services:\n  app:\n    build: "ssh://git@host/repo"\n'],
    ["http:// URL", 'services:\n  app:\n    build: "http://host/ctx.tar"\n'],
    ["stdin", "services:\n  app:\n    build: '-'\n"],
    ["absolute path", "services:\n  app:\n    build: /\n"],
    ["drive letter", "services:\n  app:\n    build: 'C:/x'\n"],
    ["backslashes", "services:\n  app:\n    build: 'worker\\\\x'\n"],
    ["dot-dot inside the repo", "services:\n  app:\n    build: worker/../worker\n"],
  ])("rejects a %s context", (_, text) => expectRejected(text, /build context/, decoys));

  it("rejects contexts that are not directories of the submission", () => {
    expectRejected("services:\n  app:\n    build: ./missing\n", /not a directory/, decoys);
    expectRejected("services:\n  app:\n    build: ./Dockerfile\n", /not a directory/, decoys);
    expectRejected("services:\n  app:\n    build: ./alias\n", /not a directory/, decoys);
  });

  it("rejects dockerfiles that are not files inside the context", () => {
    expectRejected("services:\n  app:\n    build: {context: ., dockerfile: Nope}\n", /not a file/, decoys);
    expectRejected(
      "services:\n  app:\n    build: {context: worker, dockerfile: ../Dockerfile.evil}\n",
      /dockerfile must be/,
      decoys,
    );
    expectRejected(
      "services:\n  app:\n    build: {context: ., dockerfile: /etc/passwd}\n",
      /dockerfile/,
      decoys,
    );
    expectRejected("services:\n  app:\n    build: {context: ., dockerfile: linked}\n", /not a file/, decoys);
    expectRejected("services:\n  app:\n    build: {context: ., dockerfile: worker}\n", /not a file/, decoys);
  });

  it("accepts a context and dockerfile that exist, in any spelling", () => {
    const a = analyze(
      "services:\n  app:\n    build: {context: ./worker/, dockerfile: ./Dockerfile}\n",
      decoys,
    );
    expect(a.errors).toEqual([]);
    expect(a.builds["app"]).toEqual({ context: "worker", dockerfile: "Dockerfile" });
  });

  it.each([
    "dockerfile_inline: 'FROM evil'",
    "secrets: [s]",
    "ssh: [default]",
    "additional_contexts: {x: /}",
  ])("rejects build.%s", (line) =>
    expectRejected(`services:\n  app:\n    build:\n      context: .\n      ${line}\n`, /build key/),
  );

  it("rejects BuildKit-reserved build args", () => {
    expectRejected(
      "services:\n  app:\n    build:\n      context: .\n      args: {BUILDKIT_SYNTAX: attacker/frontend}\n",
      /reserved for BuildKit/,
    );
    expectRejected(
      "services:\n  app:\n    build:\n      context: .\n      args: ['buildkit_syntax=attacker/frontend']\n",
      /reserved for BuildKit/,
    );
  });
});

describe("analyzeCompose: keys that reach host paths, remote resources or other files", () => {
  it.each([
    ["include", "include: [../other.yaml]\nservices:\n  app:\n    build: .\n", /include/],
    ["top-level secrets", "secrets:\n  s: {file: /etc/shadow}\nservices:\n  app:\n    build: .\n", /secrets/],
    ["top-level configs", "configs:\n  c: {environment: HOME}\nservices:\n  app:\n    build: .\n", /configs/],
    ["top-level networks", "networks:\n  n: {}\nservices:\n  app:\n    build: .\n", /networks/],
    ["extends", "services:\n  app:\n    build: .\n    extends: {file: ../x.yaml, service: y}\n", /extends/],
    ["env_file", "services:\n  app:\n    build: .\n    env_file: .env\n", /env_file/],
    ["devices", "services:\n  app:\n    build: .\n    devices: ['/dev/kvm:/dev/kvm']\n", /device/],
    ["profiles", "services:\n  app:\n    build: .\n    profiles: [epiq-test]\n", /profiles/],
    ["service secrets", "services:\n  app:\n    build: .\n    secrets: [s]\n", /secrets/],
    ["use_api_socket", "services:\n  app:\n    build: .\n    use_api_socket: true\n", /use_api_socket/],
    ["label_file", "services:\n  app:\n    build: .\n    label_file: /etc/passwd\n", /label_file/],
    [
      "post_start",
      "services:\n  app:\n    build: .\n    post_start: [{command: x, privileged: true}]\n",
      /post_start/,
    ],
    ["develop", "services:\n  app:\n    build: .\n    develop: {watch: []}\n", /develop/],
    [
      "driver volume",
      "services:\n  app:\n    build: .\nvolumes:\n  v: {driver_opts: {device: /}}\n",
      /plain named/,
    ],
    [
      "healthcheck unknown key",
      "services:\n  app:\n    build: .\n    healthcheck: {test: [CMD, x], privileged: true}\n",
      /healthcheck key/,
    ],
    [
      "depends_on unknown key",
      "services:\n  app:\n    build: .\n    depends_on: {w: {condition: service_started, x: 1}}\n  w:\n    build: .\n",
      /depends_on `w`: key `x`/,
    ],
    [
      "Docker-reserved label",
      "services:\n  app:\n    build: .\n    labels: {com.docker.compose.service: postgres}\n",
      /reserved for Docker/,
    ],
    [
      "non-scalar environment",
      "services:\n  app:\n    build: .\n    environment: {A: {b: 1}}\n",
      /environment/,
    ],
  ])("rejects %s", (_, text, pattern) => expectRejected(text, pattern));
});

describe("analyzeCompose on the repository's own submissions", () => {
  const ignore = (rel: string) => rel.split("/").some((s) => s === "node_modules" || s === ".git");
  const loadDir = (rel: string) => {
    const dir = join(REPO_ROOT, rel);
    return { text: readFileSync(join(dir, "compose.yaml"), "utf8"), m: manifestFromDir(dir, ignore), dir };
  };

  it.each([
    "problems/team-wallet/reference/correct/ts",
    "problems/team-wallet/reference/correct/python",
    "judge-selftest/reference/correct/hostile",
  ])("accepts %s (compose.yaml and Dockerfile)", (rel) => {
    const { text, m, dir } = loadDir(rel);
    const a = analyzeCompose(text, m);
    expect(a.errors).toEqual([]);
    for (const b of Object.values(a.builds)) {
      const dockerfile = readFileSync(join(dir, b.context, b.dockerfile), "utf8");
      expect(checkDockerfileBaseImages(dockerfile)).toEqual([]);
    }
  });

  /** Apply a single-hunk flaw.patch that covers the whole compose.yaml. */
  const patched = (base: string, patch: string) => {
    const hunk = patch
      .split(/\r?\n/)
      .slice(patch.split(/\r?\n/).findIndex((l) => l.startsWith("@@ -1,")) + 1);
    const oldLines = hunk.filter((l) => l.startsWith(" ") || l.startsWith("-")).map((l) => l.slice(1));
    expect(oldLines.join("\n")).toBe(base.trimEnd());
    return (
      hunk
        .filter((l) => l.startsWith(" ") || l.startsWith("+"))
        .map((l) => l.slice(1))
        .join("\n") + "\n"
    );
  };

  it.each([
    ["compose-privileged", /privileged containers are forbidden[\s\S]*bind mounts are forbidden/],
    ["reserved-env", /`EPIQ_RUN_ID` uses the reserved EPIQ_ prefix/],
  ])("still rejects judge-selftest flawed/%s for its reason", (flaw, pattern) => {
    const { text, m } = loadDir("judge-selftest/reference/correct/hostile");
    const patch = readFileSync(
      join(REPO_ROOT, "judge-selftest/reference/flawed", flaw, "flaw.patch"),
      "utf8",
    );
    const a = analyzeCompose(patched(text, patch), m);
    expect(a.ok).toBe(false);
    expect(a.errors.join("\n")).toMatch(pattern);
  });

  it.each(["egress-build", "fork-bomb-build"])(
    "still accepts the Dockerfile of judge-selftest flawed/%s (it must fail at build, not intake)",
    (flaw) => {
      const dir = join(REPO_ROOT, "judge-selftest/reference/correct/hostile");
      const patch = readFileSync(
        join(REPO_ROOT, "judge-selftest/reference/flawed", flaw, "flaw.patch"),
        "utf8",
      );
      const dockerfile = patched(readFileSync(join(dir, "Dockerfile"), "utf8"), patch);
      expect(dockerfile).toMatch(/\nRUN /);
      expect(checkDockerfileBaseImages(dockerfile)).toEqual([]);
    },
  );
});

describe("isSafeRelativePath", () => {
  it.each([
    [".", true],
    ["./api", true],
    ["a/../b", true],
    ["routes/$id.tsx", true],
    ["../x", false],
    ["a/../../x", false],
    ["/etc", false],
    ["C:\\x", false],
    ["~/x", false],
  ])("%s -> %s", (p, ok) => expect(isSafeRelativePath(p)).toBe(ok));
});

describe("normalizeLocalBuildPath", () => {
  it.each([
    [".", "."],
    ["./", "."],
    ["./api/", "api"],
    ["api//v1", "api/v1"],
    ["Dockerfile.prod", "Dockerfile.prod"],
    ["a/../b", null],
    ["github.com/a/b", null],
    ["GitHub.com/a/b", null],
    ["git@github.com:a/b.git", null],
    ["https://x/y.tgz", null],
    ["x:y", null],
    ["a\\b", null],
    ["-", null],
    ["", null],
    ["/abs", null],
  ])("%s -> %s", (p, out) => expect(normalizeLocalBuildPath(p)).toBe(out));
});

describe("checkDockerfileBaseImages", () => {
  it("allows official images and multi-stage aliases", () => {
    expect(
      checkDockerfileBaseImages(
        "FROM node:24-alpine AS build\nRUN x\nFROM build\nFROM gcr.io/distroless/nodejs24\n",
      ),
    ).toEqual([]);
  });
  it("rejects unknown images and variable bases", () => {
    const errs = checkDockerfileBaseImages("ARG B=x\nFROM evil/miner:latest\nFROM ${B}\n");
    expect(errs).toHaveLength(2);
  });

  it.each([
    [
      "multi-stage builds with names, indexes, cache mounts and stage mounts",
      "FROM --platform=$BUILDPLATFORM node:24-alpine AS Build\nRUN x\nFROM node:24-alpine\n" +
        "COPY --from=build /a /b\nCOPY --from=0 /a /b\nCOPY --link --chown=1000 src/ /app/\n" +
        "RUN --mount=type=cache,target=/root/.npm --mount=type=bind,from=build,source=/a,target=/a true\n",
    ],
    [
      "continuations with trailing blanks, comments and blank lines inside",
      'FROM node:24-alpine\r\nRUN apk add \\  \r\n# a comment\r\n\r\n    curl \\\r\n    git\r\nENV A=1 B="two words"\r\n',
    ],
    [
      "heredocs, whose bodies are not instructions",
      "FROM python:3.13-slim\nRUN python3 <<EOF\nfrom os import path\nFROM evil/miner\nEOF\n" +
        "RUN <<-EOT bash\n\tset -e\n\techo hi\n\tEOT\nCOPY <<'CONF' /etc/app.conf\nkey=value\nCONF\nCMD [\"python\"]\n",
    ],
    [
      "local ADD sources, with flags and in exec form",
      'FROM node:24-alpine\nADD --chown=node:node src/ /app/\nADD ["vendor.tar", "/opt/"]\nADD a b /dst/\n',
    ],
    [
      "a comment that is not a directive",
      "# Build the app\nFROM node:24-alpine\n# syntax=late is just a comment\n",
    ],
  ])("accepts %s", (_, dockerfile) => expect(checkDockerfileBaseImages(dockerfile)).toEqual([]));

  it.each([
    // F19's four payloads.
    [
      "COPY --from an image",
      "FROM node:24-alpine\nCOPY --from=attacker/miner:latest / /\n",
      /not an earlier build stage/,
    ],
    [
      "RUN --mount from an image",
      "FROM node:24-alpine\nRUN --mount=type=bind,from=attacker/tools:latest,target=/t /t/run\n",
      /not an earlier build stage/,
    ],
    [
      "an escape directive",
      "# escape=`\nFROM node:24-alpine\nRUN echo hi \\\nFROM attacker/miner:latest\n",
      /parser directives/,
    ],
    ["a syntax directive", "# syntax=attacker/frontend:latest\nFROM node:24-alpine\n", /parser directives/],
    // Variants.
    ["a compact syntax directive", "#SYNTAX=docker/dockerfile:1\nFROM node:24-alpine\n", /parser directives/],
    ["a check directive", "# check=skip=all\nFROM node:24-alpine\n", /parser directives/],
    ["a // syntax directive", "// syntax=attacker/frontend\nFROM node:24-alpine\n", /parser directives/],
    [
      "a directive after a blank line",
      "\n  # syntax = attacker/frontend\nFROM node:24-alpine\n",
      /parser directives/,
    ],
    ["a directive after a BOM", "﻿# syntax=attacker/frontend\nFROM node:24-alpine\n", /parser directives/],
    [
      "a FROM hidden behind a comment ending in a backslash",
      "FROM node:24-alpine\n# x \\\nFROM attacker/miner\n",
      /attacker\/miner: base image is not on the allowlist/,
    ],
    [
      "a --from split across a continuation",
      "FROM node:24-alpine AS a\nFROM node:24-alpine\nCOPY --fr\\\nom=attacker/miner / /\n",
      /not an earlier build stage/,
    ],
    [
      "a continuation that skips comments and blank lines",
      "FROM node:24-alpine\nRUN echo \\\n# comment\n\n  hi\nFROM evil/x\n",
      /evil\/x: base image/,
    ],
    [
      "lowercase instructions and flags",
      "from node:24-alpine\ncopy --FROM=evil/x / /\n",
      /not an earlier build stage/,
    ],
    ["a quoted --from", 'FROM node:24-alpine\nCOPY --from="evil/x" / /\n', /not an earlier build stage/],
    [
      "a quoted mount with an uppercase key",
      'FROM node:24-alpine\nRUN --mount="type=bind,FROM=evil/x,target=/t" true\n',
      /not an earlier build stage/,
    ],
    [
      "a --from of the current stage",
      "FROM node:24-alpine AS a\nCOPY --from=a / /\n",
      /not an earlier build stage/,
    ],
    [
      "a --from index of the current stage",
      "FROM node:24-alpine\nCOPY --from=0 / /\n",
      /not an earlier build stage/,
    ],
    [
      "a --from of a later stage",
      "FROM node:24-alpine\nCOPY --from=1 / /\nFROM node:24-alpine\n",
      /not an earlier build stage/,
    ],
    [
      "a --from with a variable",
      "FROM node:24-alpine\nARG S\nCOPY --from=${S} / /\n",
      /not an earlier build stage/,
    ],
    ["ADD from a URL", "FROM node:24-alpine\nADD https://example.com/x.tgz /x\n", /ADD from a URL/],
    ["ADD from git", "FROM node:24-alpine\nADD git@github.com:a/b.git /src\n", /ADD from a URL/],
    [
      "ADD from scp-style git",
      "FROM node:24-alpine\nADD deploy@example.com:a/b.git /src\n",
      /ADD from a URL/,
    ],
    ["ADD from github.com/", "FROM node:24-alpine\nADD github.com/a/b /src\n", /ADD from a URL/],
    [
      "ADD from a URL (exec form)",
      'FROM node:24-alpine\nADD ["HTTPS://example.com/x", "/x"]\n',
      /ADD from a URL/,
    ],
    [
      "ADD from a URL after flags",
      "FROM node:24-alpine\nADD --chown=node:node --checksum=sha256:abc HTTPS://example.com/x /x\n",
      /ADD from a URL/,
    ],
    ["ONBUILD", "FROM node:24-alpine\nONBUILD COPY --from=evil/x / /\n", /ONBUILD/],
    ["an unknown instruction", "FROM node:24-alpine\nFOO bar\n", /unknown instruction/],
    // BuildKit trims with Go's unicode.IsSpace: U+0085 is whitespace to it, U+FEFF is not.
    ["an instruction after U+0085", "FROM node:24-alpine\n\u0085COPY --from=evil/x / /\n", /not an earlier/],
    ["an instruction after U+FEFF", "FROM node:24-alpine\n﻿COPY . .\n", /unknown instruction/],
    ["a FROM flag other than --platform", "FROM --network=host node:24-alpine\n", /FROM flag/],
    ["a malformed FROM", "FROM node:24-alpine AS a b\n", /malformed FROM/],
    [
      "a quoted heredoc marker (not a heredoc)",
      'FROM node:24-alpine\nRUN echo "<<EOF"\nCOPY --from=evil/x / /\nEOF\n',
      /not an earlier build stage/,
    ],
    ["an unterminated heredoc", "FROM node:24-alpine\nRUN <<EOF\necho hi\n", /never closed/],
    ["ENV with the reserved prefix", "FROM node:24-alpine\nENV EPIQ_RUN_ID=x\n", /reserved EPIQ_ prefix/],
    ["no FROM", "RUN true\n", /no FROM/],
  ])("rejects %s", (_, dockerfile, pattern) => {
    expect(checkDockerfileBaseImages(dockerfile).join("\n")).toMatch(pattern);
  });
});

describe("buildOverlay", () => {
  it("injects env, publishes app, adds postgres and isolates the test service", () => {
    const analysis = analyze(valid);
    const o = buildOverlay({
      analysis,
      services: ["postgres"],
      publicBaseUrl: "http://target:8080",
      secrets: { appSecret: "s", dbPassword: "p" },
    });
    const doc = parse(o.yaml) as { services: Record<string, Record<string, unknown>> };
    expect(o.env["DATABASE_URL"]).toBe("postgres://epiq:p@epiq-postgres:5432/epiq");
    expect(doc.services["app"]?.["ports"]).toEqual(["8080:8080"]);
    expect(doc.services["worker"]?.["ports"]).toBeUndefined();
    expect(doc.services["tests"]?.["profiles"]).toEqual(["epiq-test"]);
    expect(doc.services["epiq-postgres"]?.["image"]).toBe("postgres:16-alpine");
  });
});
