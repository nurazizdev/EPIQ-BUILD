/**
 * judge() end to end against a scripted fake runner: gates, control actions, restore and cleanup.
 * No Docker; every sandbox command is matched by its argv and answered from a script.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ProblemConfig,
  type CheckMeta,
  type ExecOptions,
  type ExecResult,
  type Runner,
  type Sandbox,
  type TargetSandbox,
} from "@epiq/contracts";
import { judge, type JudgeOutcome } from "./pipeline.ts";
import type { HostClock } from "./hostSuspend.ts";

type Reply = Partial<ExecResult> | undefined;
type Script = (cmd: readonly string[], opts: ExecOptions) => Reply | Promise<Reply>;

const ok = (stdout = ""): Reply => ({ exitCode: 0, stdout });
const fail = (stderr = "boom", exitCode = 1): Reply => ({ exitCode, stderr });

class FakeBox implements Sandbox {
  readonly id: string;
  readonly calls: string[][] = [];
  readonly files = new Map<string, string>();
  destroyed = 0;
  script: Script;
  failUpload?: (remoteDir: string) => boolean;
  failDestroy = false;
  lastOpts?: ExecOptions;

  constructor(id: string, script: Script) {
    this.id = id;
    this.script = script;
  }

  async exec(cmd: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    this.calls.push([...cmd]);
    this.lastOpts = opts;
    const r = await this.script(cmd, opts);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...r };
  }

  async uploadDir(_localDir: string, remoteDir: string): Promise<void> {
    if (this.failUpload?.(remoteDir)) throw new Error(`upload to ${remoteDir} failed`);
  }

  async writeFile(remotePath: string, content: string): Promise<void> {
    this.files.set(remotePath, content);
  }

  async readFile(remotePath: string): Promise<string | null> {
    return this.files.get(remotePath) ?? null;
  }

  async destroy(): Promise<void> {
    this.destroyed += 1;
    if (this.failDestroy) throw new Error("rm -f failed");
  }
}

class FakeTarget extends FakeBox implements TargetSandbox {
  readonly appUrl = "http://target:8080";
  readonly appHeaders = {};
  async lockNetwork(): Promise<void> {}
}

/** The arguments after the compose file flags, or null for a non-compose command. */
function composeArgs(cmd: readonly string[]): string[] | null {
  if (cmd[0] !== "docker" || cmd[1] !== "compose") return null;
  const i = cmd.indexOf("/work/epiq.overlay.yaml");
  return i < 0 ? null : cmd.slice(i + 1);
}

const isDbUp = (a: string[]) => a[0] === "up" && a.includes("epiq-postgres");
const isAppUp = (a: string[]) => a[0] === "up" && !a.includes("epiq-postgres");
const isExecDb = (a: string[], tool: string) =>
  a[0] === "exec" && a.includes("epiq-postgres") && a.includes(tool);

function meta(id: string, stage: CheckMeta["stage"], steps: CheckMeta["steps"]): CheckMeta {
  return {
    id,
    stage,
    group: stage === "functional" ? "F1" : stage,
    title: id,
    publicMessage: id,
    blocking: true,
    origin: "base",
    pretest: false,
    steps,
    ...(stage === "security" ? { severity: "critical" as const, cwe: "CWE-256" } : {}),
  };
}

const FUNCTIONAL = meta("F.basic.works", "functional", [{ run: "run" }]);
const DURABILITY = meta("R.durability.kill", "reliability", [
  { run: "setup" },
  { action: "kill_app" },
  { action: "restart_app" },
  { run: "verify" },
]);
const DUMP = meta("S.storage.plaintext", "security", [
  { run: "setup" },
  { action: "dump_db" },
  { run: "verify" },
]);
const DB_PAUSE = meta("R.fault.db-pause", "reliability", [
  { run: "setup" },
  { action: "pause_db" },
  { run: "during" },
  { action: "unpause_db" },
  { run: "recovery" },
]);

function arg(cmd: readonly string[], flag: string): string {
  const i = cmd.indexOf(flag);
  return i < 0 ? "" : (cmd[i + 1] ?? "");
}

