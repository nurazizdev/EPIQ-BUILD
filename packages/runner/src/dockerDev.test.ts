/**
 * DockerDevRunner without Docker: the Docker CLI is replaced by a small node script that logs its argv
 * and fails on request.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Parser } from "tar";
import { afterAll, describe, expect, it } from "vitest";
import type { ExecResult } from "@epiq/contracts";
import { DockerDevRunner, boundInSandbox, markInSandboxTimeout, tarSource } from "./dockerDev.ts";

const work = mkdtempSync(join(tmpdir(), "epiq-dockerdev-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

// argv: <log file> <comma-separated docker verbs that fail> <docker args...>
const FAKE_DOCKER = join(work, "fake-docker.mjs");
writeFileSync(
  FAKE_DOCKER,
  `import { appendFileSync } from "node:fs";
const [log, failing, ...args] = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + "\\n");
const verb = args[0] === "network" ? "network " + args[1] : args[0];
if (failing.split(",").includes(verb)) { process.stderr.write("simulated failure of " + verb); process.exit(1); }
if (failing.split(",").includes("exit137") && verb === "exec") process.exit(137);
`,
);

class TestRunner extends DockerDevRunner {
  override ensureInfra(): Promise<void> {
    return Promise.resolve();
  }
}

function fakeRunner(failing: string[] = []): { runner: TestRunner; calls: () => string[][] } {
  const log = join(work, `calls-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(log, "");
  const runner = new TestRunner({
    testerDockerfile: "unused",
    dockerCmd: [process.execPath, FAKE_DOCKER, log, failing.join(",") || "-"],
  });
  const calls = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
  return { runner, calls };
}

describe("createTarget rolls back what it created", () => {
  for (const failing of ["run", "network connect"]) {
    it(`removes the container and the run network when \`${failing}\` fails`, async () => {
      const { runner, calls } = fakeRunner([failing]);
      await expect(runner.createTarget({ runId: "r1", vcpu: 2, memoryGib: 4 })).rejects.toThrow(
        /simulated failure/,
      );
      expect(calls()).toContainEqual(["rm", "-f", "-v", "epiq-target-r1"]);
      expect(calls()).toContainEqual(["network", "rm", "epiq-run-r1"]);
    });
  }
});

describe("destroy", () => {
  it("reports a container that could not be removed", async () => {
    const { runner } = fakeRunner();
    const target = await runner.createTarget({ runId: "r2", vcpu: 2, memoryGib: 4 });
    const failing = fakeRunner(["rm"]);
    // Same sandbox, now talking to a daemon that refuses to remove it.
    Object.assign(target, { runner: failing.runner });
    await expect(target.destroy()).rejects.toThrow(/could not remove epiq-target-r2/);
  });

  it("removes the run network and anything else labelled with the run", async () => {
    const { runner, calls } = fakeRunner();
    const target = await runner.createTarget({ runId: "r3", vcpu: 2, memoryGib: 4 });
    await target.destroy();
    expect(calls()).toContainEqual(["ps", "-aq", "--filter", "label=epiq.run=r3"]);
    expect(calls()).toContainEqual(["network", "rm", "epiq-run-r3"]);
  });
});

describe("timeouts", () => {
  it("every Docker CLI call has a timeout, even when the caller sets none", async () => {
    const runner = new TestRunner({
      testerDockerfile: "unused",
      dockerCmd: [process.execPath, "-e", "setInterval(() => {}, 1e9)"],
      defaultTimeoutMs: 300,
    });
    const r = await runner.dockerRun(["rm", "-f", "x"]);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(124);
  });

  it("bounds sandbox commands inside the sandbox, with the local client as a backstop", async () => {
    expect(boundInSandbox(["sleep", "30"], 2_500)).toEqual({
      argv: ["timeout", "-s", "KILL", "3", "sleep", "30"],
      seconds: 3,
      clientTimeoutMs: 13_000,
    });
    const { runner, calls } = fakeRunner();
    const target = await runner.createTarget({ runId: "r4", vcpu: 2, memoryGib: 4 });
    await target.exec(["sleep", "1"], { timeoutMs: 5_000 });
    await target.exec(["true"]);
    const execs = calls().filter((c) => c[0] === "exec");
    expect(execs).toContainEqual(["exec", "epiq-target-r4", "timeout", "-s", "KILL", "5", "sleep", "1"]);
    expect(execs).toContainEqual(["exec", "epiq-target-r4", "timeout", "-s", "KILL", "120", "true"]);
  });

  it("reports a command killed by its in-sandbox timeout as timed out", () => {
    const r: ExecResult = { exitCode: 137, stdout: "", stderr: "", timedOut: false, durationMs: 5_100 };
    expect(markInSandboxTimeout(r, 5)).toMatchObject({ exitCode: 124, timedOut: true });
    // Killed early (OOM, a crash): not a timeout.
    expect(markInSandboxTimeout({ ...r, durationMs: 200 }, 5)).toEqual({ ...r, durationMs: 200 });
    expect(markInSandboxTimeout({ ...r, exitCode: 1 }, 5).timedOut).toBe(false);
  });

  it("passes the in-sandbox timeout result through exec", async () => {
    const { runner } = fakeRunner();
    const target = await runner.createTarget({ runId: "r5", vcpu: 2, memoryGib: 4 });
    Object.assign(target, { runner: fakeRunner(["exit137"]).runner });
    const r = await target.exec(["sleep", "9"], { timeoutMs: 500 });
    expect(r).toMatchObject({ exitCode: 124, timedOut: true });
  });

  it("after a timed-out tester command, kills what it left behind there (never in the target)", async () => {
    const { runner, calls } = fakeRunner(["exit137"]);
    const tester = await runner.createTester({
      runId: "r6",
      target: await fakeRunner().runner.createTarget({ runId: "r6", vcpu: 2, memoryGib: 4 }),
    });
    expect(await tester.exec(["node", "harness.ts"], { timeoutMs: 500 })).toMatchObject({ timedOut: true });
    expect(calls()).toContainEqual(["exec", "epiq-tester-r6", "kill", "-9", "-1"]);

    // (Created on a healthy fake: the exit137 one would fail the inner-daemon probe.)
    const target = await fakeRunner().runner.createTarget({ runId: "r7", vcpu: 2, memoryGib: 4 });
    Object.assign(target, { runner });
    const before = calls().length;
    expect(await target.exec(["sleep", "9"], { timeoutMs: 500 })).toMatchObject({ timedOut: true });
    expect(
      calls()
        .slice(before)
        .some((c) => c.includes("kill")),
    ).toBe(false);
  });
});

describe("tarSource", () => {
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });

  it.skipIf(git.status !== 0)("keeps exec bits from git's index (Windows has none on disk)", async () => {
    const repo = join(work, "repo");
    mkdirSync(join(repo, "bin"), { recursive: true });
    writeFileSync(join(repo, "bin", "start.sh"), "#!/bin/sh\necho hi\n");
    writeFileSync(join(repo, "README"), "x\n");
    const g = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    expect(g("init", "-q").status).toBe(0);
    expect(g("add", ".").status).toBe(0);
    expect(g("update-index", "--chmod=+x", "bin/start.sh").status).toBe(0);

    const modes = new Map<string, number>();
    const parser = new Parser({
      onReadEntry: (e) => {
        modes.set(e.path.replace(/^\.\//, ""), (e.mode ?? 0) & 0o777);
        e.resume();
      },
    });
    const chunks: Buffer[] = [];
    for await (const c of tarSource(repo, { gitModes: true, ignore: (p) => p.startsWith(".git") }))
      chunks.push(c as Buffer);
    parser.end(Buffer.concat(chunks));
    expect(modes.get("bin/start.sh")).toBe(0o755);
    expect((modes.get("README") ?? 0) & 0o111).toBe(0);
    expect([...modes.keys()].some((p) => p.startsWith(".git"))).toBe(false);
  });
});
