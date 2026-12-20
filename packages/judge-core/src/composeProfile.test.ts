import { describe, expect, it } from "vitest";
import { analyzeCompose, checkDockerfileBaseImages, isSafeRelativePath } from "./composeProfile.ts";
import { buildOverlay } from "./overlay.ts";
import { parse } from "yaml";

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

describe("analyzeCompose", () => {
  it("accepts a valid profile and classifies services", () => {
    const a = analyzeCompose(valid);
    expect(a.errors).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.runtimeServices).toEqual(["app", "worker"]);
    expect(a.testService).toBe("tests");
    expect(a.builds["worker"]).toEqual({ context: "./worker", dockerfile: "Dockerfile.prod" });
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
    it(`rejects ${name}`, () => {
      const a = analyzeCompose(text);
      expect(a.ok).toBe(false);
      expect(a.errors.join("\n")).toMatch(pattern);
    });
  }
});

describe("isSafeRelativePath", () => {
  it.each([
    [".", true],
    ["./api", true],
    ["a/../b", true],
    ["../x", false],
    ["a/../../x", false],
    ["/etc", false],
    ["C:\\x", false],
    ["~/x", false],
  ])("%s -> %s", (p, ok) => expect(isSafeRelativePath(p)).toBe(ok));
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
});

describe("buildOverlay", () => {
  it("injects env, publishes app, adds postgres and isolates the test service", () => {
    const analysis = analyzeCompose(valid);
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