interface Setup {
  compose?: string;
  metas?: CheckMeta[];
  /** Answers target commands; return undefined to fall back to success. */
  target?: (cmd: readonly string[], compose: string[] | null) => Reply | Promise<Reply>;
  /** Answers `harness health`; default healthy. */
  health?: (n: number) => Reply;
  /** A phase's outcome. Final phases default to PASS; other phases end the check only if this answers. */
  outcome?: (id: string, phase: string) => "PASS" | "FAIL" | undefined;
  services?: ("postgres" | never)[];
  bootSeconds?: number;
  /** The clocks behind the run deadline and host suspension detection. */
  clock?: HostClock;
}

interface Harness {
  run: () => Promise<JudgeOutcome>;
  target: FakeTarget;
  tester: FakeBox;
  composeCalls: () => string[][];
  logs: string[];
}

function setup(s: Setup = {}): Harness {
  const metas = s.metas ?? [FUNCTIONAL];
  let healthCalls = 0;
  const target = new FakeTarget("target-1", (cmd) => s.target?.(cmd, composeArgs(cmd)) ?? ok());
  const tester: FakeBox = new FakeBox("tester-1", (cmd) => {
    const sub = cmd[3];
    if (sub === "health") return s.health?.(healthCalls++) ?? ok(JSON.stringify({ ok: true }));
    if (sub === "list") return ok(JSON.stringify(metas));
    if (sub === "run") {
      const ids = arg(cmd, "--ids").split(",");
      const phase = arg(cmd, "--phase");
      const final = arg(cmd, "--final") === "1";
      const results = ids.flatMap((id) => {
        const outcome = s.outcome?.(id, phase) ?? (final ? "PASS" : undefined);
        return outcome ? [{ id, outcome, positiveControl: "PASS", durationMs: 1 }] : [];
      });
      // The harness appends one JSON line per finished check; the pipeline reads it back with `cat`.
      tester.files.set(arg(cmd, "--out"), results.map((r) => `${JSON.stringify(r)}\n`).join(""));
      return ok();
    }
    if (cmd[0] === "cat") {
      const text = tester.files.get(cmd[1] ?? "");
      return text === undefined ? fail(`cat: ${cmd[1]}: No such file or directory`) : ok(text);
    }
    return ok();
  });
  const runner: Runner = {
    runnerClass: "fake",
    createTarget: async () => target,
    createTester: async () => tester,
  };
  const compose = s.compose ?? "services:\n  app:\n    build: .\n";
  const problem = ProblemConfig.parse({
    schema: "epiq/problem@1",
    id: "p",
    title: { en: "P" },
    difficulty: "easy",
    kind: "api",
    services: s.services ?? ["postgres"],
    limits: { boot_seconds: s.bootSeconds ?? 90 },
    subtasks: [{ id: "F1", points: 10 }],
  });
  const logs: string[] = [];
  return {
    target,
    tester,
    logs,
    composeCalls: () => target.calls.map(composeArgs).filter((a): a is string[] => a !== null),
    run: () =>
      judge({
        runner,
        mode: "FULL",
        problem,
        problemVersion: "v1",
        submission: {
          dir: "/nonexistent",
          listFiles: async () => ({
            entries: [
              { path: "compose.yaml", type: "file", size: compose.length },
              { path: "Dockerfile", type: "file", size: 20 },
            ],
            truncated: false,
          }),
          readFile: async (rel) =>
            rel === "compose.yaml" ? compose : rel === "Dockerfile" ? "FROM node:24-alpine\n" : null,
        },
        testsDir: "/tests",
        sdkDir: "/sdk",
        runId: "r1",
        log: (l) => logs.push(l),
        ...(s.clock ? { clock: s.clock } : {}),
      }),
  };
}

const outcomeOf = (o: JudgeOutcome, id: string) => o.report.checks.find((c) => c.id === id);

