/**
 * The harness is a script (it parses argv and exits on import), so these tests spawn it like the judge
 * does, against fixture checks in a temp directory. No network: the checks never call the app.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HARNESS = fileURLToPath(new URL("./harness.ts", import.meta.url));

const meta = (id: string, stage: string) =>
  JSON.stringify({
    id,
    stage,
    group: "g",
    title: id,
    publicMessage: id,
    blocking: true,
    ...(stage === "security" ? { severity: "high", cwe: "CWE-1" } : {}),
  });

const FIXTURES: Record<string, string> = {
  "fast.check.ts": `export default { meta: ${meta("F.x.fast", "functional")},
    phases: { async run(ctx) { return ctx.fail("wrong answer"); } } };`,
  "fast2.check.ts": `export default { meta: ${meta("F.x.fast2", "functional")},
    phases: { async run(ctx) { return ctx.fail("wrong again"); } } };`,
  // Never finishes, and leaves a timer behind that would keep a process without process.exit alive.
  "hang.check.ts": `export default { meta: ${meta("F.x.hang", "functional")},
    phases: { async run(ctx) { setInterval(() => {}, 1000); await new Promise(() => {}); } } };`,
  "sechang.check.ts": `export default { meta: ${meta("S.x.hang", "security")},
    phases: { async run(ctx) { await new Promise(() => {}); } } };`,
  "huge.check.ts": `export default { meta: ${meta("F.x.huge", "functional")},
    phases: { async run(ctx) {
      return ctx.fail("deposit 0.29 was recorded as " + "9".repeat(9_000_000), { blob: "y".repeat(200_000) });
    } } };`,
  "metrics.check.ts": `export default { meta: ${meta("P.x.metrics", "performance")},
    phases: { async run(ctx) {
      return { outcome: "PASS", metrics: { p95Ms: 12, bad: Number.NaN, inf: Infinity, s: "x" } };
    } } };`,
  "cyclic.check.ts": `export default { meta: ${meta("F.x.cyclic", "functional")},
    phases: { async run(ctx) { const a = {}; a.self = a; return ctx.fail("cyclic evidence", a); } } };`,
};

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "epiq-harness-"));
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:9", seed: 1 }));
  for (const [name, src] of Object.entries(FIXTURES)) writeFileSync(join(dir, "tests", name), src);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Line {
  id: string;
  outcome: string;
  positiveControl: string;
  message?: string;
  evidence?: unknown;
  metrics?: Record<string, number>;
  durationMs: number;
}

let outNo = 0;

function startHarness(ids: string[], extra: string[] = []) {
  const out = join(dir, `out-${outNo++}.jsonl`);
  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      HARNESS,
      "run",
      "--tests",
      join(dir, "tests"),
      "--config",
      join(dir, "config.json"),
      "--state-dir",
      join(dir, "state"),
      "--ids",
      ids.join(","),
      "--out",
      out,
      ...extra,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<{ code: number | null; ms: number }>((resolve) => {
    const t0 = performance.now();
    child.on("close", (code) => resolve({ code, ms: performance.now() - t0 }));
  });
  return { child, out, exited, stderr: () => stderr };
}

const readLines = (file: string): Line[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);

async function runHarness(ids: string[], extra: string[] = []) {
  const h = startHarness(ids, extra);
  const { code, ms } = await h.exited;
  expect(h.stderr()).toBe("");
  return { code, ms, out: h.out, lines: readLines(h.out) };
}

describe("harness run", () => {
  it("caps a hanging phase as the app's time limit and still exits despite lingering timers", async () => {
    const { code, ms, lines } = await runHarness(
      ["F.x.fast", "F.x.hang", "S.x.hang"],
      ["--phase-cap-ms", "1000"],
    );
    expect(code).toBe(0);
    expect(ms).toBeLessThan(15_000);
    expect(lines.map((l) => [l.id, l.outcome])).toEqual([
      ["F.x.fast", "FAIL"],
      ["F.x.hang", "FAIL"],
      ["S.x.hang", "INCONCLUSIVE"],
    ]);
    expect(lines[1]?.message).toBe("time limit exceeded: the check did not finish within 1 s");
    expect(lines[2]?.message).toBe("time limit exceeded: the check did not finish within 1 s");
  }, 30_000);

  it("stops at the batch budget and records the checks it never started", async () => {
    const { code, lines } = await runHarness(["F.x.fast", "F.x.hang", "F.x.fast2"], ["--budget-ms", "1500"]);
    expect(code).toBe(0);
    expect(lines.map((l) => [l.id, l.outcome, l.message])).toEqual([
      ["F.x.fast", "FAIL", "wrong answer"],
      ["F.x.hang", "FAIL", "time limit exceeded: the check batch's time budget ran out"],
      [
        "F.x.fast2",
        "FAIL",
        "time limit exceeded: the check batch's time budget ran out before this check started",
      ],
    ]);
  }, 30_000);

  it("streams results: a batch killed half-way keeps the checks it finished", async () => {
    const h = startHarness(["F.x.fast", "F.x.hang"]);
    const t0 = performance.now();
    while (performance.now() - t0 < 15_000) {
      if (existsSync(h.out) && readFileSync(h.out, "utf8").includes("\n")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    h.child.kill("SIGKILL");
    await h.exited;
    const text = readFileSync(h.out, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(readLines(h.out).map((l) => [l.id, l.outcome])).toEqual([["F.x.fast", "FAIL"]]);
  }, 30_000);

  it("clips messages and evidence centrally", async () => {
    const { code, out, lines } = await runHarness(["F.x.huge", "F.x.cyclic"]);
    expect(code).toBe(0);
    expect(statSync(out).size).toBeLessThan(100 * 1024);
    const huge = lines[0];
    expect(huge?.outcome).toBe("FAIL");
    expect(huge?.message?.startsWith("deposit 0.29 was recorded as 999")).toBe(true);
    expect(huge?.message?.length).toBeLessThan(2_100);
    expect(huge?.message).toMatch(/more characters truncated\]$/);
    expect(huge?.evidence).toMatchObject({ truncated: true });
    expect(lines[1]?.outcome).toBe("FAIL");
    expect(lines[1]?.evidence).toMatchObject({ truncated: true });
  }, 30_000);

  it("drops metrics that would not survive JSON", async () => {
    const { lines } = await runHarness(["P.x.metrics"]);
    expect(lines[0]?.metrics).toEqual({ p95Ms: 12 });
  }, 30_000);

  it("records unknown checks as judge-side ERROR", async () => {
    const { lines } = await runHarness(["F.x.nope"]);
    expect(lines).toMatchObject([{ id: "F.x.nope", outcome: "ERROR" }]);
  }, 30_000);
});
