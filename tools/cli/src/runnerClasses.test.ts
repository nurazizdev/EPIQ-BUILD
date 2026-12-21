import { describe, expect, it } from "vitest";
import { RUNNER_CLASSES } from "@epiq/contracts";
import { DockerDevRunner, E2B_RUNNER_CLASS } from "@epiq/runner";

describe("RUNNER_CLASSES", () => {
  it("names every runner the CLI can build (a renamed class would skip references everywhere)", () => {
    // Constructing the dev runner spawns nothing.
    const dev = new DockerDevRunner({ testerDockerfile: "unused", dockerCmd: ["docker"] });
    expect([...RUNNER_CLASSES].sort()).toEqual([dev.runnerClass, E2B_RUNNER_CLASS].sort());
  });
});