describe("build gate", () => {
  it("a failed build stays BUILD_FAILED even when the concurrent postgres pull also failed", async () => {
    const h = setup({
      target: (cmd, a) => {
        if (cmd[1] === "pull") return fail("fork: resource temporarily unavailable");
        if (a?.[0] === "build") return fail("RUN step failed");
      },
    });
    const o = await h.run();
    expect(o.report.verdict).toBe("BUILD_FAILED");
  });

  it("names a build client that crashed with a Go goroutine dump (the build used up the PIDs)", async () => {
    // The tail of a real dump from judge-selftest's fork-bomb-build: the "fatal error" line is long gone.
    const dump = [
      "\tos/exec/exec.go:613 +0x34 fp=0x3f4e28f67f60 sp=0x3f4e28f67f00 pc=0x5bf114",
      "goroutine 50 gp=0x3f4e28b50b40 m=nil [select]:",
      "runtime.gopark(0x3f4e28bf5ec0?, 0x3?, 0x0?, 0x20?, 0x3f4e28e9eee2?)",
      "\truntime/proc.go:474 +0xca fp=0x3f4e28e9ed58 sp=0x3f4e28e9ed38 pc=0x48c7ea",
    ].join("\n");
    const h = setup({ target: (_cmd, a) => (a?.[0] === "build" ? fail(dump, 2) : undefined) });
    const o = await h.run();
    expect(o.report.verdict).toBe("BUILD_FAILED");
    expect(o.report.verdictDetail.join(" ")).toMatch(/the build client crashed/);
    // An ordinary build failure keeps the plain message.
    const plain = setup({ target: (_cmd, a) => (a?.[0] === "build" ? fail("npm ERR! 404") : undefined) });
    expect((await plain.run()).report.verdictDetail.join(" ")).not.toMatch(/crashed/);
  });

  it("a failed pull after a successful build is a judge error", async () => {
    const h = setup({ target: (cmd) => (cmd[1] === "pull" ? fail("registry unreachable") : undefined) });
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(o.report.verdictDetail.join(" ")).toMatch(/could not pull/);
  });
});

describe("sandbox cleanup", () => {
  it("destroys the tester when its setup fails after it was created", async () => {
    const h = setup();
    h.tester.failUpload = (dir) => dir === "/work/tests";
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(o.report.verdictDetail.join(" ")).toMatch(/tester setup failed/);
    expect(h.tester.destroyed).toBe(1);
    expect(h.target.destroyed).toBe(1);
  });

  it("reports sandboxes that could not be destroyed", async () => {
    const h = setup();
    h.target.failDestroy = true;
    const o = await h.run();
    expect(o.report.verdict).toBe("ACCEPTED");
    expect(o.debug.cleanupError).toMatch(/target target-1: rm -f failed/);
    expect(h.tester.destroyed).toBe(1);
  });
});

const TWO_SERVICES = "services:\n  app:\n    build: .\n  ledger:\n    build: .\n";
const KILL_ONLY = meta("R.durability.kill", "reliability", [
  { run: "setup" },
  { action: "kill_app" },
  { run: "verify" },
]);

describe("crash and restart act on every runtime service", () => {
  it("kill_app, restart_app and restore cover app and ledger, never the judge's postgres", async () => {
    const h = setup({ compose: TWO_SERVICES, metas: [DURABILITY] });
    const o = await h.run();
    expect(o.report.verdict).toBe("ACCEPTED");
    const calls = h.composeCalls();
    expect(calls).toContainEqual(["kill", "-s", "SIGKILL", "app", "ledger"]);
    expect(calls).toContainEqual(["start", "app", "ledger"]);
  });

  it("restore restarts every runtime service when a check ends right after the kill", async () => {
    const h = setup({ compose: TWO_SERVICES, metas: [KILL_ONLY] });
    await h.run();
    expect(h.composeCalls()).toContainEqual(["start", "app", "ledger"]);
  });

  it("a kill that fails only because nothing is running is not a judge error", async () => {
    const h = setup({
      metas: [DURABILITY],
      target: (_cmd, a) => {
        if (a?.[0] === "kill") return fail("no such container");
        if (a?.[0] === "ps") return ok("");
        return undefined;
      },
    });
    expect((await h.run()).report.verdict).toBe("ACCEPTED");
  });
});

describe("health probe: unhealthy app vs. probe failure", () => {
  it("a probe that cannot run at boot is JUDGE_ERROR, not BOOT_FAILED", async () => {
    const h = setup({ health: () => fail("harness error: cannot import") });
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(o.report.verdictDetail.join(" ")).toMatch(/health probe failed/);
  });

  it("a timed-out or garbled probe is JUDGE_ERROR", async () => {
    for (const reply of [{ exitCode: 124, timedOut: true }, ok("not json"), ok("{}")]) {
      const h = setup({ health: () => reply });
      expect((await h.run()).report.verdict).toBe("JUDGE_ERROR");
    }
  });

  it("an app that never answers 200 is still BOOT_FAILED", async () => {
    const h = setup({ health: () => ok(JSON.stringify({ ok: false, last: "ECONNREFUSED" })) });
    expect((await h.run()).report.verdict).toBe("BOOT_FAILED");
  });

  it("a probe failure during restart_app is JUDGE_ERROR, not RELIABILITY_FAILURE", async () => {
    const h = setup({ metas: [DURABILITY], health: (n) => (n === 0 ? undefined : fail("exec failed")) });
    expect((await h.run()).report.verdict).toBe("JUDGE_ERROR");
  });

  it("an app that stays down after restart_app is RELIABILITY_FAILURE, and restore does not escalate", async () => {
    const h = setup({
      metas: [DURABILITY, FUNCTIONAL],
      health: (n) => (n === 0 ? undefined : ok(JSON.stringify({ ok: false, last: "status 503" }))),
    });
    const o = await h.run();
    expect(o.report.verdict).toBe("RELIABILITY_FAILURE");
    expect(outcomeOf(o, DURABILITY.id)?.outcome).toBe("FAIL");
    // Boot and restart_app probe /health; restore does not start the services again and wait a second
    // boot budget for the same answer.
    expect(h.tester.calls.filter((c) => c[3] === "health")).toHaveLength(2);
    expect(h.composeCalls().filter((a) => a[0] === "start")).toHaveLength(1);
  });
});

describe("restore", () => {
  const failDuring = (_id: string, phase: string) => (phase === "during" ? "FAIL" : undefined);

  it("unpauses even when the pause itself timed out (it may still have taken effect)", async () => {
    const h = setup({
      metas: [DB_PAUSE],
      target: (_cmd, a) => (a?.[0] === "pause" ? { exitCode: 124, timedOut: true } : undefined),
    });
    const o = await h.run();
    expect(outcomeOf(o, DB_PAUSE.id)?.outcome).toBe("ERROR");
    expect(h.composeCalls()).toContainEqual(["unpause", "epiq-postgres"]);
  });

  it("a database the judge cannot unpause is a judge error", async () => {
    const h = setup({
      metas: [DB_PAUSE, FUNCTIONAL],
      outcome: failDuring,
      target: (_cmd, a) => {
        if (a?.[0] === "unpause") return fail("daemon hiccup");
        if (a?.[0] === "ps") return ok("abc123\n");
        return undefined;
      },
    });
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(o.report.verdictDetail.join(" ")).toMatch(/could not unpause/);
  });

  it("an unpause that fails because nothing is paused is fine", async () => {
    const h = setup({
      metas: [DB_PAUSE],
      outcome: failDuring,
      target: (_cmd, a) => {
        if (a?.[0] === "unpause") return fail("container is not paused");
        if (a?.[0] === "ps") return ok("");
        return undefined;
      },
    });
    expect((await h.run()).report.verdict).toBe("RELIABILITY_FAILURE");
  });

  it("app services the judge cannot start again are a judge error", async () => {
    const h = setup({
      metas: [KILL_ONLY],
      target: (_cmd, a) => (a?.[0] === "start" ? fail("daemon hiccup") : undefined),
    });
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(o.report.verdictDetail.join(" ")).toMatch(/could not restart/);
  });
});

describe("the judge's database", () => {
  it("creates the app's unprivileged role after postgres is healthy and before the app starts", async () => {
    const h = setup();
    expect((await h.run()).report.verdict).toBe("ACCEPTED");
    const calls = h.composeCalls();
    const dbUp = calls.findIndex(isDbUp);
    const role = calls.findIndex((a) => isExecDb(a, "psql"));
    const appUp = calls.findIndex(isAppUp);
    expect(dbUp).toBeGreaterThanOrEqual(0);
    expect(role).toBeGreaterThan(dbUp);
    expect(appUp).toBeGreaterThan(role);
    expect(calls[role]?.join(" ")).toMatch(/-U postgres .*CREATE ROLE epiq LOGIN .*NOSUPERUSER/);
  });

  it("a role that cannot be created is a judge error", async () => {
    const h = setup({ target: (_cmd, a) => (a && isExecDb(a, "psql") ? fail("psql: error") : undefined) });
    const o = await h.run();
    expect(o.report.verdict).toBe("JUDGE_ERROR");
    expect(h.composeCalls().some(isAppUp)).toBe(false);
  });

  it("dumps as the superuser, bounded inside the container, with a large capture limit", async () => {
    let maxOutput: number | undefined;
    const h = setup({
      metas: [DUMP],
      target: (cmd, a) => {
        if (a && isExecDb(a, "pg_dump")) {
          maxOutput = h.target.lastOpts?.maxOutput;
          return ok("COPY public.users ...\n");
        }
        return undefined;
      },
    });
    expect((await h.run()).report.verdict).toBe("ACCEPTED");
    const dump = h.composeCalls().find((a) => isExecDb(a, "pg_dump")) ?? [];
    expect(dump.join(" ")).toMatch(/timeout -s KILL \d+ pg_dump -U postgres .*--lock-wait-timeout=\d+ epiq$/);
    expect(maxOutput).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(h.tester.files.get(`/work/state/${DUMP.id}/db_dump.sql`)).toBe("COPY public.users ...\n");
  });

  const dumpReplies: [string, Reply][] = [
    ["oversized", { exitCode: 0, stdout: "x", truncated: true }],
    [
      "blocked by a lock",
      fail("pg_dump: error: query failed: ERROR:  canceling statement due to lock timeout"),
    ],
    ["killed by its in-container timeout", { exitCode: 137 }],
  ];
  for (const [what, reply] of dumpReplies) {
    it(`a dump that is ${what} is INCONCLUSIVE, never a judge error`, async () => {
      const h = setup({
        metas: [DUMP],
        target: (_cmd, a) => (a && isExecDb(a, "pg_dump") ? reply : undefined),
      });
      const o = await h.run();
      const c = outcomeOf(o, DUMP.id);
      expect(c?.outcome).toBe("INCONCLUSIVE");
      expect(c?.message).toMatch(/^database could not be inspected: /);
      expect(o.report.verdict).toBe("WRONG_BEHAVIOR");
    });
  }

  it("a compose exec that outlives pg_dump's own in-container kill is a judge error", async () => {
    const h = setup({
      metas: [DUMP],
      target: (_cmd, a) => (a && isExecDb(a, "pg_dump") ? { exitCode: 124, timedOut: true } : undefined),
    });
    const o = await h.run();
    expect(outcomeOf(o, DUMP.id)?.outcome).toBe("ERROR");
  });

  it("a failed dump on a target that no longer responds is a judge error", async () => {
    let dumped = false;
    const h = setup({
      metas: [DUMP],
      target: (cmd, a) => {
        if (a && isExecDb(a, "pg_dump")) {
          dumped = true;
          return fail("Cannot connect to the Docker daemon");
        }
        if (dumped && cmd[0] === "true") return fail("Cannot connect to the Docker daemon");
        return undefined;
      },
    });
    const o = await h.run();
    expect(outcomeOf(o, DUMP.id)?.outcome).toBe("ERROR");
    expect(o.report.verdict).toBe("JUDGE_ERROR");
  });

  it("postgres start-up does not count against the app's boot budget", async () => {
    let skew = 0;
    const realNow = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      const h = setup({
        bootSeconds: 90,
        // The skew is only on the clock the boot gate reads; the suspension detector must not see a host sleep.
        clock: { wall: realNow, mono: () => performance.now() },
        target: (_cmd, a) => {
          if (a && isDbUp(a)) skew += 60_000; // initdb + healthcheck took a minute
          return undefined;
        },
      });
      const o = await h.run();
      expect(o.report.verdict).toBe("ACCEPTED");
      const probe = h.tester.calls.find((c) => c[3] === "health") ?? [];
      expect(Number(arg(probe, "--timeout"))).toBeGreaterThanOrEqual(89);
      const boot = o.report.gates.find((g) => g.gate === "boot");
      expect(boot?.durationMs).toBeLessThan(60_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("compose configuration", () => {
  it("every compose call uses the judge's empty env file, never the submission's .env", async () => {
    const h = setup({ metas: [DURABILITY, DUMP, DB_PAUSE] });
    await h.run();
    const composeCmds = h.target.calls.filter((c) => c[0] === "docker" && c[1] === "compose");
    expect(composeCmds.length).toBeGreaterThan(5);
    const envFile = arg(composeCmds[0] ?? [], "--env-file");
    expect(envFile).toMatch(/^\/work\/epiq/);
    for (const c of composeCmds) expect(arg(c, "--env-file")).toBe(envFile);
    const content = h.target.files.get(envFile);
    expect(content).toBeDefined();
    expect(content?.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"))).toEqual([]);
  });
});
